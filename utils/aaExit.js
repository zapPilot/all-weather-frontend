// AA Exit: move everything an AA (smart) wallet holds to the user's own EOA on
// one chain, using only operations that cannot be priced wrong — unstake so the
// position becomes transferable, then a plain ERC20/ERC721 transfer. No swaps,
// no remove-liquidity, no price lookups on the principal path, so a depegged or
// unpriceable token cannot block the exit. The default scan is the safe path:
// reward claims are NOT attempted (unclaimed rewards stay in the protocols,
// credited to the AA wallet, so claiming them later still needs the AA), and the $1 exit fee is not
// part of the exit batches at all — it is returned separately and submitted
// best-effort after the principal has moved, so it can never revert the exit.
import { ethers } from "ethers";
import {
  encode,
  estimateGas,
  eth_getBalance,
  eth_getCode,
  getContract,
  getGasPrice,
  getRpcClient,
  prepareContractCall,
  prepareTransaction,
  readContract,
  sendTransaction,
  simulateTransaction,
  waitForReceipt,
} from "thirdweb";
import { isAdmin } from "thirdweb/extensions/erc4337";
import { resolvePromisedValue } from "thirdweb/utils";
import {
  ENTRYPOINT_ADDRESS_v0_6,
  bundleUserOp,
  getUserOpHash,
  prepareUserOp,
  signUserOp,
  waitForUserOpReceipt,
} from "thirdweb/wallets/smart";
import ERC20_ABI from "../lib/contracts/ERC20.json" assert { type: "json" };
import THIRDWEB_CLIENT from "./thirdweb";
import { PROVIDER } from "./general";
import { fetchWalletTokens } from "./dustConversion";
import { getPortfolioHelper } from "./thirdwebSmartWallet.ts";
import {
  classifyEmergencyExitBatchError,
  EMERGENCY_EXIT_FAILURE_KIND as FAILURE,
} from "./emergencyExitExecution";
import {
  designateWalletBalanceSweepers,
  sharedExitAssets,
} from "./exitAssetOwnership";
import { retiredExitPositions } from "./retiredExitPositions";
import logger from "./logger";

// Every vault a user can actually enter. Test-only vaults are excluded: their
// protocols either duplicate production ones or lack _unstake entirely.
export const AA_EXIT_VAULTS = [
  "Stable+ Vault",
  "ETH Vault",
  "BTC Vault",
  "Index 500 Vault",
  "Index 500+ Vault",
  "Deprecated Vault",
  "Vela Vault (Deprecated)",
];

// Strategy objects key their chains by these normalized names — note "op",
// not "optimism"
export const AA_EXIT_CHAINS = ["arbitrum", "base", "op"];

export const AA_EXIT_CHAIN_IDS = { arbitrum: 42161, base: 8453, op: 10 };

// Kept local and deliberately tiny: transformToDebankChainName in chainHelper
// silently passes unknown names through, which would build a URL the backend
// answers with an error rather than a list
const DEBANK_CHAIN_CODE = { arbitrum: "arb", base: "base", op: "op" };
// This page rescues funds out of vaults nobody is depositing into any more, so a
// wallet's contents effectively do not change between visits. Every scan the
// cache serves is one paid third-party wallet lookup not made; a refresh is a
// button away when it matters.
export const AA_EXIT_WALLET_TOKEN_CACHE_HOURS = 24;
const AA_EXIT_WALLET_TOKEN_CACHE_TTL_MS =
  AA_EXIT_WALLET_TOKEN_CACHE_HOURS * 60 * 60 * 1000;
const AA_EXIT_WALLET_TOKEN_STORAGE_PREFIX = "aa-exit-wallet-tokens:v1:";
const AA_EXIT_PREFLIGHT_STORAGE_PREFIX = "aa-exit-token-preflight:v1:";
const AA_EXIT_PENDING_USER_OP_STORAGE_PREFIX = "aa-exit-pending-userop:v1:";
const AA_EXIT_PENDING_DIRECT_TX_STORAGE_PREFIX =
  "aa-exit-pending-direct-tx:v1:";
const AA_EXIT_PENDING_EXPIRY_SKEW_SECONDS = 90;
const AA_EXIT_DIRECT_GAS_LIMIT = 25_600_000n;
const aaExitWalletTokenCache = new Map();
const aaExitWalletTokenRequests = new Map();
let aaExitWalletTokenCacheGeneration = 0;

export const EXIT_FEE_USD = 1;

// Same treasury as the platform fee in classes/BasePortfolio.jsx:22, which
// keeps it module-private
export const PROTOCOL_TREASURY_ADDRESS =
  "0x2eCBC6f229feD06044CDb0dD772437a30190CD50";

// A stablecoin's price cannot be far wrong, so charging in one keeps the fee
// closest to its intended $1 — but any priced token will do rather than waive it
const STABLE_PRICE_BAND = [0.98, 1.02];

// Finer failure isolation in the per-group phase: one blacklisted airdrop token
// then costs its chunk of ten rather than the whole sweep
const SWEEP_CHUNK_SIZE = 10;

// Price and USD amounts are floats from a third party; 18 decimals of fixed
// point is far more than either carries meaningfully
const USD_SCALE = 18;

const ZERO = ethers.constants.Zero;
const noop = () => {};
const emitProgress = (callback, payload) => {
  try {
    callback(payload);
  } catch (error) {
    logger.warn("AA Exit: progress callback failed", error);
  }
};
const ERC20_EXIT_INTERFACE = new ethers.utils.Interface([
  "function balanceOf(address owner) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);

export const debankChainCode = (chainName) => {
  const code = DEBANK_CHAIN_CODE[chainName];
  if (!code) throw new Error(`Unsupported chain for AA Exit: ${chainName}`);
  return code;
};

const aaExitWalletTokenCacheKey = (chainName, owner) =>
  `${debankChainCode(chainName)}:${owner.toLowerCase()}`;

const aaExitWalletTokenStorageKey = (key) =>
  `${AA_EXIT_WALLET_TOKEN_STORAGE_PREFIX}${key}`;

const aaExitWalletTokenStorage = () => {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch (error) {
    logger.warn("AA Exit: local token cache unavailable", error);
    return null;
  }
};

export const aaExitPendingUserOpStorageKey = (chainId, smartAccountAddress) =>
  `${AA_EXIT_PENDING_USER_OP_STORAGE_PREFIX}${chainId}:${smartAccountAddress.toLowerCase()}`;

export const aaExitPendingDirectTransactionStorageKey = (
  chainId,
  smartAccountAddress,
) =>
  `${AA_EXIT_PENDING_DIRECT_TX_STORAGE_PREFIX}${chainId}:${smartAccountAddress.toLowerCase()}`;

const isUserOpHash = (value) => /^0x[0-9a-fA-F]{64}$/.test(value || "");
const isTransactionHash = isUserOpHash;

const normalizedNonce = (nonce) => {
  if (nonce === undefined || nonce === null || nonce === "") return undefined;
  try {
    const parsed = BigInt(nonce);
    return parsed >= 0n ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
};

export const createPendingAaExitUserOp = ({
  chainId,
  smartAccountAddress,
  recipient,
  userOpHash,
  groupIds = [],
  batchIndex = 0,
  batchCount = 1,
  transactionIndex,
  transactionCount,
  submissionStage,
  nonce,
  paymasterValidUntil,
  createdAt = Date.now(),
}) => {
  if (!Number.isInteger(chainId) || chainId <= 0) {
    throw new Error("AA Exit pending UserOp requires a valid chain id");
  }
  if (!ethers.utils.isAddress(smartAccountAddress || "")) {
    throw new Error("AA Exit pending UserOp requires a valid smart account");
  }
  if (!ethers.utils.isAddress(recipient || "")) {
    throw new Error("AA Exit pending UserOp requires a valid recipient");
  }
  if (!isUserOpHash(userOpHash)) {
    throw new Error("AA Exit pending UserOp requires a valid UserOp hash");
  }
  if (
    !Array.isArray(groupIds) ||
    groupIds.some((id) => typeof id !== "string")
  ) {
    throw new Error("AA Exit pending UserOp requires valid group ids");
  }
  if (
    !Number.isInteger(batchIndex) ||
    batchIndex < 0 ||
    !Number.isInteger(batchCount) ||
    batchCount <= 0 ||
    batchIndex >= batchCount ||
    !Number.isFinite(createdAt) ||
    createdAt <= 0
  ) {
    throw new Error("AA Exit pending UserOp has invalid batch metadata");
  }

  const hasTransactionProgress =
    transactionIndex !== undefined || transactionCount !== undefined;
  if (
    hasTransactionProgress &&
    (!Number.isInteger(transactionIndex) ||
      transactionIndex < 0 ||
      !Number.isInteger(transactionCount) ||
      transactionCount <= 0 ||
      transactionIndex >= transactionCount)
  ) {
    throw new Error("AA Exit pending UserOp has invalid transaction progress");
  }
  if (
    submissionStage !== undefined &&
    !["submitting", "submitted"].includes(submissionStage)
  ) {
    throw new Error("AA Exit pending UserOp has an invalid submission stage");
  }
  const pendingNonce = normalizedNonce(nonce);
  if (nonce !== undefined && pendingNonce === undefined) {
    throw new Error("AA Exit pending UserOp has an invalid nonce");
  }
  if (
    paymasterValidUntil !== undefined &&
    (!Number.isSafeInteger(paymasterValidUntil) || paymasterValidUntil < 0)
  ) {
    throw new Error(
      "AA Exit pending UserOp has an invalid paymaster validity window",
    );
  }

  const pending = {
    version: 1,
    chainId,
    smartAccountAddress: smartAccountAddress.toLowerCase(),
    recipient,
    userOpHash: userOpHash.toLowerCase(),
    groupIds: [...new Set(groupIds)],
    batchIndex,
    batchCount,
    createdAt,
  };
  if (hasTransactionProgress) {
    pending.transactionIndex = transactionIndex;
    pending.transactionCount = transactionCount;
  }
  if (submissionStage) pending.submissionStage = submissionStage;
  if (pendingNonce !== undefined) pending.nonce = pendingNonce;
  if (paymasterValidUntil !== undefined) {
    pending.paymasterValidUntil = paymasterValidUntil;
  }
  return pending;
};

export const readPendingAaExitUserOp = ({
  chainId,
  smartAccountAddress,
  storage = aaExitWalletTokenStorage(),
}) => {
  if (!storage || !smartAccountAddress) return null;
  const storageKey = aaExitPendingUserOpStorageKey(
    chainId,
    smartAccountAddress,
  );
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const pending = createPendingAaExitUserOp(parsed);
    if (
      parsed.version !== 1 ||
      pending.chainId !== chainId ||
      pending.smartAccountAddress !== smartAccountAddress.toLowerCase()
    ) {
      throw new Error("AA Exit pending UserOp does not match this wallet");
    }
    return pending;
  } catch (error) {
    storage.removeItem(storageKey);
    logger.warn("AA Exit: removed invalid pending UserOp record", error);
    return null;
  }
};

export const writePendingAaExitUserOp = (
  record,
  { storage = aaExitWalletTokenStorage() } = {},
) => {
  if (!storage) return null;
  const pending = createPendingAaExitUserOp(record);
  const storageKey = aaExitPendingUserOpStorageKey(
    pending.chainId,
    pending.smartAccountAddress,
  );
  try {
    storage.setItem(storageKey, JSON.stringify(pending));
    return pending;
  } catch (error) {
    logger.warn("AA Exit: could not persist pending UserOp", error);
    return null;
  }
};

export const clearPendingAaExitUserOp = ({
  chainId,
  smartAccountAddress,
  userOpHash,
  storage = aaExitWalletTokenStorage(),
}) => {
  if (!storage || !smartAccountAddress) return false;
  const storageKey = aaExitPendingUserOpStorageKey(
    chainId,
    smartAccountAddress,
  );
  if (userOpHash) {
    const pending = readPendingAaExitUserOp({
      chainId,
      smartAccountAddress,
      storage,
    });
    if (!pending || pending.userOpHash !== userOpHash.toLowerCase()) {
      return false;
    }
  }
  storage.removeItem(storageKey);
  return true;
};

export const createPendingAaExitDirectTransaction = ({
  chainId,
  smartAccountAddress,
  recipient,
  transactionHash,
  groupIds = [],
  batchIndex = 0,
  batchCount = 1,
  transactionIndex,
  transactionCount,
  createdAt = Date.now(),
}) => {
  if (!Number.isInteger(chainId) || chainId <= 0) {
    throw new Error(
      "AA Exit pending direct transaction requires a valid chain id",
    );
  }
  if (!ethers.utils.isAddress(smartAccountAddress || "")) {
    throw new Error(
      "AA Exit pending direct transaction requires a valid smart account",
    );
  }
  if (!ethers.utils.isAddress(recipient || "")) {
    throw new Error(
      "AA Exit pending direct transaction requires a valid recipient",
    );
  }
  if (!isTransactionHash(transactionHash)) {
    throw new Error(
      "AA Exit pending direct transaction requires a valid transaction hash",
    );
  }
  if (
    !Array.isArray(groupIds) ||
    groupIds.some((id) => typeof id !== "string")
  ) {
    throw new Error(
      "AA Exit pending direct transaction requires valid group ids",
    );
  }
  if (
    !Number.isInteger(batchIndex) ||
    batchIndex < 0 ||
    !Number.isInteger(batchCount) ||
    batchCount <= 0 ||
    batchIndex >= batchCount ||
    !Number.isFinite(createdAt) ||
    createdAt <= 0
  ) {
    throw new Error(
      "AA Exit pending direct transaction has invalid batch metadata",
    );
  }
  const hasTransactionProgress =
    transactionIndex !== undefined || transactionCount !== undefined;
  if (
    hasTransactionProgress &&
    (!Number.isInteger(transactionIndex) ||
      transactionIndex < 0 ||
      !Number.isInteger(transactionCount) ||
      transactionCount <= 0 ||
      transactionIndex >= transactionCount)
  ) {
    throw new Error(
      "AA Exit pending direct transaction has invalid transaction progress",
    );
  }

  const pending = {
    version: 1,
    chainId,
    smartAccountAddress: smartAccountAddress.toLowerCase(),
    recipient,
    transactionHash: transactionHash.toLowerCase(),
    groupIds: [...new Set(groupIds)],
    batchIndex,
    batchCount,
    createdAt,
  };
  if (hasTransactionProgress) {
    pending.transactionIndex = transactionIndex;
    pending.transactionCount = transactionCount;
  }
  return pending;
};

export const readPendingAaExitDirectTransaction = ({
  chainId,
  smartAccountAddress,
  storage = aaExitWalletTokenStorage(),
}) => {
  if (!storage || !smartAccountAddress) return null;
  const storageKey = aaExitPendingDirectTransactionStorageKey(
    chainId,
    smartAccountAddress,
  );
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const pending = createPendingAaExitDirectTransaction(parsed);
    if (
      parsed.version !== 1 ||
      pending.chainId !== chainId ||
      pending.smartAccountAddress !== smartAccountAddress.toLowerCase()
    ) {
      throw new Error(
        "AA Exit pending direct transaction does not match this wallet",
      );
    }
    return pending;
  } catch (error) {
    storage.removeItem(storageKey);
    logger.warn(
      "AA Exit: removed invalid pending direct transaction record",
      error,
    );
    return null;
  }
};

export const writePendingAaExitDirectTransaction = (
  record,
  { storage = aaExitWalletTokenStorage() } = {},
) => {
  if (!storage) return null;
  const pending = createPendingAaExitDirectTransaction(record);
  const storageKey = aaExitPendingDirectTransactionStorageKey(
    pending.chainId,
    pending.smartAccountAddress,
  );
  try {
    storage.setItem(storageKey, JSON.stringify(pending));
    return pending;
  } catch (error) {
    logger.warn("AA Exit: could not persist pending direct transaction", error);
    return null;
  }
};

export const clearPendingAaExitDirectTransaction = ({
  chainId,
  smartAccountAddress,
  transactionHash,
  storage = aaExitWalletTokenStorage(),
}) => {
  if (!storage || !smartAccountAddress) return false;
  const storageKey = aaExitPendingDirectTransactionStorageKey(
    chainId,
    smartAccountAddress,
  );
  if (transactionHash) {
    const pending = readPendingAaExitDirectTransaction({
      chainId,
      smartAccountAddress,
      storage,
    });
    if (!pending || pending.transactionHash !== transactionHash.toLowerCase()) {
      return false;
    }
  }
  storage.removeItem(storageKey);
  return true;
};

/**
 * v0.6 VerifyingPaymaster data is packed as:
 * paymaster (20 bytes) | validUntil (uint48) | validAfter (uint48) | signature.
 */
export const parsePaymasterValidityWindow = (paymasterAndData) => {
  if (
    typeof paymasterAndData !== "string" ||
    !/^0x[0-9a-fA-F]+$/.test(paymasterAndData) ||
    paymasterAndData.length < 66 ||
    paymasterAndData.length % 2 !== 0
  ) {
    return null;
  }
  try {
    return {
      validUntil: Number(BigInt(`0x${paymasterAndData.slice(42, 54)}`)),
      validAfter: Number(BigInt(`0x${paymasterAndData.slice(54, 66)}`)),
    };
  } catch {
    return null;
  }
};

const readEntryPointNonce = async ({ sender, key, chainMetadata, client }) => {
  const contract = getContract({
    client,
    chain: chainMetadata,
    address: ENTRYPOINT_ADDRESS_v0_6,
  });
  return readContract({
    contract,
    method:
      "function getNonce(address sender, uint192 key) view returns (uint256)",
    params: [sender, key],
  });
};

export async function isPendingAaExitUserOpDead({
  pending,
  chainMetadata,
  client = THIRDWEB_CLIENT,
  nowSeconds = Math.floor(Date.now() / 1000),
  expirySkewSeconds = AA_EXIT_PENDING_EXPIRY_SKEW_SECONDS,
  readNonceFn = readEntryPointNonce,
}) {
  if (!pending) return "no-pending";
  if (
    !chainMetadata?.id ||
    pending.chainId !== chainMetadata.id ||
    !ethers.utils.isAddress(pending.smartAccountAddress || "") ||
    !Number.isSafeInteger(pending.paymasterValidUntil) ||
    pending.paymasterValidUntil < 0 ||
    normalizedNonce(pending.nonce) === undefined ||
    !Number.isFinite(nowSeconds) ||
    !Number.isFinite(expirySkewSeconds)
  ) {
    return "unknown";
  }

  // ERC-4337 treats a zero validUntil as no expiry.
  if (
    pending.paymasterValidUntil === 0 ||
    nowSeconds <= pending.paymasterValidUntil + expirySkewSeconds
  ) {
    return "live";
  }

  try {
    const pendingNonce = BigInt(pending.nonce);
    const key = pendingNonce >> 64n;
    const currentNonce = BigInt(
      await readNonceFn({
        sender: pending.smartAccountAddress,
        key,
        chainMetadata,
        client,
      }),
    );
    if (currentNonce >> 64n !== key || currentNonce < pendingNonce) {
      return "unknown";
    }
    return currentNonce > pendingNonce ? "landed" : "dead";
  } catch (error) {
    logger.warn("AA Exit: could not verify pending UserOp nonce", error);
    return "unknown";
  }
}

/**
 * What a new submission may do about a pending sponsored UserOp.
 * Only a record the chain has proven never executed may be discarded: "live" is
 * still in flight, "landed" did execute and the receipt poller has to be left to
 * report it, and "unknown" cannot be told apart from either of those. Clearing any
 * of them would let a second submission hand the same assets over twice.
 */
export const aaExitPendingUserOpAction = (liveness) => {
  if (liveness === "no-pending") {
    return { proceed: true, clear: false, recovered: null };
  }
  return liveness === "dead"
    ? { proceed: true, clear: true, recovered: "expired" }
    : { proceed: false, clear: false, recovered: null };
};

const readStoredAaExitWalletTokens = (key, now) => {
  const storage = aaExitWalletTokenStorage();
  if (!storage) return null;
  const storageKey = aaExitWalletTokenStorageKey(key);
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return null;
    const cached = JSON.parse(raw);
    if (
      !Array.isArray(cached?.tokens) ||
      typeof cached?.fetchedAt !== "number" ||
      now - cached.fetchedAt >= AA_EXIT_WALLET_TOKEN_CACHE_TTL_MS
    ) {
      storage.removeItem(storageKey);
      return null;
    }
    return cached;
  } catch (error) {
    storage.removeItem(storageKey);
    logger.warn("AA Exit: could not read local token cache", error);
    return null;
  }
};

const storeAaExitWalletTokens = (key, cached) => {
  const storage = aaExitWalletTokenStorage();
  if (!storage) return;
  try {
    storage.setItem(aaExitWalletTokenStorageKey(key), JSON.stringify(cached));
  } catch (error) {
    logger.warn("AA Exit: could not persist local token cache", error);
  }
};

const clearStoragePrefix = (prefix) => {
  const storage = aaExitWalletTokenStorage();
  if (!storage) return;
  for (let index = storage.length - 1; index >= 0; index -= 1) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) storage.removeItem(key);
  }
};

export const clearAaExitWalletTokenCache = () => {
  aaExitWalletTokenCacheGeneration += 1;
  aaExitWalletTokenCache.clear();
  aaExitWalletTokenRequests.clear();
  clearStoragePrefix(AA_EXIT_WALLET_TOKEN_STORAGE_PREFIX);
  // The preflight snapshot is derived from a token list, so it can never outlive
  // the list it was taken against
  clearStoragePrefix(AA_EXIT_PREFLIGHT_STORAGE_PREFIX);
};

/**
 * Forget cached on-chain balances once an exit has been submitted. The token
 * list may stay cached — re-reading balances is what stops a later scan from
 * rebuilding transfers for tokens that already left the wallet.
 */
export const clearAaExitPreflightCache = () =>
  clearStoragePrefix(AA_EXIT_PREFLIGHT_STORAGE_PREFIX);

export const clearAaExitWalletTokenMemoryCache = () => {
  aaExitWalletTokenCache.clear();
  aaExitWalletTokenRequests.clear();
};

async function fetchAaExitWalletTokens(
  chainName,
  owner,
  { forceRefresh = false } = {},
) {
  const key = aaExitWalletTokenCacheKey(chainName, owner);
  const now = Date.now();
  const memoryCached = forceRefresh ? null : aaExitWalletTokenCache.get(key);
  const cached =
    memoryCached ||
    (forceRefresh ? null : readStoredAaExitWalletTokens(key, now));

  if (cached && now - cached.fetchedAt < AA_EXIT_WALLET_TOKEN_CACHE_TTL_MS) {
    aaExitWalletTokenCache.set(key, cached);
    return { ...cached, fromCache: true };
  }
  if (memoryCached) aaExitWalletTokenCache.delete(key);

  const pending = forceRefresh ? null : aaExitWalletTokenRequests.get(key);
  if (pending) return pending;

  const generation = aaExitWalletTokenCacheGeneration;
  const request = fetchWalletTokens(debankChainCode(chainName), owner)
    .then((tokens) => {
      const fetched = { tokens, fetchedAt: Date.now() };
      // A request that started before an explicit cache clear must never
      // repopulate stale data after the clear. This also keeps a fresh scan
      // genuinely fresh when a previous request finishes late.
      if (generation === aaExitWalletTokenCacheGeneration) {
        aaExitWalletTokenCache.set(key, fetched);
        storeAaExitWalletTokens(key, fetched);
      }
      return { ...fetched, fromCache: false };
    })
    .finally(() => {
      // Do not let an old request remove a newer coalesced request for the same
      // wallet after clear + refetch.
      if (aaExitWalletTokenRequests.get(key) === request) {
        aaExitWalletTokenRequests.delete(key);
      }
    });

  aaExitWalletTokenRequests.set(key, request);
  return request;
}

/**
 * Every protocol on `chainName` across every production vault, plus the positions
 * no vault lists any more, deduped.
 * Index vaults build their own instances of the component vaults' protocols, so
 * the same position appears more than once and must be deduped by uniqueId
 * string — object identity does not hold. Sending its transfer twice would ask
 * for twice the balance and revert.
 * `weight` is ignored on purpose: a deprecated protocol is zeroed out while
 * still holding user funds, which is exactly who needs this page — and a pool
 * taken out of a strategy entirely is reachable only through
 * retiredExitPositions.
 */
export function collectExitProtocols(chainName) {
  const seen = new Set();
  const protocols = [];
  const add = (protocolInterface) => {
    const uniqueId = protocolInterface.uniqueId();
    // Camelot V3 uses one shared NFT position manager for every pool. An
    // emergency exit must sweep the manager itself, not only the pool/range
    // combinations that happen to remain in today's vault config. Keep one
    // representative protocol instance per manager so every owned Camelot
    // NFT is transferred exactly once, including old/manual positions.
    const camelotManager =
      protocolInterface.protocolName === "camelot" &&
      protocolInterface.assetIsNFT
        ? protocolInterface.assetContract?.address?.toLowerCase()
        : null;
    const dedupeKey = camelotManager
      ? `camelot-manager:${camelotManager}`
      : uniqueId;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    protocols.push({
      uniqueId: camelotManager
        ? `${chainName}/camelot/v3/all-positions`
        : uniqueId,
      label: camelotManager
        ? "Camelot V3 positions"
        : protocolInterface.toString(),
      interface: protocolInterface,
    });
  };

  for (const vaultName of AA_EXIT_VAULTS) {
    let portfolio;
    try {
      portfolio = getPortfolioHelper(vaultName);
    } catch (error) {
      logger.warn(`AA Exit: could not build ${vaultName}, skipping it`, error);
      continue;
    }
    if (!portfolio) continue;
    for (const categories of Object.values(portfolio.strategy || {})) {
      for (const [chainKey, list] of Object.entries(categories || {})) {
        if (chainKey.toLowerCase() !== chainName) continue;
        for (const protocol of list || []) add(protocol.interface);
      }
    }
  }

  // Last on purpose: a pool that comes back into a vault strategy wins the
  // dedupe, so the retired list may lag behind a re-enable without ever making
  // the page scan the same position twice.
  for (const position of retiredExitPositions(chainName)) add(position);

  return protocols;
}

const toScaled = (value) => {
  // toFixed keeps fixed notation, which parseUnits needs: String(1e-7) is
  // "1e-7". It rounds at the 18th decimal, which for a price is a relative
  // error below 1e-14.
  const asNumber = Number(value);
  if (!Number.isFinite(asNumber) || asNumber <= 0) return ZERO;
  return ethers.utils.parseUnits(asNumber.toFixed(USD_SCALE), USD_SCALE);
};

/**
 * How many raw token units are worth `usd` at `price`, always rounded DOWN.
 * Integer math end to end — BigNumber division truncates — so the fee can only
 * ever come out under the target, never over it.
 */
export function usdToTokenRawFloor(usd, price, decimals) {
  const decimalCount = Number(decimals);
  if (!Number.isInteger(decimalCount) || decimalCount < 0) return ZERO;
  const usdScaled = toScaled(usd);
  const priceScaled = toScaled(price);
  if (usdScaled.isZero() || priceScaled.isZero()) return ZERO;
  return usdScaled
    .mul(ethers.BigNumber.from(10).pow(decimalCount))
    .div(priceScaled);
}

const rawAmountOf = (token) => {
  try {
    return ethers.BigNumber.from(token.raw_amount_hex_str);
  } catch (error) {
    logger.warn(
      `AA Exit: unreadable balance for ${token?.optimized_symbol || token?.id}`,
      error,
    );
    return null;
  }
};

const exitPreflightError = (error) =>
  error?.error?.message || error?.reason || error?.message || String(error);

// An RPC that is down or rate-limiting says nothing about the token. ethers v5
// wraps every failed eth_call as CALL_EXCEPTION, so the cause chain has to be read
// to tell "this token refuses to move" from "nobody answered".
export const isTransientRpcError = (error) => {
  const seen = new Set();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if (
      ["TIMEOUT", "NETWORK_ERROR"].includes(current.code) ||
      current.status === 429 ||
      current.status >= 500 ||
      /\b429\b|rate.?limit|too many requests|timeout|timed out|missing response|failed to fetch|could not detect network/i.test(
        current.message || "",
      )
    ) {
      return true;
    }
    current = current.cause || current.error;
  }
  return false;
};

const callWithRetry = async (rpc, request, retryDelayMs) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await rpc.call(request);
    } catch (error) {
      if (attempt >= 2 || !isTransientRpcError(error)) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, retryDelayMs * 2 ** attempt),
      );
    }
  }
};

// The transfer simulation is run from the wallet to the destination, and tokens
// exist that reject specific recipients, so a snapshot is only valid for the pair
// it was taken with.
const aaExitPreflightStorageKey = ({ chainName, owner, recipient }) =>
  `${AA_EXIT_PREFLIGHT_STORAGE_PREFIX}${debankChainCode(
    chainName,
  )}:${owner.toLowerCase()}:${recipient.toLowerCase()}`;

const readStoredAaExitPreflight = (storageKey, fingerprint, now) => {
  const storage = aaExitWalletTokenStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return null;
    const cached = JSON.parse(raw);
    if (
      typeof cached?.fetchedAt !== "number" ||
      now - cached.fetchedAt >= AA_EXIT_WALLET_TOKEN_CACHE_TTL_MS ||
      // A different candidate set means these transferability verdicts were
      // reached about other tokens; reusing them would sweep or skip the wrong
      // ones
      cached.fingerprint !== fingerprint ||
      !cached.balances ||
      !Array.isArray(cached.untransferableTokens)
    ) {
      storage.removeItem(storageKey);
      return null;
    }
    return cached;
  } catch (error) {
    storage.removeItem(storageKey);
    logger.warn("AA Exit: could not read local preflight cache", error);
    return null;
  }
};

const storeAaExitPreflight = (storageKey, fingerprint, preflighted) => {
  const storage = aaExitWalletTokenStorage();
  if (!storage) return;
  try {
    const balances = {};
    for (const token of preflighted.walletTokens) {
      balances[token.id.toLowerCase()] = token.raw_amount_hex_str;
    }
    storage.setItem(
      storageKey,
      JSON.stringify({
        fetchedAt: Date.now(),
        fingerprint,
        balances,
        untransferableTokens: preflighted.untransferableTokens,
      }),
    );
  } catch (error) {
    logger.warn("AA Exit: could not persist local preflight cache", error);
  }
};

// Only the on-chain balance and the transferability verdict are cached. The token
// metadata is re-taken from the current candidates so a refreshed price or symbol
// is not pinned to whatever it was when the preflight ran.
const applyStoredPreflight = (cached, candidates) => ({
  walletTokens: Object.entries(cached.balances).flatMap(
    ([address, rawAmount]) => {
      const token = candidates.get(address);
      return token ? [{ ...token, raw_amount_hex_str: rawAmount }] : [];
    },
  ),
  untransferableTokens: cached.untransferableTokens,
  uncheckedTokens: [],
});

export async function preflightWalletTokens({
  walletTokens,
  owner,
  recipient,
  chainName,
  excludeAddresses = new Set(),
  provider,
  onTokenScanned = noop,
  useCache = false,
  retryDelayMs = 500,
}) {
  const rpc = provider || PROVIDER(chainName);
  const candidates = new Map();

  for (const token of walletTokens || []) {
    if (!token?.id || !ethers.utils.isAddress(token.id)) continue;
    const key = token.id.toLowerCase();
    if (excludeAddresses.has(key) || candidates.has(key)) continue;
    const raw = rawAmountOf(token);
    if (!raw || raw.lte(0)) continue;
    candidates.set(key, token);
  }

  const candidateEntries = [...candidates.entries()];
  let completed = 0;
  emitProgress(onTokenScanned, {
    completed: 0,
    total: candidateEntries.length,
  });

  const cacheKey = useCache
    ? aaExitPreflightStorageKey({ chainName, owner, recipient })
    : null;
  const fingerprint = candidateEntries.map(([address]) => address).join(",");
  const cached = cacheKey
    ? readStoredAaExitPreflight(cacheKey, fingerprint, Date.now())
    : null;
  if (cached) {
    emitProgress(onTokenScanned, {
      completed: candidateEntries.length,
      total: candidateEntries.length,
    });
    return applyStoredPreflight(cached, candidates);
  }

  const results = await Promise.all(
    candidateEntries.map(async ([address, token]) => {
      try {
        const balanceResult = await callWithRetry(
          rpc,
          {
            to: address,
            data: ERC20_EXIT_INTERFACE.encodeFunctionData("balanceOf", [owner]),
          },
          retryDelayMs,
        );
        const [balance] = ERC20_EXIT_INTERFACE.decodeFunctionResult(
          "balanceOf",
          balanceResult,
        );
        if (balance.lte(0)) {
          completed += 1;
          emitProgress(onTokenScanned, {
            completed,
            total: candidateEntries.length,
            token,
            transferable: false,
          });
          return null;
        }

        const transferResult = await callWithRetry(
          rpc,
          {
            from: owner,
            to: address,
            data: ERC20_EXIT_INTERFACE.encodeFunctionData("transfer", [
              recipient,
              balance,
            ]),
          },
          retryDelayMs,
        );
        // ethers hands back revert data instead of throwing, and a revert with
        // no reason looks exactly like a silent success. Gas estimation does
        // throw, so it settles which of the two this was.
        if (!transferResult || transferResult === "0x") {
          await rpc.estimateGas?.({
            from: owner,
            to: address,
            data: ERC20_EXIT_INTERFACE.encodeFunctionData("transfer", [
              recipient,
              balance,
            ]),
          });
        }
        // Some legacy ERC20s return no data on success. When a token does return
        // the standard bool, false is still a failed transfer even without a
        // revert and must not be admitted to the atomic batch.
        if (transferResult && transferResult !== "0x") {
          const [wouldTransfer] = ERC20_EXIT_INTERFACE.decodeFunctionResult(
            "transfer",
            transferResult,
          );
          if (!wouldTransfer) throw new Error("ERC20 transfer returned false");
        }

        const result = {
          token: {
            ...token,
            raw_amount_hex_str: balance.toHexString(),
          },
        };
        completed += 1;
        emitProgress(onTokenScanned, {
          completed,
          total: candidateEntries.length,
          token,
          transferable: true,
        });
        return result;
      } catch (error) {
        logger.warn(
          `AA Exit: token ${
            token?.optimized_symbol || address
          } cannot be transferred, leaving it behind`,
          error,
        );
        const result = {
          [isTransientRpcError(error) ? "unchecked" : "untransferable"]: {
            address,
            symbol: token?.optimized_symbol || token?.symbol || "Unknown token",
            reason: exitPreflightError(error),
          },
        };
        completed += 1;
        emitProgress(onTokenScanned, {
          completed,
          total: candidateEntries.length,
          token,
          transferable: false,
        });
        return result;
      }
    }),
  );

  const preflighted = {
    walletTokens: results
      .filter((result) => result?.token)
      .map((result) => result.token),
    untransferableTokens: results
      .filter((result) => result?.untransferable)
      .map((result) => result.untransferable),
    // Never reached a verdict: must be reported as left behind, not as blocked
    // by the token, and must not be cached as if it were an answer
    uncheckedTokens: results
      .filter((result) => result?.unchecked)
      .map((result) => result.unchecked),
  };
  if (cacheKey && preflighted.uncheckedTokens.length === 0)
    storeAaExitPreflight(cacheKey, fingerprint, preflighted);
  return preflighted;
}

/**
 * Pick the token to take the exit fee from, and how much of it.
 * Preference order: covers the full fee > is a stablecoin > largest USD value.
 * Charging in a stablecoin keeps the amount closest to $1, but a wallet without
 * one is charged in whatever it does hold rather than let the fee go.
 * Returns null only when nothing is priced at all.
 */
export function selectFeeToken({
  walletTokens,
  excludeAddresses = new Set(),
  feeUsd = EXIT_FEE_USD,
}) {
  const candidates = [];
  for (const token of walletTokens || []) {
    // native is listed under a chain code rather than an address, and a token a
    // protocol group already hands over in full has nothing spare for a fee
    if (!token?.id || !ethers.utils.isAddress(token.id)) continue;
    if (excludeAddresses.has(token.id.toLowerCase())) continue;
    const price = Number(token.price);
    if (!Number.isFinite(price) || price <= 0) continue;
    const decimals = Number(token.decimals);
    if (!Number.isInteger(decimals) || decimals < 0) continue;
    const raw = rawAmountOf(token);
    if (!raw || raw.lte(0)) continue;
    const wanted = usdToTokenRawFloor(feeUsd, price, decimals);
    if (wanted.isZero()) continue;
    const coversFee = wanted.lte(raw);
    candidates.push({
      token,
      address: token.id,
      symbol: token.optimized_symbol || token.symbol || token.id,
      price,
      decimals,
      raw,
      // never more than the wallet holds: an oversized transfer would revert
      // the batch it rides in
      feeRaw: coversFee ? wanted : raw,
      effectiveRaw: raw,
      coversFee,
      usdValue: Number(ethers.utils.formatUnits(raw, decimals)) * price,
      isStable: price >= STABLE_PRICE_BAND[0] && price <= STABLE_PRICE_BAND[1],
    });
  }
  if (candidates.length === 0) return null;
  candidates.sort(
    (a, b) =>
      Number(b.coversFee) - Number(a.coversFee) ||
      Number(b.isStable) - Number(a.isStable) ||
      b.usdValue - a.usdValue,
  );
  return candidates[0];
}

/**
 * Re-read the fee token's balance on-chain and cap the fee by it.
 * The wallet list is a third-party snapshot; if it reports more than the wallet
 * holds, fee + sweep of the same token would exceed the balance and revert the
 * whole atomic batch. One RPC call removes the vector the fee introduces.
 */
export async function clampFeeToChainBalance(feePlan, { owner, chainName }) {
  if (!feePlan) return null;
  try {
    const contract = new ethers.Contract(
      feePlan.address,
      ERC20_ABI,
      PROVIDER(chainName),
    );
    const onChain = await contract.balanceOf(owner);
    const effectiveRaw = onChain.lt(feePlan.raw) ? onChain : feePlan.raw;
    if (effectiveRaw.lte(0)) return null;
    const wanted = usdToTokenRawFloor(
      EXIT_FEE_USD,
      feePlan.price,
      feePlan.decimals,
    );
    const feeRaw = wanted.gt(effectiveRaw) ? effectiveRaw : wanted;
    return feeRaw.lte(0)
      ? null
      : {
          ...feePlan,
          effectiveRaw,
          feeRaw,
          coversFee: wanted.lte(effectiveRaw),
        };
  } catch (error) {
    // keep the snapshot numbers: an unverified fee is still capped at the
    // reported balance, and a failed RPC read is no reason to skip the exit
    logger.warn("AA Exit: could not verify fee token balance on-chain", error);
    return feePlan;
  }
}

const erc20TransferTxn = ({ address, amount, chainMetadata, recipient }) =>
  prepareContractCall({
    contract: getContract({
      client: THIRDWEB_CLIENT,
      address,
      chain: chainMetadata,
      abi: ERC20_ABI,
    }),
    method: "function transfer(address to, uint256 amount)",
    params: [recipient, amount],
  });

/**
 * One group per protocol the user still holds something in.
 * An empty result IS the "does the user have a position here" check: it costs
 * the same reads the transfer would need anyway and, unlike usdBalanceOf, never
 * touches a price feed.
 * level >= 1 drops the claim leg, which is the one part that reaches into
 * third-party APIs and protocol-specific reward assumptions.
 */
export async function buildProtocolGroups({
  protocols,
  owner,
  recipient,
  level = 0,
  updateProgress = noop,
  onProtocolScanned = noop,
}) {
  const sweepers = designateWalletBalanceSweepers(protocols);
  let completed = 0;
  const settled = await Promise.allSettled(
    protocols.map(async (protocol) => {
      try {
        const value = await protocol.interface.emergencyTransfer(
          owner,
          recipient,
          updateProgress,
          {
            skipRewards: level >= 1,
            skipWalletBalance: !sweepers.has(protocol),
          },
        );
        completed += 1;
        emitProgress(onProtocolScanned, {
          protocol,
          completed,
          total: protocols.length,
          found: (value?.txns || []).length > 0,
          failed: false,
        });
        return value;
      } catch (error) {
        completed += 1;
        emitProgress(onProtocolScanned, {
          protocol,
          completed,
          total: protocols.length,
          found: false,
          failed: true,
        });
        throw error;
      }
    }),
  );

  const groups = [];
  protocols.forEach((protocol, index) => {
    const result = settled[index];
    const txns = result.status === "fulfilled" ? result.value?.txns || [] : [];
    const buildError =
      result.status === "rejected"
        ? result.reason?.message || String(result.reason)
        : null;
    // holds nothing here: no row, no signature
    if (txns.length === 0 && !buildError) return;
    groups.push({
      kind: "protocol",
      uniqueId: protocol.uniqueId,
      label: protocol.label,
      level,
      // approve -> withdraw -> transfer only works in order, so a failure part
      // way through kills the rest. NFT transfers are independent of each other.
      dependent: !protocol.interface.assetIsNFT,
      txns,
      buildError,
      rewardBalances:
        result.status === "fulfilled" ? result.value?.rewardBalances || [] : [],
      sweptAssetAddress: protocol.interface.sweptAssetAddress(),
      protocol,
    });
  });
  return groups;
}

/**
 * Contracts the protocol groups call into. Some are themselves ERC20s the wallet
 * lists as a token (a Convex reward pool is its own staking receipt): unstaking
 * burns them, so sweeping them as well asks for a balance that no longer exists
 * and reverts the whole batch.
 */
export async function calledAddressesOf(protocolGroups) {
  const targets = await Promise.all(
    protocolGroups
      .filter((group) => !group.buildError)
      .flatMap((group) => group.txns.flat(Infinity))
      .map((txn) => resolvePromisedValue(txn?.to)),
  );
  return new Set(targets.filter(Boolean).map((to) => to.toLowerCase()));
}

/**
 * Addresses a protocol group already hands over in full, so neither the wallet
 * sweep nor the fee builds a second claim on the same balance.
 * Only groups that actually produced transactions count — a protocol that
 * failed to build moves nothing and its token stays eligible.
 */
export function sweptAddressesOf(protocolGroups) {
  return new Set(
    protocolGroups
      .filter((group) => !group.buildError && group.txns.length > 0)
      .map((group) => group.sweptAssetAddress)
      .filter(Boolean)
      .map((address) => address.toLowerCase()),
  );
}

export function buildFeeGroup({ feePlan, chainMetadata }) {
  if (!feePlan || feePlan.feeRaw.lte(0)) return null;
  return {
    kind: "fee",
    uniqueId: "exit-fee",
    label: `Gas fee (~$${EXIT_FEE_USD} in ${feePlan.symbol})`,
    level: 0,
    dependent: false,
    txns: [
      erc20TransferTxn({
        address: feePlan.address,
        amount: feePlan.feeRaw,
        chainMetadata,
        recipient: PROTOCOL_TREASURY_ADDRESS,
      }),
    ],
    buildError: null,
  };
}

/**
 * Every loose ERC20 in the wallet, chunked. The fee rides on one of these
 * balances, so that token is swept short by exactly the fee — sweeping the full
 * amount as well would ask for more than the wallet holds and revert.
 */
export function buildWalletSweepGroups({
  walletTokens,
  feePlan,
  excludeAddresses = new Set(),
  chainMetadata,
  recipient,
}) {
  const totals = {};
  for (const token of walletTokens || []) {
    if (!token?.id || !ethers.utils.isAddress(token.id)) continue;
    const key = token.id.toLowerCase();
    if (excludeAddresses.has(key)) continue;
    const raw = rawAmountOf(token);
    // one unreadable amount must not drop the tokens listed after it
    if (!raw) continue;
    totals[key] = (totals[key] || ZERO).add(raw);
  }

  if (feePlan) {
    const key = feePlan.address.toLowerCase();
    if (totals[key]) {
      const available = feePlan.effectiveRaw.lt(totals[key])
        ? feePlan.effectiveRaw
        : totals[key];
      const remaining = available.sub(feePlan.feeRaw);
      if (remaining.gt(0)) {
        totals[key] = remaining;
      } else {
        delete totals[key];
      }
    }
  }

  const txns = Object.entries(totals)
    .filter(([, amount]) => amount.gt(0))
    .map(([address, amount]) =>
      erc20TransferTxn({ address, amount, chainMetadata, recipient }),
    );

  const groups = [];
  const chunkCount = Math.ceil(txns.length / SWEEP_CHUNK_SIZE);
  for (let index = 0; index < chunkCount; index += 1) {
    const chunk = txns.slice(
      index * SWEEP_CHUNK_SIZE,
      (index + 1) * SWEEP_CHUNK_SIZE,
    );
    groups.push({
      kind: "sweep",
      uniqueId: `wallet-tokens-${index + 1}`,
      label:
        chunkCount === 1
          ? `Loose wallet tokens (${chunk.length})`
          : `Loose wallet tokens ${index + 1}/${chunkCount} (${chunk.length})`,
      level: 0,
      dependent: false,
      txns: chunk,
      buildError: null,
    });
  }
  return groups;
}

export function walletScanFailureGroup(error) {
  return {
    kind: "sweep",
    uniqueId: "wallet-tokens",
    label: "Loose wallet tokens",
    level: 0,
    dependent: false,
    txns: [],
    // surfaced as a failed row rather than swallowed, so the page can never
    // imply the wallet was emptied when its contents were never read
    buildError: `Could not list wallet tokens (${
      error?.message || error
    }). Loose tokens were left behind — retry this row once the API recovers.`,
  };
}

export function uncheckedTokensGroup(tokens) {
  return {
    ...walletScanFailureGroup(null),
    uniqueId: "wallet-tokens-unchecked",
    label: `Unchecked wallet tokens (${tokens.length})`,
    buildError: `The RPC did not answer for ${tokens
      .map((token) => token.symbol)
      .join(", ")}. They are still in the smart wallet — retry to scan again.`,
  };
}

/**
 * Rewards only reach the wallet if the claim that pays them actually goes out.
 * A protocol group that failed, or that degraded to a claimless retry, drops
 * out — transferring rewards nobody claimed would revert.
 * At scan time no group has a status yet: they all ride the same atomic batch,
 * so every claim either lands or nothing does.
 */
export function buildClaimedRewardsGroup({
  protocolGroups,
  chainMetadata,
  recipient,
}) {
  const totals = {};
  for (const group of protocolGroups || []) {
    if (group.buildError) continue;
    if (group.level !== 0) continue;
    if (group.status !== undefined && group.status !== "success") continue;
    for (const { address, balance } of group.rewardBalances || []) {
      const key = address.toLowerCase();
      totals[key] = (totals[key] || ZERO).add(balance);
    }
  }
  const txns = Object.entries(totals)
    .filter(([, amount]) => amount.gt(0))
    .map(([address, amount]) =>
      erc20TransferTxn({ address, amount, chainMetadata, recipient }),
    );
  if (txns.length === 0) return null;
  return {
    kind: "rewards",
    uniqueId: "claimed-rewards",
    label: `Claimed rewards (${txns.length})`,
    level: 0,
    dependent: false,
    txns,
    buildError: null,
  };
}

const executableExitUnits = (groups) =>
  (groups || []).filter(
    (group) =>
      group.kind !== "rewards" &&
      !group.buildError &&
      (group.txns || []).flat(Infinity).length > 0,
  );

/**
 * Rewards are derived transactions, not an isolation unit. Rebuild them from
 * only the protocol units that are actually present in a candidate batch so a
 * removed producer can never leave behind a transfer for rewards it did not
 * claim.
 */
export function materializeExitCandidate({ units, chainMetadata, recipient }) {
  const materialized = [];
  let rewardsInserted = false;
  const insertRewards = () => {
    if (rewardsInserted) return;
    rewardsInserted = true;
    const rewards = buildClaimedRewardsGroup({
      protocolGroups: units.filter((group) => group.kind === "protocol"),
      chainMetadata,
      recipient,
    });
    if (rewards) materialized.push(rewards);
  };

  for (const unit of units) {
    if (unit.kind !== "protocol") insertRewards();
    materialized.push(unit);
  }
  insertRewards();
  return materialized;
}

const preparedTransactionsOf = (groups) =>
  (groups || []).flatMap((group) => (group.txns || []).flat(Infinity));

export async function resolveAaCalls(transactions) {
  if (!Array.isArray(transactions) || transactions.length === 0) return [];
  return Promise.all(
    transactions.map(async (transaction) => {
      const [data, to, value] = await Promise.all([
        encode(transaction),
        resolvePromisedValue(transaction?.to),
        resolvePromisedValue(transaction?.value),
      ]);
      if (!to) {
        throw new Error(
          "AA Exit direct batch contains a transaction without a target",
        );
      }
      return {
        to,
        value: value ?? 0n,
        data: data || "0x",
        chainId: transaction?.chain?.id,
      };
    }),
  );
}

export function buildAaExecuteBatchTransaction({
  calls,
  smartAccountAddress,
  chainMetadata,
  client = THIRDWEB_CLIENT,
}) {
  if (!Array.isArray(calls) || calls.length === 0) {
    throw new Error("AA Exit direct batch has no calls");
  }
  if (!ethers.utils.isAddress(smartAccountAddress || "")) {
    throw new Error("AA Exit direct batch requires a valid smart account");
  }
  if (!chainMetadata?.id) {
    throw new Error("AA Exit direct batch requires chain metadata");
  }
  const wrongChain = calls.find((call) => call.chainId !== chainMetadata.id);
  if (wrongChain) {
    throw new Error(
      `AA Exit refused a cross-chain direct batch: expected chain ${
        chainMetadata.id
      }, got ${wrongChain?.chainId ?? "unknown"}`,
    );
  }
  const contract = getContract({
    client,
    chain: chainMetadata,
    address: smartAccountAddress,
  });
  if (calls.length === 1) {
    const [call] = calls;
    return prepareContractCall({
      contract,
      method: "function execute(address, uint256, bytes)",
      params: [call.to, call.value ?? 0n, call.data || "0x"],
      // execute is nonpayable. Native-value legs spend the AA's balance.
      value: 0n,
    });
  }
  return prepareContractCall({
    contract,
    method: "function executeBatch(address[], uint256[], bytes[])",
    params: [
      calls.map((call) => call.to),
      calls.map((call) => call.value ?? 0n),
      calls.map((call) => call.data || "0x"),
    ],
    // executeBatch is nonpayable. Native-value legs spend the AA's balance.
    value: 0n,
  });
}

const prepareAaExecuteBatchTransaction = async ({
  transactions,
  smartAccountAddress,
  chainMetadata,
  client,
}) =>
  buildAaExecuteBatchTransaction({
    calls: await resolveAaCalls(transactions),
    smartAccountAddress,
    chainMetadata,
    client,
  });

export async function probeAaBatchDirect({
  groups,
  adminAccount,
  chainMetadata,
  smartAccountAddress,
  client = THIRDWEB_CLIENT,
  estimateGasFn = estimateGas,
}) {
  const transactions = preparedTransactionsOf(groups);
  if (transactions.length === 0) return { ok: true, gas: 0n };
  if (!adminAccount?.address) {
    throw new Error("AA Exit direct probe requires the admin account");
  }
  const transaction = await prepareAaExecuteBatchTransaction({
    transactions,
    smartAccountAddress,
    chainMetadata,
    client,
  });
  const gas = await estimateGasFn({
    transaction,
    from: adminAccount.address,
  });
  return { ok: true, gas, transaction };
}

export async function diagnoseAaBatchFailureDirect({
  groups,
  adminAccount,
  chainMetadata,
  smartAccountAddress,
  client = THIRDWEB_CLIENT,
  simulateTransactionFn = simulateTransaction,
}) {
  try {
    const transactions = preparedTransactionsOf(groups);
    const transaction = await prepareAaExecuteBatchTransaction({
      transactions,
      smartAccountAddress,
      chainMetadata,
      client,
    });
    await simulateTransactionFn({
      transaction,
      from: adminAccount.address,
    });
    return {
      kind: "execution",
      message:
        "Direct gas estimation failed after transaction simulation passed.",
    };
  } catch (error) {
    return {
      kind: "execution",
      message: `Transaction simulation failed: ${exitPreflightError(error)}`,
    };
  }
}

/**
 * Build the same unsigned smart-account UserOp Thirdweb would build for a real
 * batch and stop after sponsorship / gas estimation. prepareUserOp never calls
 * eth_sendUserOperation, so this is safe to use as a dry-run gate.
 *
 * Passing sponsorGas=false is used only for singleton diagnosis: if gas
 * estimation succeeds without sponsorship while the sponsored probe failed,
 * the failure is paymaster-specific rather than transaction execution itself.
 */
export async function probeAaBatch({
  groups,
  adminAccount,
  chainMetadata,
  smartAccountAddress,
  sponsorGas = true,
  prepareUserOpFn = prepareUserOp,
}) {
  const transactions = preparedTransactionsOf(groups);
  if (transactions.length === 0) return { ok: true, userOp: null };
  if (!adminAccount?.address) {
    throw new Error("AA Exit probe requires the smart wallet admin account");
  }
  if (!chainMetadata?.id) {
    throw new Error("AA Exit probe requires the active chain metadata");
  }

  const userOp = await prepareUserOpFn({
    transactions,
    adminAccount,
    client: THIRDWEB_CLIENT,
    smartWalletOptions: { chain: chainMetadata, sponsorGas },
    // A counterfactual smart account may legitimately not be deployed on this
    // chain yet. Probing must not mark it as "deploying" and then wait for a
    // transaction that, by definition, we never submit.
    waitForDeployment: false,
  });

  if (
    smartAccountAddress &&
    userOp?.sender &&
    userOp.sender.toLowerCase() !== smartAccountAddress.toLowerCase()
  ) {
    throw new Error(
      `AA Exit probe built UserOp for ${userOp.sender}, expected ${smartAccountAddress}`,
    );
  }
  return { ok: true, userOp };
}

export async function diagnoseAaBatchFailure(args) {
  try {
    await probeAaBatch({ ...args, sponsorGas: false });
    return {
      kind: "sponsorship",
      message:
        "Transaction simulation passed, but Thirdweb sponsorship failed.",
    };
  } catch (error) {
    return {
      kind: "execution",
      message: `Transaction simulation failed: ${exitPreflightError(error)}`,
    };
  }
}

/**
 * One atomic batch, dry-run once. A batch that cannot pass preflight is NOT
 * split into pre-planned sub-batches (scan-time amounts would go stale as
 * earlier batches move balances) and NOT handed back for manual selection:
 * it returns `autoIsolate`, and the caller submits each unit on its own via
 * runAaExitGroups, where every group is re-preflighted against live balances
 * and rebuilt before signing. `selectedUnitIds` remains for tests/callers
 * that deliberately narrow the set.
 */
export async function planAaExitBatches({
  groups,
  chainMetadata,
  recipient,
  probe,
  selectedUnitIds = null,
  onProbe = noop,
}) {
  const units = executableExitUnits(groups).filter(
    (group) => !selectedUnitIds || selectedUnitIds.has(group.uniqueId),
  );

  if (units.length === 0) {
    return { batches: [], probeCount: 0 };
  }

  const materialized = materializeExitCandidate({
    units,
    chainMetadata,
    recipient,
  });
  emitProgress(onProbe, { probeCount: 1, candidateCount: units.length });
  try {
    await probe(materialized);
    return { batches: [{ units, groups: materialized }], probeCount: 1 };
  } catch (error) {
    // No manual pick-and-try: the caller falls back to submitting each unit
    // on its own (runAaExitGroups with combinedAllowed: false), where every
    // group gets a fresh preflight against live balances, a broken item is
    // skipped with its reason, and the rest still exit.
    return {
      batches: [],
      probeCount: 1,
      autoIsolate: true,
      fullBatchError: exitPreflightError(error),
    };
  }
}

/**
 * Dry-run every unit on its own. Simulation only — nothing is sent.
 * `aloneOk: false` means that item cannot be handed over at all right now.
 * Every item passing alone while the combined batch fails means the items clash:
 * two of them are asking for the same balance, or the batch as a whole exceeds a
 * gas/size limit.
 */
export async function triageAaExitUnits({
  groups,
  chainMetadata,
  recipient,
  probe,
  diagnose,
  onProbe = noop,
}) {
  const units = executableExitUnits(groups);
  let completed = 0;
  return Promise.all(
    units.map(async (unit) => {
      const candidate = materializeExitCandidate({
        units: [unit],
        chainMetadata,
        recipient,
      });
      let aloneOk = true;
      let diagnosis = null;
      try {
        await probe(candidate);
      } catch (error) {
        aloneOk = false;
        diagnosis = diagnose
          ? await diagnose(unit, error)
          : { kind: "unknown", message: exitPreflightError(error) };
      }
      completed += 1;
      emitProgress(onProbe, { completed, total: units.length });
      return {
        uniqueId: unit.uniqueId,
        label: unit.label,
        aloneOk,
        message: diagnosis?.message || null,
      };
    }),
  );
}

export async function buildNativeGroup({
  owner,
  chainName,
  chainMetadata,
  recipient,
}) {
  try {
    const balance = await PROVIDER(chainName).getBalance(owner);
    if (balance.lte(0)) return null;
    return {
      kind: "native",
      uniqueId: "native",
      label: "Native ETH",
      level: 0,
      dependent: false,
      txns: [
        prepareTransaction({
          to: recipient,
          chain: chainMetadata,
          client: THIRDWEB_CLIENT,
          value: BigInt(balance.toString()),
        }),
      ],
      buildError: null,
    };
  } catch (error) {
    logger.warn("AA Exit: could not read native balance", error);
    // A row, not silence: otherwise the chain would read as fully exited with
    // ETH still sitting in the smart wallet
    return {
      kind: "native",
      uniqueId: "native",
      label: "Native ETH",
      level: 0,
      dependent: false,
      txns: [],
      buildError: `Could not read the native ETH balance (${exitPreflightError(
        error,
      )}). Any ETH was left behind — retry to scan again.`,
    };
  }
}

/**
 * Everything the wallet can hand over on this chain, in the order it should go:
 * protocol positions (unstake + transfer, no reward claims), loose wallet
 * tokens, native ETH last. The $1 fee is returned separately as feeGroup and
 * never rides in these groups.
 */
export async function scanAaExit({
  owner,
  recipient,
  chainName,
  chainMetadata,
  updateProgress = noop,
  onScanProgress = noop,
  walletTokensOverride = null,
  forceRefreshWalletTokens = false,
}) {
  const protocols = collectExitProtocols(chainName);
  emitProgress(onScanProgress, {
    stage: "protocols",
    completed: 0,
    total: protocols.length,
  });
  const protocolGroups = await buildProtocolGroups({
    protocols,
    owner,
    recipient,
    // Safe default: level 1 skips the reward-claim leg entirely. Unstake +
    // transfer is the whole exit; unclaimed rewards stay behind for the user
    // (or their AI) to claim later, instead of a flaky claim reverting the
    // batch that carries the principal.
    level: 1,
    updateProgress,
    onProtocolScanned: ({ protocol, completed, total, found, failed }) =>
      emitProgress(onScanProgress, {
        stage: "protocols",
        completed,
        total,
        found:
          found && !failed
            ? {
                kind: "protocol",
                id: protocol.uniqueId,
                label: protocol.label,
              }
            : null,
      }),
  });
  const excludeAddresses = new Set([
    ...sweptAddressesOf(protocolGroups),
    ...(await calledAddressesOf(protocolGroups)),
  ]);

  let walletTokens = [];
  let walletScanError = null;
  let walletTokenCacheInfo = null;
  emitProgress(onScanProgress, { stage: "wallet-fetch" });
  try {
    if (Array.isArray(walletTokensOverride)) {
      walletTokens = walletTokensOverride;
    } else {
      const fetched = await fetchAaExitWalletTokens(chainName, owner, {
        forceRefresh: forceRefreshWalletTokens,
      });
      walletTokens = fetched.tokens;
      walletTokenCacheInfo = {
        fetchedAt: fetched.fetchedAt,
        fromCache: fetched.fromCache,
      };
    }
  } catch (error) {
    walletScanError = error;
    logger.warn("AA Exit: wallet token scan unavailable", error);
  }
  const walletTokenSnapshot = walletScanError ? null : walletTokens;

  let untransferableTokens = [];
  let uncheckedTokens = [];
  if (!walletScanError) {
    const preflight = await preflightWalletTokens({
      walletTokens,
      owner,
      recipient,
      chainName,
      excludeAddresses,
      // A forced refresh is the user saying the on-chain picture may have moved,
      // so the derived balances must be re-read too
      useCache: !forceRefreshWalletTokens,
      onTokenScanned: ({ completed, total, token, transferable }) => {
        const tokenLabel =
          token?.optimized_symbol || token?.symbol || token?.id || null;
        emitProgress(onScanProgress, {
          stage: "tokens",
          completed,
          total,
          tokenSymbol: tokenLabel,
          transferable,
          found:
            transferable && token?.id
              ? {
                  kind: "token",
                  id: token.id.toLowerCase(),
                  label: tokenLabel,
                }
              : null,
        });
      },
    });
    walletTokens = preflight.walletTokens;
    untransferableTokens = preflight.untransferableTokens;
    uncheckedTokens = preflight.uncheckedTokens;
  }

  let feePlan = walletScanError
    ? null
    : selectFeeToken({ walletTokens, excludeAddresses });
  if (feePlan) {
    feePlan = await clampFeeToChainBalance(feePlan, { owner, chainName });
  }

  // No claimed-rewards group: the safe scan never claims, so there is nothing
  // to materialize. materializeExitCandidate stays for compatibility with
  // level-0 groups built elsewhere.
  const groups = [...protocolGroups];

  // The fee is deliberately NOT an exit group. Its amount stays reserved out
  // of the wallet sweep (buildWalletSweepGroups subtracts it), and the caller
  // submits feeGroup separately, best-effort, only after principal has moved.
  // A fee failure then strands at most ~$1 in the AA — it can never revert or
  // block the exit itself.
  const feeGroup = buildFeeGroup({ feePlan, chainMetadata });

  if (walletScanError) {
    groups.push(walletScanFailureGroup(walletScanError));
  } else {
    groups.push(
      ...buildWalletSweepGroups({
        walletTokens,
        feePlan,
        excludeAddresses,
        chainMetadata,
        recipient,
      }),
    );
  }

  if (uncheckedTokens.length > 0) {
    groups.push(uncheckedTokensGroup(uncheckedTokens));
  }

  emitProgress(onScanProgress, { stage: "native" });
  const nativeGroup = await buildNativeGroup({
    owner,
    chainName,
    chainMetadata,
    recipient,
  });
  if (nativeGroup) {
    groups.push(nativeGroup);
    if (!nativeGroup.buildError) {
      emitProgress(onScanProgress, {
        stage: "native",
        found: { kind: "native", id: "native", label: "Native ETH" },
      });
    }
  }

  // Nothing to hand over means nothing to charge for — otherwise a wallet whose
  // only asset is under a dollar would pay the fee and receive nothing
  const movesSomething = groups.some((group) => group.txns.length > 0);
  if (!movesSomething) {
    return {
      groups: groups.filter((group) => group.buildError),
      feePlan: null,
      feeGroup: null,
      walletScanError,
      walletTokenSnapshot,
      walletTokenCacheInfo,
      untransferableTokens,
      sharedAssets: [],
    };
  }

  return {
    groups,
    feePlan,
    feeGroup,
    walletScanError,
    walletTokenSnapshot,
    walletTokenCacheInfo,
    untransferableTokens,
    // Only useful when a combined batch fails while every item passes alone
    sharedAssets: sharedExitAssets(protocols),
  };
}

// 0: with claim leg (legacy/manual rebuilds only). 1: no claim leg — the safe
// default the scan builds. 2: the same transactions, one per submission. Fee
// and native are a single transaction each, so splitting them would change
// nothing.
const NEXT_LEVEL = {
  protocol: { 0: 1, 1: 2 },
  rewards: { 0: 2 },
  sweep: { 0: 2 },
  fee: {},
  native: {},
};

export const nextExitLevel = (group) =>
  NEXT_LEVEL[group.kind]?.[group.level] ?? null;

/**
 * Whether everything the scan found has actually left the wallet. Judged from the
 * groups rather than from the statuses alone: a group that never built, or one a
 * stopped run never got to, has no status at all and must still count as left
 * behind — "Done" is what tells a user it is safe to walk away.
 */
export const isAaExitComplete = (groups, statuses) =>
  groups.every(
    (group) =>
      !group.buildError &&
      (statuses[group.uniqueId] === "success" || group.txns.length === 0),
  );

export const LEVEL_LABEL = { 0: null, 1: "no-claim", 2: "split" };

// A run that stops leaves the same explanation on every row it touched, whether
// it stopped on a whole batch or part way through a split one
const TERMINAL_MESSAGE = {
  cancelled: "Transaction cancelled.",
  unknown:
    "This row's status is unknown. Check your wallet or the block explorer before trying again.",
};

const submit = (send, payload, onStage) =>
  new Promise((resolve, reject) => {
    send(payload, { onSuccess: resolve, onError: reject, onStage });
  });

export const transactionHashFromResult = (data) =>
  data?.transactionHash || data?.receipts?.[0]?.transactionHash || "";

export class AaExitSubmissionError extends Error {
  constructor(
    cause,
    {
      stage,
      submitted = false,
      userOpHash,
      transactionHash,
      submissionUnknown = false,
    },
  ) {
    super(cause?.message || String(cause));
    this.name = "AaExitSubmissionError";
    this.cause = cause;
    this.stage = stage;
    this.submitted = submitted;
    this.userOpHash = userOpHash;
    this.transactionHash = transactionHash;
    this.submissionUnknown = submissionUnknown;
    if (cause?.code !== undefined) this.code = cause.code;
  }
}

const beforeSubmissionError = (message) =>
  new AaExitSubmissionError(new Error(message), {
    stage: "preparing",
    submitted: false,
  });

// Callers outside this module run their own guards before handing over a batch
// (wrong chain, missing admin). Throwing a plain Error there would be classified
// as "unknown" and reported as "check your wallet" for something that never
// reached the network — see aaExitFailureOutcome.
export const aaExitBeforeSubmissionError = beforeSubmissionError;

/**
 * What a failed submission attempt actually was.
 * An AaExitSubmissionError records whether anything reached the network, and that
 * record outranks the message-pattern classifier: a failure that never submitted
 * cannot be "unknown", however its message reads. classifyEmergencyExitBatchError
 * falls through to UNKNOWN for anything it does not recognise, which used to bury
 * actionable causes — admin out of gas, gas above the safety limit, not an admin —
 * under "this row's status is unknown, check your wallet".
 * "fallback" means nothing is known to have been sent and the message says the
 * wallet rejected the batch itself, so resending the groups one by one is safe.
 */
const aaExitFailureOutcome = (error) => {
  if (error?.submitted && error?.userOpHash) return "submitted";
  const kind = classifyEmergencyExitBatchError(error);
  // A wallet rejection is also submitted: false, so it has to be recognised
  // before the pre-submission branch claims it
  if (kind === FAILURE.USER_REJECTED) return "cancelled";
  if (error instanceof AaExitSubmissionError) {
    return error.submitted &&
      (error.submissionUnknown || kind === FAILURE.UNKNOWN)
      ? "unknown"
      : "pre-submit-failed";
  }
  // A plain error carries no submission record, so a missing receipt or a lost
  // transport stays conservatively unknown rather than inviting a duplicate exit
  if (error?.submissionUnknown || kind === FAILURE.UNKNOWN) return "unknown";
  return "fallback";
};

const errorDetails = (error) => {
  const seen = new Set();
  const details = [];
  let current = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (current.message) details.push(current.message);
    if (current.shortMessage) details.push(current.shortMessage);
    if (current.details) details.push(current.details);
    current = current.cause || current.error;
  }
  return details.join(" ").toLowerCase();
};

const isDefiniteBundlerRejection = (error) => {
  const details = errorDetails(error);
  if (!details.includes("eth_senduseroperation error:")) return false;
  const status = Number(details.match(/status:\s*(\d{3})/)?.[1]);
  if (status === 200) return true;
  return (
    status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status)
  );
};

/**
 * Build, sign, broadcast and track the UserOperation as explicit stages. This
 * keeps the deterministic UserOp hash even when a bundler response is lost,
 * which is the boundary between a safe retry and a potentially duplicated
 * emergency exit.
 */
export async function sendAaExitBatch({
  transactions,
  adminAccount,
  chainMetadata,
  expectedSmartAccountAddress,
  sponsorGas = true,
  client = THIRDWEB_CLIENT,
  prepareUserOpFn = prepareUserOp,
  signUserOpFn = signUserOp,
  getUserOpHashFn = getUserOpHash,
  bundleUserOpFn = bundleUserOp,
  waitForUserOpReceiptFn = waitForUserOpReceipt,
  onStage = noop,
}) {
  if (!adminAccount?.address) {
    throw beforeSubmissionError(
      "AA Exit could not resolve the smart wallet admin account",
    );
  }
  if (!chainMetadata?.id) {
    throw beforeSubmissionError(
      "AA Exit could not resolve the submission chain",
    );
  }
  if (!expectedSmartAccountAddress) {
    throw beforeSubmissionError(
      "AA Exit could not resolve the expected smart wallet address",
    );
  }
  if (!Array.isArray(transactions) || transactions.length === 0) {
    throw beforeSubmissionError("AA Exit has no transactions to submit");
  }

  const wrongChain = transactions.find(
    (transaction) => transaction?.chain?.id !== chainMetadata.id,
  );
  if (wrongChain) {
    throw beforeSubmissionError(
      `AA Exit refused a cross-chain batch: expected chain ${
        chainMetadata.id
      }, got ${wrongChain?.chain?.id ?? "unknown"}`,
    );
  }

  const smartWalletOptions = { chain: chainMetadata, sponsorGas };
  const bundlerOptions = { chain: chainMetadata, client };
  let stage = "preparing";
  let localUserOpHash;
  emitProgress(onStage, { stage });

  try {
    const unsignedUserOp = await prepareUserOpFn({
      transactions,
      adminAccount,
      client,
      smartWalletOptions,
      // The manual staged path cannot clear Thirdweb's module-global deploying
      // flag. The real deployment state is still checked on every preparation.
      waitForDeployment: false,
    });

    if (
      !unsignedUserOp?.sender ||
      unsignedUserOp.sender.toLowerCase() !==
        expectedSmartAccountAddress.toLowerCase()
    ) {
      throw new Error(
        `AA Exit smart wallet mismatch on chain ${
          chainMetadata.id
        }: expected ${expectedSmartAccountAddress}, got ${
          unsignedUserOp?.sender || "unknown"
        }`,
      );
    }

    stage = "signing";
    emitProgress(onStage, { stage });
    const signedUserOp = await signUserOpFn({
      client,
      userOp: unsignedUserOp,
      chain: chainMetadata,
      adminAccount,
    });
    localUserOpHash = await getUserOpHashFn({
      client,
      userOp: signedUserOp,
      chain: chainMetadata,
    });
    const validityWindow = parsePaymasterValidityWindow(
      signedUserOp.paymasterAndData,
    );
    const signedNonce = normalizedNonce(signedUserOp.nonce);
    const pendingMetadata = {
      ...(signedNonce !== undefined ? { nonce: signedNonce } : {}),
      ...(validityWindow
        ? { paymasterValidUntil: validityWindow.validUntil }
        : {}),
    };

    stage = "submitting";
    emitProgress(onStage, {
      stage,
      userOpHash: localUserOpHash,
      ...pendingMetadata,
    });
    let userOpHash;
    try {
      userOpHash = await bundleUserOpFn({
        userOp: signedUserOp,
        options: bundlerOptions,
      });
    } catch (error) {
      if (isDefiniteBundlerRejection(error)) {
        emitProgress(onStage, {
          stage: "rejected",
          userOpHash: localUserOpHash,
        });
        throw error;
      }
      logger.error(
        "AA Exit bundler response was lost",
        `stage=${stage}`,
        `chain=${chainMetadata.id}`,
        `smartAccount=${expectedSmartAccountAddress}`,
        `userOpHash=${localUserOpHash}`,
        error,
      );
      emitProgress(onStage, {
        stage: "submitted",
        userOpHash: localUserOpHash,
        ...pendingMetadata,
        submissionUnknown: true,
      });
      throw new AaExitSubmissionError(error, {
        stage,
        submitted: true,
        userOpHash: localUserOpHash,
        submissionUnknown: true,
      });
    }
    if (
      !isUserOpHash(userOpHash) ||
      userOpHash.toLowerCase() !== localUserOpHash.toLowerCase()
    ) {
      emitProgress(onStage, {
        stage: "submitted",
        userOpHash: localUserOpHash,
        ...pendingMetadata,
        submissionUnknown: true,
      });
      throw new AaExitSubmissionError(
        new Error(
          `AA Exit bundler returned ${
            userOpHash || "no UserOp hash"
          }, expected ${localUserOpHash}`,
        ),
        {
          stage,
          submitted: true,
          userOpHash: localUserOpHash,
          submissionUnknown: true,
        },
      );
    }

    stage = "submitted";
    emitProgress(onStage, { stage, userOpHash, ...pendingMetadata });
    const receipt = await waitForUserOpReceiptFn({
      ...bundlerOptions,
      userOpHash,
    });
    stage = "confirmed";
    emitProgress(onStage, {
      stage,
      userOpHash,
      transactionHash: receipt.transactionHash,
    });
    return {
      userOpHash,
      transactionHash: receipt.transactionHash,
      receipt,
    };
  } catch (error) {
    if (error instanceof AaExitSubmissionError) throw error;
    const submitted = stage === "submitted" || stage === "confirmed";
    const userOpHash = submitted ? localUserOpHash : undefined;
    logger.error(
      "AA Exit submission failed",
      `stage=${stage}`,
      `chain=${chainMetadata.id}`,
      `smartAccount=${expectedSmartAccountAddress}`,
      `userOpHash=${userOpHash || "none"}`,
      error,
    );
    throw new AaExitSubmissionError(error, {
      stage,
      submitted,
      userOpHash,
    });
  }
}

const getAaExitContractCode = ({ client, chainMetadata, address }) =>
  eth_getCode(getRpcClient({ client, chain: chainMetadata }), { address });

const getAaExitNativeBalance = ({ client, chainMetadata, address }) =>
  eth_getBalance(getRpcClient({ client, chain: chainMetadata }), { address });

/**
 * Native balance of the wallet that actually pays for a direct exit.
 * Direct mode sends a plain `admin -> AA.executeBatch` transaction, so gas comes
 * out of the admin EOA — never the smart wallet, and never Thirdweb credits. The
 * page shows this before asking for a signature because the two are easy to
 * confuse when the smart wallet is the one visibly holding ETH.
 */
export const readAaExitAdminGasBalance = async ({
  adminAddress,
  chainMetadata,
  client = THIRDWEB_CLIENT,
  getBalanceFn = getAaExitNativeBalance,
}) => {
  if (!ethers.utils.isAddress(adminAddress || "") || !chainMetadata?.id) {
    return null;
  }
  try {
    const balance = await getBalanceFn({
      client,
      chainMetadata,
      address: adminAddress,
    });
    return { address: adminAddress, balanceWei: balance.toString() };
  } catch (error) {
    logger.warn("AA Exit: could not read the admin gas balance", error);
    return null;
  }
};

export const AA_EXIT_GAS_PAYER_NOTE =
  "Gas for a direct exit comes from the admin wallet, not the smart wallet — ETH held inside the smart wallet and Thirdweb credits cannot pay for it.";

/**
 * Direct mode is the default on all three chains (Arbitrum / Base / Optimism
 * share this exact logic; only the chain id, RPC and held positions differ),
 * so by default the admin EOA pays gas in its own ETH and no paymaster is
 * involved. That strands one common case completely: in-app-wallet users
 * whose admin holds no ETH on the chain — every item fails before submission
 * and gets skipped, so nothing ever moves. The same goes for a
 * counterfactual (undeployed) smart account, which direct mode cannot call
 * at all. Both failures are provably pre-submission (nothing reached the
 * network), so the same calls can safely be retried as a sponsored
 * UserOperation where the Thirdweb paymaster covers gas. Anything that may
 * have been submitted, was rejected by the user, or failed for a
 * position-specific reason (simulation revert etc.) must NOT fall back:
 * resending could double-exit, override the user's rejection, or just
 * re-fail item by item behind extra signature prompts.
 */
export const shouldFallbackToSponsoredAaExit = (error) =>
  error instanceof AaExitSubmissionError &&
  error.submitted === false &&
  /top up that address|insufficient funds|requires the smart account to be deployed/i.test(
    error.message || "",
  );

const chainLabelOf = (chainMetadata) =>
  chainMetadata?.name || `chain ${chainMetadata?.id ?? "unknown"}`;

export async function sendAaExitBatchDirect({
  transactions,
  adminAccount,
  chainMetadata,
  expectedSmartAccountAddress,
  client = THIRDWEB_CLIENT,
  resolveCallsFn = resolveAaCalls,
  getCodeFn = getAaExitContractCode,
  isAdminFn = isAdmin,
  simulateTransactionFn = simulateTransaction,
  estimateGasFn = estimateGas,
  getAdminBalanceFn = getAaExitNativeBalance,
  getGasPriceFn = getGasPrice,
  sendTransactionFn = sendTransaction,
  waitForReceiptFn = waitForReceipt,
  maxBlocksWaitTime = 3_000,
  onStage = noop,
}) {
  if (!adminAccount?.address) {
    throw beforeSubmissionError(
      "AA Exit could not resolve the smart wallet admin account",
    );
  }
  if (!ethers.utils.isAddress(adminAccount.address)) {
    throw beforeSubmissionError("AA Exit resolved an invalid admin address");
  }
  if (!chainMetadata?.id) {
    throw beforeSubmissionError(
      "AA Exit could not resolve the direct submission chain",
    );
  }
  if (!ethers.utils.isAddress(expectedSmartAccountAddress || "")) {
    throw beforeSubmissionError(
      "AA Exit could not resolve the expected smart wallet address",
    );
  }
  if (!Array.isArray(transactions) || transactions.length === 0) {
    throw beforeSubmissionError("AA Exit has no transactions to submit");
  }
  const wrongChain = transactions.find(
    (transaction) => transaction?.chain?.id !== chainMetadata.id,
  );
  if (wrongChain) {
    throw beforeSubmissionError(
      `AA Exit refused a cross-chain direct batch: expected chain ${
        chainMetadata.id
      }, got ${wrongChain?.chain?.id ?? "unknown"}`,
    );
  }

  let stage = "preparing";
  let transactionHash;
  emitProgress(onStage, { stage });

  try {
    const calls = await resolveCallsFn(transactions);
    const transaction = buildAaExecuteBatchTransaction({
      calls,
      smartAccountAddress: expectedSmartAccountAddress,
      chainMetadata,
      client,
    });
    const accountContract = getContract({
      client,
      chain: chainMetadata,
      address: expectedSmartAccountAddress,
    });

    const code = await getCodeFn({
      client,
      chainMetadata,
      address: expectedSmartAccountAddress,
    });
    if (!code || code === "0x" || code === "0x0") {
      throw new Error(
        "AA Exit direct mode requires the smart account to be deployed on this chain",
      );
    }
    const adminAuthorized = await isAdminFn({
      contract: accountContract,
      signer: adminAccount.address,
    });
    if (!adminAuthorized) {
      throw new Error(
        `${adminAccount.address} is not an admin of ${expectedSmartAccountAddress}`,
      );
    }

    await simulateTransactionFn({
      transaction,
      from: adminAccount.address,
    });
    const gas = BigInt(
      await estimateGasFn({
        transaction,
        from: adminAccount.address,
      }),
    );
    if (gas > AA_EXIT_DIRECT_GAS_LIMIT) {
      throw new Error(
        `This batch needs ${gas.toLocaleString(
          "en-US",
        )} gas, above the 25,600,000 safety limit. Send the items one at a time instead.`,
      );
    }
    const [adminBalance, gasPrice] = await Promise.all([
      getAdminBalanceFn({
        client,
        chainMetadata,
        address: adminAccount.address,
      }),
      getGasPriceFn({ client, chain: chainMetadata }),
    ]);
    const minimumGasCost = gas * BigInt(gasPrice);
    if (BigInt(adminBalance) < minimumGasCost) {
      throw new Error(
        `${AA_EXIT_GAS_PAYER_NOTE} Admin wallet ${
          adminAccount.address
        } holds ${ethers.utils.formatEther(
          adminBalance.toString(),
        )} ETH on ${chainLabelOf(
          chainMetadata,
        )} but this transaction needs at least ${ethers.utils.formatEther(
          minimumGasCost.toString(),
        )} ETH. Top up that address.`,
      );
    }

    stage = "signing";
    emitProgress(onStage, { stage });
    const sent = await sendTransactionFn({
      transaction,
      account: adminAccount,
    });
    transactionHash = sent?.transactionHash;
    if (!isTransactionHash(transactionHash)) {
      throw new Error("AA Exit wallet returned no valid transaction hash");
    }

    stage = "submitted";
    emitProgress(onStage, { stage, transactionHash });
    let receipt;
    try {
      receipt = await waitForReceiptFn({
        client,
        chain: chainMetadata,
        transactionHash,
        maxBlocksWaitTime,
      });
    } catch (error) {
      throw new AaExitSubmissionError(error, {
        stage,
        submitted: true,
        transactionHash,
        submissionUnknown: true,
      });
    }
    if (receipt?.status === "reverted") {
      emitProgress(onStage, { stage: "reverted", transactionHash });
      throw new AaExitSubmissionError(
        new Error(
          `AA Exit direct transaction reverted atomically: ${transactionHash}`,
        ),
        { stage, submitted: true, transactionHash },
      );
    }

    stage = "confirmed";
    emitProgress(onStage, { stage, transactionHash });
    return { transactionHash, receipt };
  } catch (error) {
    if (error instanceof AaExitSubmissionError) throw error;
    const submitted = isTransactionHash(transactionHash);
    const submissionUnknown =
      submitted && classifyEmergencyExitBatchError(error) === FAILURE.UNKNOWN;
    logger.error(
      "AA Exit direct submission failed",
      `stage=${stage}`,
      `chain=${chainMetadata.id}`,
      `smartAccount=${expectedSmartAccountAddress}`,
      `transactionHash=${transactionHash || "none"}`,
      error,
    );
    throw new AaExitSubmissionError(error, {
      stage,
      submitted,
      transactionHash,
      submissionUnknown,
    });
  }
}

export const isAaExitUserOpReceiptFailure = (error) =>
  errorDetails(error).includes("userop failed");

export const transactionHashFromAaExitUserOpError = (error) =>
  errorDetails(error).match(/txhash:\s*(0x[0-9a-f]{64})/i)?.[1] || "";

export async function waitForPendingAaExitUserOp({
  chainMetadata,
  userOpHash,
  client = THIRDWEB_CLIENT,
  timeoutMs = 15_000,
  intervalMs = 3_000,
  waitForUserOpReceiptFn = waitForUserOpReceipt,
}) {
  if (!chainMetadata?.id) {
    throw new Error("AA Exit pending UserOp requires chain metadata");
  }
  if (!isUserOpHash(userOpHash)) {
    throw new Error("AA Exit pending UserOp requires a valid UserOp hash");
  }
  return waitForUserOpReceiptFn({
    chain: chainMetadata,
    client,
    userOpHash,
    timeoutMs,
    intervalMs,
  });
}

export async function waitForPendingAaExitDirectTransaction({
  chainMetadata,
  transactionHash,
  client = THIRDWEB_CLIENT,
  maxBlocksWaitTime = 100,
  waitForReceiptFn = waitForReceipt,
}) {
  if (!chainMetadata?.id) {
    throw new Error(
      "AA Exit pending direct transaction requires chain metadata",
    );
  }
  if (!isTransactionHash(transactionHash)) {
    throw new Error(
      "AA Exit pending direct transaction requires a valid transaction hash",
    );
  }
  return waitForReceiptFn({
    chain: chainMetadata,
    client,
    transactionHash,
    maxBlocksWaitTime,
  });
}

/**
 * Send the groups, shrinking the batch every time one fails safely:
 * every group in one userOp -> one group per userOp -> one transaction per
 * userOp. A failure that may already have been submitted (timeout, missing
 * receipt) stops the whole run instead, because retrying it could exit twice.
 *
 * rebuildGroup(group, nextLevel, allGroups) returns a group with fresh
 * transactions for that level, or null when there is nothing left to move.
 */
export async function executeAaExitPlan({
  plan,
  sendBatchTransaction,
  updateGroup,
  onBatchStage = noop,
  splitTransactions = false,
}) {
  let completedBatches = 0;
  const batches = plan.batches || [];
  for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
    const batch = batches[batchIndex];
    const units = batch.units || [];
    const calls = preparedTransactionsOf(batch.groups);
    const batchContext = {
      batchIndex,
      batchCount: batches.length,
      groupIds: units.map((group) => group.uniqueId),
    };
    const emitBatchStage = (event) =>
      emitProgress(onBatchStage, { ...event, ...batchContext });
    units.forEach((group) =>
      updateGroup(group.uniqueId, { status: "sending", error: undefined }),
    );
    let transactionIndex = 0;
    try {
      const submissions = splitTransactions
        ? calls.map((transaction) => [transaction])
        : [calls];
      let transactionHash = "";
      for (
        transactionIndex = 0;
        transactionIndex < submissions.length;
        transactionIndex += 1
      ) {
        const emitSubmissionStage = splitTransactions
          ? (event) =>
              emitBatchStage({
                ...event,
                transactionIndex,
                transactionCount: submissions.length,
              })
          : emitBatchStage;
        const data = await submit(
          sendBatchTransaction,
          submissions[transactionIndex],
          emitSubmissionStage,
        );
        transactionHash = transactionHashFromResult(data) || transactionHash;
      }
      units.forEach((group) =>
        updateGroup(group.uniqueId, {
          status: "success",
          error: undefined,
          transactionHash,
          ...(splitTransactions
            ? { progress: `${calls.length}/${calls.length}` }
            : {}),
        }),
      );
      completedBatches += 1;
    } catch (error) {
      const outcome = aaExitFailureOutcome(error);
      // A plan is a single atomic batch, so there is nothing to fall back to
      const status = outcome === "fallback" ? "pre-submit-failed" : outcome;
      const message =
        status === "submitted"
          ? `UserOperation ${error.userOpHash} was submitted and is still pending.`
          : status === "cancelled"
          ? TERMINAL_MESSAGE.cancelled
          : status === "unknown"
          ? TERMINAL_MESSAGE.unknown
          : error?.message || "UserOperation failed before submission";
      const rowStatus = status === "pre-submit-failed" ? "failed" : status;
      units.forEach((group) =>
        updateGroup(group.uniqueId, {
          status: rowStatus,
          error: message,
          userOpHash: error?.userOpHash,
          transactionHash: error?.transactionHash,
          ...(splitTransactions
            ? { progress: `${transactionIndex}/${calls.length}` }
            : {}),
        }),
      );
      return {
        status,
        error,
        userOpHash: error?.userOpHash,
        transactionHash: error?.transactionHash,
        failedBatch: batch,
        completedBatches,
      };
    }
  }

  return { status: "success", completedBatches };
}

export async function runAaExitGroups({
  groups,
  sendBatchTransaction,
  updateGroup,
  rebuildGroup,
  onFallback,
  onBatchStage = noop,
  combinedAllowed = true,
  forceSplitTransactions = false,
  // A group that fails its own preflight has sent nothing, so the run can mark it
  // and carry on. Off by default: a single-row retry has nothing to carry on to.
  // `submitted` / `unknown` / `cancelled` always stop — the first two may already
  // be on chain, and a wallet rejection means the user wants out.
  continueOnPreSubmitFailure = false,
}) {
  const live = groups.map((group) => ({ ...group }));

  for (const group of live) {
    if (group.buildError) {
      group.status = "failed";
      updateGroup(group.uniqueId, {
        status: "failed",
        error: group.buildError,
        level: group.level,
      });
    }
  }

  const executable = live.filter(
    (group) => !group.buildError && group.txns.length > 0,
  );
  // `live` carries the level and status each group ended on, so a caller
  // retrying a row later picks up where the degradation left off
  if (executable.length === 0) {
    return { status: "completed-with-groups", groups: live };
  }

  const markAll = (status, patch) =>
    executable.forEach((group) => {
      group.status = status;
      updateGroup(group.uniqueId, { status, ...patch });
    });

  const submitGroups = (calls, affectedGroups, metadata = {}) =>
    submit(sendBatchTransaction, calls, (event) =>
      emitProgress(onBatchStage, {
        ...event,
        groupIds: affectedGroups.map((group) => group.uniqueId),
        batchIndex: 0,
        batchCount: 1,
        ...metadata,
      }),
    );

  if (combinedAllowed) {
    markAll("sending", { error: undefined });
    try {
      const calls = executable.flatMap((group) => group.txns.flat(Infinity));
      const data = await submitGroups(calls, executable);
      const transactionHash = transactionHashFromResult(data);
      markAll("success", { error: undefined, transactionHash });
      return { status: "success", transactionHash, groups: live };
    } catch (error) {
      const outcome = aaExitFailureOutcome(error);
      if (outcome === "submitted") {
        markAll("submitted", {
          error: `UserOperation ${error.userOpHash} was submitted and is still pending.`,
          userOpHash: error.userOpHash,
        });
        return {
          status: "submitted",
          error,
          userOpHash: error.userOpHash,
          groups: live,
        };
      }
      if (outcome === "cancelled") {
        markAll("cancelled", { error: TERMINAL_MESSAGE.cancelled });
        return { status: "cancelled", error, groups: live };
      }
      if (outcome === "unknown") {
        markAll("unknown", {
          error:
            "Batch status is unknown. Refresh balances and check your wallet before trying again.",
          transactionHash: error?.transactionHash,
        });
        return {
          status: "unknown",
          error,
          transactionHash: error?.transactionHash,
          groups: live,
        };
      }
      if (outcome === "pre-submit-failed" && executable.length === 1) {
        markAll("failed", {
          error: error.message,
          transactionHash: error.transactionHash,
        });
        return {
          status: "pre-submit-failed",
          error,
          transactionHash: error.transactionHash,
          groups: live,
        };
      }
      // "fallback" and multi-group "pre-submit-failed" both mean the combined
      // batch moved nothing (never submitted, or reverted atomically), so
      // isolating per group is safe and automatic — the user never has to
      // pick items by hand.
      await onFallback?.(error);
      markAll("pending", { error: undefined });
    }
  }

  const sendSplit = async (group) => {
    const txns = group.txns.flat(Infinity);
    let sent = 0;
    let lastError = null;
    const unsent = [];
    for (const [index, txn] of txns.entries()) {
      updateGroup(group.uniqueId, {
        status: "sending",
        level: group.level,
        progress: `${sent}/${txns.length}`,
      });
      try {
        await submitGroups([txn], [group], {
          transactionIndex: index,
          transactionCount: txns.length,
          batchIndex: index,
          batchCount: txns.length,
        });
        sent += 1;
      } catch (error) {
        const outcome = aaExitFailureOutcome(error);
        if (outcome === "submitted") {
          return {
            stop: true,
            status: "submitted",
            error,
            userOpHash: error.userOpHash,
            sent,
            total: txns.length,
          };
        }
        if (outcome === "unknown") {
          return {
            stop: true,
            status: "unknown",
            error,
            transactionHash: error?.transactionHash,
            sent,
            total: txns.length,
          };
        }
        if (outcome === "cancelled") {
          return {
            stop: true,
            status: "cancelled",
            error,
            sent,
            total: txns.length,
          };
        }
        // One token that will not move must not hold back the ones after it
        if (outcome === "pre-submit-failed" && group.dependent) {
          return {
            stop: true,
            status: "pre-submit-failed",
            error,
            transactionHash: error.transactionHash,
            sent,
            total: txns.length,
          };
        }
        lastError = error;
        unsent.push(txn);
        // the rest of a dependent chain cannot run without this step
        if (group.dependent) break;
      }
    }
    // A retry must only carry what is still in the wallet: re-sending a transfer
    // that already landed can never succeed. Dependent chains are rebuilt from
    // fresh balances instead.
    if (!group.dependent && unsent.length > 0) group.txns = unsent;
    return { sent, total: txns.length, error: lastError };
  };

  // `slot` is the object inside `live`, mutated in place so a later group's
  // rebuild sees which claims actually went out
  const sendGroup = async (slot) => {
    for (;;) {
      if (slot.txns.length === 0) {
        // an earlier attempt already moved it, or the claim it depended on
        // never happened
        slot.status = "success";
        updateGroup(slot.uniqueId, {
          status: "success",
          error: undefined,
          note: "nothing left to move",
          level: slot.level,
        });
        return {};
      }

      if (forceSplitTransactions || slot.level >= 2) {
        const outcome = await sendSplit(slot);
        if (outcome.stop) {
          const rowStatus =
            outcome.status === "pre-submit-failed" ? "failed" : outcome.status;
          slot.status = rowStatus;
          updateGroup(slot.uniqueId, {
            status: rowStatus,
            error:
              outcome.status === "submitted"
                ? `UserOperation ${outcome.userOpHash} was submitted and is still pending.`
                : outcome.status === "pre-submit-failed"
                ? outcome.error?.message || "UserOperation was not submitted"
                : TERMINAL_MESSAGE[outcome.status],
            userOpHash: outcome.userOpHash,
            transactionHash: outcome.transactionHash,
            progress: `${outcome.sent ?? 0}/${
              outcome.total ?? slot.txns.length
            }`,
          });
          // A split that stopped part way through did send its earlier calls, but
          // the call it stopped on reached nothing, so later groups are still safe
          return continueOnPreSubmitFailure &&
            outcome.status === "pre-submit-failed"
            ? {}
            : outcome;
        }
        const allSent = outcome.sent === outcome.total;
        const status = allSent
          ? "success"
          : outcome.sent > 0
          ? "partial"
          : "failed";
        slot.status = status;
        updateGroup(slot.uniqueId, {
          status,
          level: slot.level,
          progress: `${outcome.sent}/${outcome.total}`,
          error: allSent
            ? undefined
            : outcome.error?.message || "Transaction failed",
        });
        return {};
      }

      updateGroup(slot.uniqueId, {
        status: "sending",
        error: undefined,
        level: slot.level,
      });
      let error;
      try {
        const data = await submitGroups(slot.txns.flat(Infinity), [slot]);
        slot.status = "success";
        updateGroup(slot.uniqueId, {
          status: "success",
          error: undefined,
          level: slot.level,
          transactionHash: transactionHashFromResult(data),
        });
        return {};
      } catch (caught) {
        error = caught;
      }

      const outcome = aaExitFailureOutcome(error);
      if (outcome === "submitted") {
        slot.status = "submitted";
        updateGroup(slot.uniqueId, {
          status: "submitted",
          error: `UserOperation ${error.userOpHash} was submitted and is still pending.`,
          userOpHash: error.userOpHash,
        });
        return {
          stop: true,
          status: "submitted",
          error,
          userOpHash: error.userOpHash,
        };
      }
      if (outcome === "cancelled") {
        slot.status = "cancelled";
        updateGroup(slot.uniqueId, {
          status: "cancelled",
          error: TERMINAL_MESSAGE.cancelled,
        });
        return { stop: true, status: "cancelled", error };
      }
      if (outcome === "unknown") {
        slot.status = "unknown";
        updateGroup(slot.uniqueId, {
          status: "unknown",
          error: TERMINAL_MESSAGE.unknown,
          transactionHash: error?.transactionHash,
        });
        return {
          stop: true,
          status: "unknown",
          error,
          transactionHash: error?.transactionHash,
        };
      }
      const next = nextExitLevel(slot);
      // Nothing moved, so independent transfers can go out one by one: a single
      // bad token then costs itself, not the whole chunk it was packed with
      const canSplit =
        !slot.dependent && next === 2 && slot.txns.flat(Infinity).length > 1;
      if (outcome === "pre-submit-failed" && !canSplit) {
        slot.status = "failed";
        updateGroup(slot.uniqueId, {
          status: "failed",
          error: error.message,
          transactionHash: error.transactionHash,
        });
        // Nothing reached the network, so the remaining groups are unaffected and
        // an item-by-item run can name the broken one and still deliver the rest
        return continueOnPreSubmitFailure
          ? {}
          : {
              stop: true,
              status: "pre-submit-failed",
              error,
              transactionHash: error.transactionHash,
            };
      }

      if (next === null) {
        slot.status = "failed";
        updateGroup(slot.uniqueId, {
          status: "failed",
          error: error?.message || "Transaction failed",
        });
        return {};
      }

      // A rebuild re-reads balances, so a position an earlier attempt already
      // half-moved comes back smaller — or empty, which the next pass resolves
      // as "nothing left to move". Returning null says exactly that; with no
      // rebuilder at all the same transactions carry over to be split.
      const rebuilt = rebuildGroup
        ? await rebuildGroup(slot, next, live)
        : slot;
      if (rebuilt?.buildError) {
        slot.status = "failed";
        updateGroup(slot.uniqueId, {
          status: "failed",
          level: next,
          error: rebuilt.buildError,
        });
        return {};
      }
      Object.assign(slot, {
        txns: rebuilt ? rebuilt.txns : [],
        level: next,
        status: undefined,
      });
    }
  };

  for (const slot of executable) {
    // recomputed here rather than at scan time: by now every protocol group has
    // its final level and status, so a degraded claim drops its rewards
    if (slot.kind === "rewards" && rebuildGroup) {
      const rebuilt = await rebuildGroup(slot, slot.level, live);
      slot.txns = rebuilt?.txns || [];
    }
    const outcome = await sendGroup(slot);
    if (outcome.stop) {
      return {
        status: outcome.status,
        error: outcome.error,
        userOpHash: outcome.userOpHash,
        transactionHash: outcome.transactionHash,
        groups: live,
      };
    }
  }

  return { status: "completed-with-groups", groups: live };
}

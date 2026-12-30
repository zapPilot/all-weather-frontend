import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Input,
  Progress,
  Spin,
  Switch,
  Tag,
  Typography,
  notification,
} from "antd";
import {
  useActiveAccount,
  useActiveWalletChain,
  useAdminWallet,
  useSwitchActiveWalletChain,
} from "thirdweb/react";
import { ethers } from "ethers";
import { ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import BasePage from "../basePage";
import { useWalletMode } from "../contextWrappers/WalletModeContext";
import openNotificationWithIcon from "../../utils/notification.js";
import { normalizeChainName } from "../../utils/chainHelper";
import {
  CHAIN_ID_TO_CHAIN,
  CHAIN_ID_TO_CHAIN_STRING,
  LOCK_EXPLORER_URLS,
} from "../../utils/general";
import {
  AA_EXIT_CHAINS,
  AA_EXIT_CHAIN_IDS,
  AA_EXIT_GAS_PAYER_NOTE,
  AA_EXIT_WALLET_TOKEN_CACHE_HOURS,
  EXIT_FEE_USD,
  PROTOCOL_TREASURY_ADDRESS,
  aaExitBeforeSubmissionError,
  aaExitPendingDirectTransactionStorageKey,
  aaExitPendingUserOpAction,
  aaExitPendingUserOpStorageKey,
  buildClaimedRewardsGroup,
  buildProtocolGroups,
  clearAaExitPreflightCache,
  clearPendingAaExitDirectTransaction,
  clearPendingAaExitUserOp,
  createPendingAaExitDirectTransaction,
  createPendingAaExitUserOp,
  executeAaExitPlan,
  isAaExitComplete,
  isAaExitUserOpReceiptFailure,
  isPendingAaExitUserOpDead,
  materializeExitCandidate,
  planAaExitBatches,
  probeAaBatch,
  probeAaBatchDirect,
  readAaExitAdminGasBalance,
  readPendingAaExitDirectTransaction,
  readPendingAaExitUserOp,
  runAaExitGroups,
  scanAaExit,
  sendAaExitBatch,
  sendAaExitBatchDirect,
  shouldFallbackToSponsoredAaExit,
  transactionHashFromAaExitUserOpError,
  waitForPendingAaExitDirectTransaction,
  waitForPendingAaExitUserOp,
  writePendingAaExitDirectTransaction,
  writePendingAaExitUserOp,
} from "../../utils/aaExit";
import {
  classifyEmergencyExitBatchError,
  EMERGENCY_EXIT_FAILURE_KIND,
} from "../../utils/emergencyExitExecution";
import logger from "../../utils/logger";
import { buildAgentHandoffText } from "../../utils/aaExitAgentHandoff";
import AgentHandoffCard from "../../components/aaExit/AgentHandoffCard";

const { Title, Text, Paragraph } = Typography;

const CHAIN_LABEL = { arbitrum: "Arbitrum", base: "Base", op: "Optimism" };

// Keyed by smart wallet (same address on all three chains). A device-wide key
// would prefill one wallet's destination while exiting another wallet.
const recipientStorageKey = (address) =>
  `aa-exit-recipient:v2:${(address || "").toLowerCase()}`;
const chainStatusStorageKey = (address) =>
  `aa-exit-chain-status:v1:${(address || "").toLowerCase()}`;

const readStoredJson = (key) => {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const KIND_TAG = {
  protocol: { color: "blue", text: "Position" },
  rewards: { color: "purple", text: "Rewards" },
  fee: { color: "gold", text: "Fee" },
  sweep: { color: "cyan", text: "Wallet" },
  native: { color: "geekblue", text: "ETH" },
};

const STATUS_COLOR = {
  pending: "text-gray-400",
  sending: "text-blue-500",
  success: "text-green-600",
  partial: "text-orange-500",
  failed: "text-red-500",
  cancelled: "text-yellow-600",
  unknown: "text-yellow-600",
  submitted: "text-blue-500",
};

const STATUS_ICON = {
  success: "✅",
  partial: "⚠️",
  failed: "❌",
  cancelled: "⏹️",
  unknown: "⚠️",
  submitted: "⏳",
};

const LEVEL_TAG = { 2: "split" };

const PAGE_SURFACE =
  "min-h-screen bg-gradient-to-br from-slate-50 via-blue-50 to-indigo-100";

const toRow = (group) => ({
  uniqueId: group.uniqueId,
  kind: group.kind,
  label: group.label,
  level: group.level,
  status: group.buildError ? "failed" : "pending",
  error: group.buildError || undefined,
  txnCount: group.txns.length,
});

const formatAmount = (raw, decimals) =>
  Number(ethers.utils.formatUnits(raw, decimals)).toLocaleString("en-US", {
    maximumFractionDigits: 6,
  });

const shortAddress = (address) =>
  `${address.slice(0, 6)}...${address.slice(-4)}`;

// Direct mode is the default (see below), so this only fires for users who
// turned it off and then hit a paymaster/bundler rejection on the sponsored
// path. Point them back at the toggle rather than at the batch itself.
const sponsorshipHint = (error, directMode) => {
  if (directMode) return "";
  return classifyEmergencyExitBatchError(error) ===
    EMERGENCY_EXIT_FAILURE_KIND.SAFE_TO_FALLBACK &&
    /paymaster|bundler|sponsor/i.test(error?.message || "")
    ? "This looks like a sponsorship problem rather than a problem with the batch. Turn on Direct mode above to pay gas from your admin wallet instead."
    : "";
};

const cacheAgeLabel = (fetchedAt) => {
  const minutes = Math.floor((Date.now() - fetchedAt) / 60_000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
};

const CHAIN_STATUS_LABEL = {
  done: "Done",
  partial: "Partially done — some items skipped",
  empty: "Nothing to move",
};

// Copyable summary for the user's own AI (or their future self): what moved,
// what was skipped or left unclaimed, and the fact that any further
// unwinding/swapping is theirs to do — this page deliberately does none.
const buildHandoffText = ({
  smartAccountAddress,
  recipient,
  chainStatus,
  currentChain,
  rows,
  untransferableTokens,
  feeStatus,
}) => {
  const lines = [
    "AA wallet exit handoff",
    `Smart wallet (AA): ${smartAccountAddress}`,
    `Destination wallet (my own EOA): ${recipient || "(not set)"}`,
    "",
    "Chain progress:",
  ];
  for (const chain of AA_EXIT_CHAINS) {
    const entry = chainStatus[chain];
    lines.push(
      `- ${CHAIN_LABEL[chain]}: ${
        entry
          ? CHAIN_STATUS_LABEL[entry.status] || entry.status
          : "not done yet"
      }${entry?.summary ? ` (${entry.summary})` : ""}`,
    );
  }
  const skipped = rows.filter(
    (row) => row.status === "failed" || row.status === "partial",
  );
  if (skipped.length > 0) {
    lines.push("", `Skipped on ${CHAIN_LABEL[currentChain] || currentChain}:`);
    skipped.forEach((row) =>
      lines.push(`- ${row.label}: ${row.error || row.status}`),
    );
  }
  if (untransferableTokens.length > 0) {
    lines.push(
      "",
      "Tokens whose contracts block transfers (still in the AA wallet):",
    );
    untransferableTokens.forEach((token) =>
      lines.push(`- ${token.symbol}: ${token.address}`),
    );
  }
  if (feeStatus === "failed") {
    lines.push(
      "",
      "The ~$1 exit fee could not be transferred and stayed in the AA wallet.",
    );
  }
  lines.push(
    "",
    "What happened: positions were unstaked only where staking made them non-transferable, then sent as raw LP / receipt / NFT tokens plus loose ERC20s and native ETH. No swaps, no remove-liquidity, no reward claims were attempted — unclaimed rewards remain in the protocols, credited to the AA wallet address. Claiming them later has to be done from the AA wallet, not from my EOA.",
    "",
    "Next steps are mine, depending on what I want: convert back to fiat, keep investing safely, unwind/swap/claim, or simply leave the tokens as they are. I can paste this summary to my own AI and ask it to walk me through the steps one at a time from my EOA. Nothing here needs urgent action, and I should verify every address and contract myself before signing anything.",
    "",
    "Important: if I log in with Google/Telegram/X/passkey (in-app wallet) instead of my own external wallet, my admin key is held by Thirdweb. While Thirdweb is alive I should export that key or add my own EOA as a second admin, otherwise a Thirdweb shutdown could freeze anything left in the AA wallet.",
  );
  return lines.join("\n");
};

function ResultRow({
  row,
  explorerUrl,
  smartAccountAddress,
  onRetry,
  disabled,
}) {
  const tag = KIND_TAG[row.kind] || KIND_TAG.protocol;
  return (
    <div className="flex items-start justify-between gap-3 py-2 border-b border-gray-100 last:border-0">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className={STATUS_COLOR[row.status] || STATUS_COLOR.pending}>
            {row.status === "sending" ? (
              <Spin size="small" />
            ) : (
              STATUS_ICON[row.status] || "…"
            )}
          </span>
          <Tag color={tag.color}>{tag.text}</Tag>
          <Text className="break-all">{row.label}</Text>
          {LEVEL_TAG[row.level] && <Tag>{LEVEL_TAG[row.level]}</Tag>}
          {row.progress && <Text type="secondary">{row.progress}</Text>}
        </div>
        {row.note && (
          <Text type="secondary" className="text-xs block mt-1">
            {row.note}
          </Text>
        )}
        {row.error && (
          <Text type="danger" className="text-xs block mt-1 break-words">
            {row.error}
          </Text>
        )}
        {row.transactionHash && explorerUrl && (
          <a
            className="text-xs"
            href={`${explorerUrl}tx/${row.transactionHash}`}
            target="_blank"
            rel="noreferrer"
          >
            View transaction
          </a>
        )}
        {row.userOpHash && (
          <div className="flex items-center gap-2 flex-wrap mt-1 text-xs">
            <Text code copyable={{ text: row.userOpHash }} className="text-xs">
              {shortAddress(row.userOpHash)}
            </Text>
            {explorerUrl && smartAccountAddress && (
              <a
                href={`${explorerUrl}txsAA?f=${smartAccountAddress}`}
                target="_blank"
                rel="noreferrer"
              >
                View AA transactions
              </a>
            )}
          </div>
        )}
      </div>
      {(row.status === "failed" || row.status === "partial") && (
        <Button size="small" disabled={disabled} onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

export default function AaExit() {
  const account = useActiveAccount();
  const activeChain = useActiveWalletChain();
  const switchChain = useSwitchActiveWalletChain();
  const adminWallet = useAdminWallet();
  const { aaOn, initializedFromUrl } = useWalletMode();
  const [notificationAPI, notificationContextHolder] =
    notification.useNotification();

  const [recipient, setRecipient] = useState("");
  const [recipientTouched, setRecipientTouched] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [phase, setPhase] = useState("idle");
  const [rows, setRows] = useState([]);
  const [feePlan, setFeePlan] = useState(null);
  const [walletScanFailed, setWalletScanFailed] = useState(false);
  const [untransferableTokens, setUntransferableTokens] = useState([]);
  const [walletTokenCacheInfo, setWalletTokenCacheInfo] = useState(null);
  const [gasPayer, setGasPayer] = useState(null);
  const [retrying, setRetrying] = useState(null);
  // Who pays for gas. On means a plain admin -> AA.executeBatch transaction
  // out of the admin EOA's own ETH; off means a sponsored Thirdweb
  // UserOperation. Direct is the default: this page exists to get funds out
  // when the sponsored path cannot be trusted (paymaster policy has rejected
  // large exit batches before, and a Thirdweb outage must not strand the
  // exit), and the gas cost is shown before signing. Deliberately not
  // persisted: every visit and chain switch returns to the direct default.
  const [directMode, setDirectMode] = useState(true);
  // True when the combined batch failed preflight: Exit then submits each
  // item on its own automatically — no manual pick-and-try.
  const [autoIsolate, setAutoIsolate] = useState(false);
  const [feeStatus, setFeeStatus] = useState(null);
  // Per-chain exit progress for the three-chain checklist, persisted so the
  // user can leave and come back between chains.
  const [chainStatus, setChainStatus] = useState({});
  const [pendingUserOp, setPendingUserOp] = useState(null);
  const [pendingDirectTransaction, setPendingDirectTransaction] =
    useState(null);
  const [submissionStage, setSubmissionStage] = useState("");
  const [recoveredSubmission, setRecoveredSubmission] = useState(null);
  const [scanProgress, setScanProgress] = useState({
    percent: 0,
    message: "",
    discoveries: [],
  });

  // The live groups hold protocol instances and prepared transactions, neither
  // of which belongs in React state
  const groupsRef = useRef([]);
  // Preflighted AA batches. These contain the dynamically materialized rewards
  // transactions that correspond only to surviving protocol groups.
  const planRef = useRef(null);
  // The DeBank token list is recipient-independent. Keep the successful scan so
  // editing the destination can rebuild calldata without paying for another
  // wallet-token lookup, even after the normal 10-minute cache expires.
  const walletTokenSnapshotRef = useRef(null);
  // Prepared transactions embed the recipient in calldata. Never execute a plan
  // after the input changes until it has been rebound to the new destination.
  const planRecipientRef = useRef(null);
  // The $1 fee group lives outside the exit groups: submitted separately,
  // best-effort, after principal has moved.
  const feeGroupRef = useRef(null);
  const feeAttemptedRef = useRef(false);
  const planDirectModeRef = useRef(null);
  // Mirrors each row's status outside React so a run can decide its final phase
  // without reading state it just queued an update for
  const statusRef = useRef({});

  const chainMetadata = useMemo(() => {
    if (!activeChain) return null;
    // Prefer our own chain definition: it carries the env RPC override, so
    // exit reads/simulations/receipt polling do not depend on Thirdweb's RPC
    // endpoint. The wallet's chain object has no rpc override and would send
    // that traffic to rpc.thirdweb.com.
    const ownChain = CHAIN_ID_TO_CHAIN[activeChain.id];
    if (ownChain) return ownChain;
    return activeChain.name
      ? activeChain
      : { ...activeChain, name: CHAIN_ID_TO_CHAIN_STRING[activeChain.id] };
  }, [activeChain]);
  const chainName = normalizeChainName(chainMetadata?.name);
  const onSupportedChain = AA_EXIT_CHAINS.includes(chainName);
  const explorerUrl = LOCK_EXPLORER_URLS[activeChain?.id];

  const sendExitBatchTransaction = useCallback(
    async (transactions, callbacks = {}) => {
      try {
        const adminAccount = adminWallet?.getAccount();
        let result;
        if (directMode) {
          if (adminWallet?.getChain()?.id !== chainMetadata?.id) {
            await adminWallet?.switchChain(chainMetadata);
          }
          if (adminWallet?.getChain()?.id !== chainMetadata?.id) {
            // A plain Error here would be classified as "status unknown" for
            // something that never reached the network
            throw aaExitBeforeSubmissionError(
              `AA Exit admin wallet is on chain ${
                adminWallet?.getChain()?.id ?? "unknown"
              }, expected ${chainMetadata?.id ?? "unknown"}`,
            );
          }
          try {
            result = await sendAaExitBatchDirect({
              transactions,
              adminAccount,
              chainMetadata,
              expectedSmartAccountAddress: account?.address,
              onStage: callbacks.onStage,
            });
          } catch (directError) {
            // Admin holds no ETH on this chain (typical for in-app-wallet
            // users) or the smart account is not deployed yet: the direct
            // attempt provably submitted nothing, so retry the same calls
            // sponsored — the paymaster covers gas. If that also fails, its
            // error is the one reported and the item is skipped while the
            // rest of the exit continues.
            if (!shouldFallbackToSponsoredAaExit(directError)) {
              throw directError;
            }
            result = await sendAaExitBatch({
              transactions,
              adminAccount,
              chainMetadata,
              expectedSmartAccountAddress: account?.address,
              onStage: callbacks.onStage,
            });
          }
        } else {
          result = await sendAaExitBatch({
            transactions,
            adminAccount,
            chainMetadata,
            expectedSmartAccountAddress: account?.address,
            onStage: callbacks.onStage,
          });
        }
        callbacks.onSuccess?.(result);
      } catch (error) {
        callbacks.onError?.(error);
      }
    },
    [adminWallet, chainMetadata, account?.address, directMode],
  );

  const resetResults = useCallback(() => {
    groupsRef.current = [];
    planRef.current = null;
    walletTokenSnapshotRef.current = null;
    planRecipientRef.current = null;
    planDirectModeRef.current = null;
    statusRef.current = {};
    setRows([]);
    feeGroupRef.current = null;
    feeAttemptedRef.current = false;
    setFeeStatus(null);
    setFeePlan(null);
    setWalletScanFailed(false);
    setUntransferableTokens([]);
    setWalletTokenCacheInfo(null);
    setGasPayer(null);
    setAutoIsolate(false);
    setSubmissionStage("");
    setRecoveredSubmission(null);
    setPendingDirectTransaction(null);
    setScanProgress({ percent: 0, message: "", discoveries: [] });
    setPhase("idle");
  }, []);

  useEffect(() => {
    setDirectMode(true);
  }, [chainMetadata?.id]);

  const restorePendingUserOp = useCallback(
    ({ fromStorageEvent = false } = {}) => {
      if (!account?.address || !chainMetadata?.id) {
        setPendingUserOp(null);
        return null;
      }
      const restored = readPendingAaExitUserOp({
        chainId: chainMetadata.id,
        smartAccountAddress: account.address,
      });
      setPendingUserOp(restored);
      if (restored) {
        setRecoveredSubmission(null);
        setSubmissionStage(restored.submissionStage || "submitted");
        setPhase("submitted");
      } else if (fromStorageEvent) {
        setRecoveredSubmission({ status: "cleared" });
        setPhase("idle");
      }
      return restored;
    },
    [account?.address, chainMetadata?.id],
  );

  const restorePendingDirectTransaction = useCallback(
    ({ fromStorageEvent = false } = {}) => {
      if (!account?.address || !chainMetadata?.id) {
        setPendingDirectTransaction(null);
        return null;
      }
      const restored = readPendingAaExitDirectTransaction({
        chainId: chainMetadata.id,
        smartAccountAddress: account.address,
      });
      setPendingDirectTransaction(restored);
      if (restored) {
        setRecoveredSubmission(null);
        setSubmissionStage("submitted");
        setPhase("submitted");
      } else if (fromStorageEvent) {
        setRecoveredSubmission({ status: "cleared" });
        setPhase("idle");
      }
      return restored;
    },
    [account?.address, chainMetadata?.id],
  );

  // A scan is only valid for the wallet and chain it was taken on
  useEffect(() => {
    resetResults();
  }, [account?.address, activeChain?.id, resetResults]);

  // A submitted hash survives reloads and is also observed across tabs so a
  // second AA Exit screen cannot silently create a duplicate UserOperation.
  useEffect(() => {
    restorePendingUserOp();
    restorePendingDirectTransaction();
  }, [restorePendingDirectTransaction, restorePendingUserOp]);

  // A restored record blocks every button on the page, including the Scan that
  // would otherwise run this check, so a UserOp the chain has already declared
  // dead has to release the page by itself.
  useEffect(() => {
    if (!pendingUserOp || pendingUserOp.chainId !== chainMetadata?.id) {
      return undefined;
    }
    let cancelled = false;
    isPendingAaExitUserOpDead({ pending: pendingUserOp, chainMetadata })
      .then((liveness) => {
        if (cancelled) return;
        const action = aaExitPendingUserOpAction(liveness);
        if (!action.clear) return;
        clearPendingAaExitUserOp({
          chainId: pendingUserOp.chainId,
          smartAccountAddress: pendingUserOp.smartAccountAddress,
          userOpHash: pendingUserOp.userOpHash,
        });
        setPendingUserOp(null);
        setSubmissionStage("");
        setRecoveredSubmission({ status: action.recovered });
        setPhase("idle");
      })
      .catch((error) =>
        logger.warn("AA Exit: could not classify the pending UserOp", error),
      );
    return () => {
      cancelled = true;
    };
  }, [chainMetadata, pendingUserOp]);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      !account?.address ||
      !chainMetadata?.id
    ) {
      return undefined;
    }
    const storageKey = aaExitPendingUserOpStorageKey(
      chainMetadata.id,
      account.address,
    );
    const directStorageKey = aaExitPendingDirectTransactionStorageKey(
      chainMetadata.id,
      account.address,
    );
    const handleStorage = (event) => {
      if (event.key === storageKey) {
        restorePendingUserOp({ fromStorageEvent: true });
      }
      if (event.key === directStorageKey) {
        restorePendingDirectTransaction({ fromStorageEvent: true });
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [
    account?.address,
    chainMetadata?.id,
    restorePendingDirectTransaction,
    restorePendingUserOp,
  ]);

  // Another smart wallet means another owner: drop the previous destination, then
  // restore the one this wallet used on an earlier chain or visit.
  useEffect(() => {
    if (!account?.address) return;
    const stored = readStoredJson(recipientStorageKey(account.address));
    const restored = !!stored && ethers.utils.isAddress(stored);
    setRecipientTouched(restored);
    setRecipient(restored ? stored : "");
  }, [account?.address]);

  // useAdminWallet falls back to the active wallet when there is no admin, which
  // would prefill the smart wallet's own address — the one address this must not
  // send to
  useEffect(() => {
    if (recipientTouched || !account?.address) return;
    const stored = readStoredJson(recipientStorageKey(account.address));
    if (stored && ethers.utils.isAddress(stored)) return;
    const adminAddress = adminWallet?.getAccount()?.address;
    if (
      adminAddress &&
      adminAddress.toLowerCase() !== account.address.toLowerCase()
    ) {
      setRecipient(adminAddress);
    }
  }, [adminWallet, account?.address, recipientTouched]);

  // Remembered only when the user confirms holding its keys, so a mistyped
  // address is never restored on the next chain
  const handleConfirm = (checked) => {
    setConfirmed(checked);
    if (!checked || !account?.address || !ethers.utils.isAddress(recipient)) {
      return;
    }
    try {
      window.localStorage.setItem(
        recipientStorageKey(account.address),
        JSON.stringify(recipient),
      );
    } catch {
      // storage unavailable: the address simply will not persist
    }
  };

  useEffect(() => {
    if (!account?.address) return;
    setChainStatus(
      readStoredJson(chainStatusStorageKey(account.address)) || {},
    );
  }, [account?.address]);

  const recordChainStatus = useCallback(
    (status, summary) => {
      if (!account?.address || !chainName) return;
      setChainStatus((current) => {
        const next = {
          ...current,
          [chainName]: { status, summary, at: Date.now() },
        };
        try {
          window.localStorage.setItem(
            chainStatusStorageKey(account.address),
            JSON.stringify(next),
          );
        } catch {
          // checklist persistence is best-effort
        }
        return next;
      });
    },
    [account?.address, chainName],
  );

  useEffect(() => {
    setConfirmed(false);
  }, [recipient, account?.address]);

  const recipientError =
    recipient.length > 0 &&
    (!ethers.utils.isAddress(recipient) ||
      recipient.toLowerCase() === account?.address?.toLowerCase());
  const recipientPlanStale =
    !!planRecipientRef.current &&
    !!recipient &&
    ethers.utils.isAddress(recipient) &&
    planRecipientRef.current.toLowerCase() !== recipient.toLowerCase();
  const modePlanStale =
    planDirectModeRef.current !== null &&
    planDirectModeRef.current !== directMode;
  const exitPlanStale = recipientPlanStale || modePlanStale;

  const busy =
    phase === "scanning" ||
    phase === "running" ||
    phase === "submitted" ||
    !!pendingUserOp ||
    !!pendingDirectTransaction;
  const canScan =
    !!account &&
    aaOn &&
    onSupportedChain &&
    !!recipient &&
    !recipientError &&
    confirmed &&
    !busy;

  const updateGroup = useCallback((uniqueId, patch) => {
    if (patch.status) statusRef.current[uniqueId] = patch.status;
    setRows((current) =>
      current.map((row) =>
        row.uniqueId === uniqueId ? { ...row, ...patch } : row,
      ),
    );
  }, []);

  const finishRun = useCallback(
    (status) => {
      if (
        status === "cancelled" ||
        status === "unknown" ||
        status === "submitted"
      ) {
        setPhase(status);
        return;
      }
      const done = isAaExitComplete(groupsRef.current, statusRef.current);
      const summary = groupsRef.current
        .filter((group) => group.txns.length > 0 || group.buildError)
        .map(
          (group) =>
            `${group.label}: ${
              group.buildError
                ? "failed"
                : statusRef.current[group.uniqueId] || "pending"
            }`,
        )
        .join("; ");
      recordChainStatus(done ? "done" : "partial", summary);
      setPhase(done ? "done" : "partial");
    },
    [recordChainStatus],
  );

  const handleBatchStage = useCallback(
    (event) => {
      setSubmissionStage(event.stage || "");
      logger.log(
        "AA Exit submission stage",
        `stage=${event.stage || "unknown"}`,
        `chain=${chainMetadata?.id || "unknown"}`,
        `smartAccount=${account?.address || "unknown"}`,
        `userOpHash=${event.userOpHash || "none"}`,
        `transactionHash=${event.transactionHash || "none"}`,
      );

      // Balances are about to change, so the next scan must not trust the
      // cached ones
      if (event.stage === "submitting" || event.stage === "submitted") {
        clearAaExitPreflightCache();
      }

      if (
        (event.stage === "submitting" || event.stage === "submitted") &&
        event.userOpHash
      ) {
        try {
          const existing = readPendingAaExitUserOp({
            chainId: chainMetadata.id,
            smartAccountAddress: account.address,
          });
          const pending = createPendingAaExitUserOp({
            chainId: chainMetadata.id,
            smartAccountAddress: account.address,
            recipient,
            userOpHash: event.userOpHash,
            groupIds: event.groupIds || [],
            batchIndex: event.batchIndex || 0,
            batchCount: event.batchCount || 1,
            transactionIndex: event.transactionIndex,
            transactionCount: event.transactionCount,
            submissionStage: event.stage,
            nonce: event.nonce,
            paymasterValidUntil: event.paymasterValidUntil,
            createdAt:
              existing?.userOpHash === event.userOpHash.toLowerCase()
                ? existing.createdAt
                : Date.now(),
          });
          const persisted = writePendingAaExitUserOp(pending);
          if (!persisted) {
            logger.error(
              "AA Exit could not persist pending UserOp",
              `chain=${chainMetadata.id}`,
              `smartAccount=${account.address}`,
              `userOpHash=${event.userOpHash}`,
            );
          }
          setPendingUserOp(pending);
        } catch (error) {
          logger.error("AA Exit could not track submitted UserOp", error);
        }
      }

      if (
        event.stage === "submitted" &&
        event.transactionHash &&
        !event.userOpHash
      ) {
        try {
          const existing = readPendingAaExitDirectTransaction({
            chainId: chainMetadata.id,
            smartAccountAddress: account.address,
          });
          const pending = createPendingAaExitDirectTransaction({
            chainId: chainMetadata.id,
            smartAccountAddress: account.address,
            recipient,
            transactionHash: event.transactionHash,
            groupIds: event.groupIds || [],
            batchIndex: event.batchIndex || 0,
            batchCount: event.batchCount || 1,
            transactionIndex: event.transactionIndex,
            transactionCount: event.transactionCount,
            createdAt:
              existing?.transactionHash === event.transactionHash.toLowerCase()
                ? existing.createdAt
                : Date.now(),
          });
          const persisted = writePendingAaExitDirectTransaction(pending);
          if (!persisted) {
            logger.error(
              "AA Exit could not persist pending direct transaction",
              `chain=${chainMetadata.id}`,
              `smartAccount=${account.address}`,
              `transactionHash=${event.transactionHash}`,
            );
          }
          setPendingDirectTransaction(pending);
        } catch (error) {
          logger.error(
            "AA Exit could not track submitted direct transaction",
            error,
          );
        }
      }

      if (event.stage === "rejected" && event.userOpHash) {
        clearPendingAaExitUserOp({
          chainId: chainMetadata.id,
          smartAccountAddress: account.address,
          userOpHash: event.userOpHash,
        });
        setPendingUserOp((current) =>
          current?.userOpHash === event.userOpHash.toLowerCase()
            ? null
            : current,
        );
      }

      if (event.stage === "confirmed" && event.userOpHash) {
        clearPendingAaExitUserOp({
          chainId: chainMetadata.id,
          smartAccountAddress: account.address,
          userOpHash: event.userOpHash,
        });
        setPendingUserOp((current) =>
          current?.userOpHash === event.userOpHash.toLowerCase()
            ? null
            : current,
        );
      }

      if (
        (event.stage === "confirmed" || event.stage === "reverted") &&
        event.transactionHash &&
        !event.userOpHash
      ) {
        clearPendingAaExitDirectTransaction({
          chainId: chainMetadata.id,
          smartAccountAddress: account.address,
          transactionHash: event.transactionHash,
        });
        setPendingDirectTransaction((current) =>
          current?.transactionHash === event.transactionHash.toLowerCase()
            ? null
            : current,
        );
      }
    },
    [account?.address, chainMetadata?.id, recipient],
  );

  const ensureNoPendingUserOp = useCallback(async () => {
    if (!account?.address || !chainMetadata?.id) return false;
    const directPending =
      pendingDirectTransaction ||
      readPendingAaExitDirectTransaction({
        chainId: chainMetadata.id,
        smartAccountAddress: account.address,
      });
    if (directPending) {
      setPendingDirectTransaction(directPending);
      setPhase("submitted");
      return false;
    }
    const existing =
      pendingUserOp ||
      readPendingAaExitUserOp({
        chainId: chainMetadata.id,
        smartAccountAddress: account.address,
      });
    if (!existing) return true;

    const action = aaExitPendingUserOpAction(
      await isPendingAaExitUserOpDead({
        pending: existing,
        chainMetadata,
      }),
    );
    if (action.clear) {
      clearPendingAaExitUserOp({
        chainId: existing.chainId,
        smartAccountAddress: existing.smartAccountAddress,
        userOpHash: existing.userOpHash,
      });
      setPendingUserOp(null);
    }
    if (action.recovered) {
      setRecoveredSubmission({ status: action.recovered });
    }
    if (action.proceed) return true;
    setPendingUserOp(existing);
    setPhase("submitted");
    return false;
  }, [
    account?.address,
    chainMetadata,
    pendingDirectTransaction,
    pendingUserOp,
  ]);

  const handleDiscardPendingUserOp = useCallback(() => {
    if (!pendingUserOp) return;
    clearPendingAaExitUserOp({
      chainId: pendingUserOp.chainId,
      smartAccountAddress: pendingUserOp.smartAccountAddress,
      userOpHash: pendingUserOp.userOpHash,
    });
    setPendingUserOp(null);
    setRecoveredSubmission({ status: "cleared" });
    setSubmissionStage("");
    setPhase("idle");
  }, [pendingUserOp]);

  const withSubmissionLock = useCallback(
    async (submitPlan) => {
      const runIfClear = async () => {
        if (!(await ensureNoPendingUserOp())) {
          return { status: "blocked-pending" };
        }
        return submitPlan();
      };

      if (typeof navigator === "undefined" || !navigator.locks?.request) {
        return runIfClear();
      }
      const lockName = `aa-exit-submit:${
        chainMetadata.id
      }:${account.address.toLowerCase()}`;
      return navigator.locks.request(lockName, { ifAvailable: true }, (lock) =>
        lock ? runIfClear() : { status: "locked" },
      );
    },
    [account?.address, chainMetadata?.id, ensureNoPendingUserOp],
  );

  useEffect(() => {
    if (
      !pendingUserOp ||
      phase === "running" ||
      phase === "scanning" ||
      pendingUserOp.chainId !== chainMetadata?.id
    ) {
      return undefined;
    }

    let cancelled = false;
    let retryTimer;
    const pollReceipt = async () => {
      try {
        const receipt = await waitForPendingAaExitUserOp({
          chainMetadata,
          userOpHash: pendingUserOp.userOpHash,
        });
        if (cancelled) return;
        clearPendingAaExitUserOp({
          chainId: pendingUserOp.chainId,
          smartAccountAddress: pendingUserOp.smartAccountAddress,
          userOpHash: pendingUserOp.userOpHash,
        });
        const hasRemainingTransactions =
          Number.isInteger(pendingUserOp.transactionIndex) &&
          pendingUserOp.transactionIndex < pendingUserOp.transactionCount - 1;
        const recoveredRowStatus = hasRemainingTransactions
          ? "partial"
          : "success";
        pendingUserOp.groupIds.forEach((uniqueId) =>
          updateGroup(uniqueId, {
            status: recoveredRowStatus,
            error: hasRemainingTransactions
              ? "The submitted step confirmed. Scan again to rebuild the remaining steps from fresh balances."
              : undefined,
            userOpHash: pendingUserOp.userOpHash,
            transactionHash: receipt.transactionHash,
          }),
        );
        setPendingUserOp(null);
        setRecoveredSubmission({
          status: "confirmed",
          userOpHash: pendingUserOp.userOpHash,
          transactionHash: receipt.transactionHash,
        });
        if (pendingUserOp.groupIds.includes("exit-fee")) {
          setFeeStatus(recoveredRowStatus === "success" ? "success" : "failed");
        }
        // Without rows (a reload) there is nothing to judge completeness from
        if (groupsRef.current.length > 0) finishRun("recovered");
        else setPhase("idle");
      } catch (error) {
        if (cancelled) return;
        if (isAaExitUserOpReceiptFailure(error)) {
          const transactionHash = transactionHashFromAaExitUserOpError(error);
          clearPendingAaExitUserOp({
            chainId: pendingUserOp.chainId,
            smartAccountAddress: pendingUserOp.smartAccountAddress,
            userOpHash: pendingUserOp.userOpHash,
          });
          pendingUserOp.groupIds.forEach((uniqueId) =>
            updateGroup(uniqueId, {
              status: "failed",
              error: error.message,
              userOpHash: pendingUserOp.userOpHash,
              transactionHash,
            }),
          );
          setPendingUserOp(null);
          setRecoveredSubmission({
            status: "failed",
            error: error.message,
            userOpHash: pendingUserOp.userOpHash,
            transactionHash,
          });
          if (pendingUserOp.groupIds.includes("exit-fee")) {
            setFeeStatus("failed");
          }
          if (groupsRef.current.length > 0) finishRun("recovered");
          else setPhase("idle");
          return;
        }
        logger.warn(
          "AA Exit: pending UserOp is not confirmed yet",
          `chain=${pendingUserOp.chainId}`,
          `userOpHash=${pendingUserOp.userOpHash}`,
          error,
        );
        retryTimer = window.setTimeout(pollReceipt, 5_000);
      }
    };

    pollReceipt();
    return () => {
      cancelled = true;
      if (retryTimer) window.clearTimeout(retryTimer);
    };
  }, [chainMetadata, finishRun, pendingUserOp, phase, updateGroup]);

  useEffect(() => {
    if (
      !pendingDirectTransaction ||
      phase === "running" ||
      phase === "scanning" ||
      pendingDirectTransaction.chainId !== chainMetadata?.id
    ) {
      return undefined;
    }

    let cancelled = false;
    let retryTimer;
    const pollReceipt = async () => {
      try {
        const receipt = await waitForPendingAaExitDirectTransaction({
          chainMetadata,
          transactionHash: pendingDirectTransaction.transactionHash,
        });
        if (cancelled) return;
        clearPendingAaExitDirectTransaction({
          chainId: pendingDirectTransaction.chainId,
          smartAccountAddress: pendingDirectTransaction.smartAccountAddress,
          transactionHash: pendingDirectTransaction.transactionHash,
        });
        const hasRemainingTransactions =
          Number.isInteger(pendingDirectTransaction.transactionIndex) &&
          pendingDirectTransaction.transactionIndex <
            pendingDirectTransaction.transactionCount - 1;
        const receiptReverted = receipt?.status === "reverted";
        const recoveredRowStatus = receiptReverted
          ? "failed"
          : hasRemainingTransactions
          ? "partial"
          : "success";
        pendingDirectTransaction.groupIds.forEach((uniqueId) =>
          updateGroup(uniqueId, {
            status: recoveredRowStatus,
            error: receiptReverted
              ? "The direct executeBatch transaction reverted atomically; no assets moved."
              : hasRemainingTransactions
              ? "The submitted step confirmed. Scan again to rebuild the remaining steps from fresh balances."
              : undefined,
            transactionHash: pendingDirectTransaction.transactionHash,
          }),
        );
        setPendingDirectTransaction(null);
        setRecoveredSubmission({
          status: receiptReverted ? "direct-failed" : "direct-confirmed",
          transactionHash: pendingDirectTransaction.transactionHash,
        });
        if (pendingDirectTransaction.groupIds.includes("exit-fee")) {
          setFeeStatus(recoveredRowStatus === "success" ? "success" : "failed");
        }
        // Without rows (a reload) there is nothing to judge completeness from
        if (groupsRef.current.length > 0) finishRun("recovered");
        else setPhase("idle");
      } catch (error) {
        if (cancelled) return;
        logger.warn(
          "AA Exit: pending direct transaction is not confirmed yet",
          `chain=${pendingDirectTransaction.chainId}`,
          `transactionHash=${pendingDirectTransaction.transactionHash}`,
          error,
        );
        retryTimer = window.setTimeout(pollReceipt, 5_000);
      }
    };

    pollReceipt();
    return () => {
      cancelled = true;
      if (retryTimer) window.clearTimeout(retryTimer);
    };
  }, [chainMetadata, finishRun, pendingDirectTransaction, phase, updateGroup]);

  const updateScanProgress = useCallback((event) => {
    setScanProgress((current) => {
      let percent = current.percent;
      let message = current.message;

      if (event.stage === "protocols") {
        const total = event.total || 0;
        percent = total
          ? 5 + Math.round(((event.completed || 0) / total) * 45)
          : 50;
        message = total
          ? `Scanning protocol positions… ${event.completed || 0}/${total}`
          : "No protocol integrations to scan on this network.";
      } else if (event.stage === "wallet-fetch") {
        percent = 55;
        message = "Loading loose wallet tokens…";
      } else if (event.stage === "tokens") {
        const total = event.total || 0;
        percent = total
          ? 60 + Math.round(((event.completed || 0) / total) * 15)
          : 75;
        message = total
          ? `Checking ${event.tokenSymbol || "wallet token"}… ${
              event.completed || 0
            }/${total}`
          : "No loose wallet tokens need transfer checks.";
      } else if (event.stage === "native") {
        percent = 80;
        message = "Checking native ETH balance…";
      }

      let discoveries = current.discoveries;
      if (
        event.found?.id &&
        !discoveries.some((item) => item.id === event.found.id)
      ) {
        discoveries = [...discoveries, event.found];
      }

      return {
        percent: Math.max(current.percent, percent),
        message,
        discoveries,
      };
    });
  }, []);

  // Level 1 sheds the claim leg; level 2 reuses whatever the group holds and
  // splits it. Rebuilding at any level re-reads balances, so a position an
  // earlier attempt already moved comes back empty instead of reverting.
  const rebuildGroup = useCallback(
    async (group, level, allGroups) => {
      if (group.kind === "protocol") {
        const [rebuilt] = await buildProtocolGroups({
          protocols: [group.protocol],
          owner: account.address,
          recipient,
          level,
        });
        return rebuilt || null;
      }
      if (group.kind === "rewards") {
        return buildClaimedRewardsGroup({
          protocolGroups: (allGroups || []).filter(
            (candidate) => candidate.kind === "protocol",
          ),
          chainMetadata,
          recipient,
        });
      }
      return group;
    },
    [account?.address, recipient, chainMetadata],
  );

  // The plan's dry run must fail loudly rather than silently skip when the
  // admin account cannot be resolved.
  const buildProbeFns = useCallback(() => {
    const adminAccount = adminWallet?.getAccount();
    if (!adminAccount?.address) {
      throw new Error(
        "AA Exit could not resolve the smart wallet admin account",
      );
    }
    const probe = (candidateGroups) =>
      (directMode ? probeAaBatchDirect : probeAaBatch)({
        groups: candidateGroups,
        adminAccount,
        chainMetadata,
        smartAccountAddress: account.address,
      });
    return { adminAccount, probe };
  }, [account?.address, adminWallet, chainMetadata, directMode, recipient]);

  const prepareExitPlan = useCallback(
    async ({ walletTokensOverride, forceRefreshWalletTokens = false } = {}) => {
      const { adminAccount, probe } = buildProbeFns();
      // Only direct mode spends the admin's own ETH; under sponsorship the
      // paymaster pays and showing this balance would point at the wrong wallet
      const gasPayer = directMode
        ? await readAaExitAdminGasBalance({
            adminAddress: adminAccount.address,
            chainMetadata,
          })
        : null;

      const result = await scanAaExit({
        owner: account.address,
        recipient,
        chainName,
        chainMetadata,
        onScanProgress: updateScanProgress,
        walletTokensOverride,
        forceRefreshWalletTokens,
      });
      setScanProgress((current) => ({
        ...current,
        percent: Math.max(current.percent, 82),
        message: "Dry-running the exit plan before you sign…",
      }));
      const plan = await planAaExitBatches({
        groups: result.groups,
        chainMetadata,
        recipient,
        probe,
        onProbe: ({ candidateCount }) =>
          setScanProgress((current) => ({
            ...current,
            percent: Math.max(current.percent, 90),
            message: `Dry-running the exit batch (${candidateCount} item${
              candidateCount === 1 ? "" : "s"
            })…`,
          })),
      });
      setScanProgress((current) => ({
        ...current,
        percent: 100,
        message: "Scan complete. Exit plan is ready.",
      }));
      return { result, plan, recipient, directMode, gasPayer };
    },
    [
      account?.address,
      buildProbeFns,
      recipient,
      chainName,
      chainMetadata,
      directMode,
      updateScanProgress,
    ],
  );

  const applyPreparedPlan = useCallback(
    ({
      result,
      plan,
      recipient: plannedRecipient,
      directMode: plannedDirectMode,
      gasPayer,
    }) => {
      setGasPayer(gasPayer || null);
      groupsRef.current = result.groups;
      planRef.current = plan;
      walletTokenSnapshotRef.current = result.walletTokenSnapshot;
      planRecipientRef.current = plannedRecipient;
      planDirectModeRef.current = plannedDirectMode;
      statusRef.current = {};
      setRows(result.groups.map(toRow));
      setFeePlan(result.feePlan);
      setWalletScanFailed(!!result.walletScanError);
      setUntransferableTokens(result.untransferableTokens || []);
      // Absent when the scan reused a snapshot instead of consulting the cache,
      // which must not read as "the cache was not used"
      if (result.walletTokenCacheInfo) {
        setWalletTokenCacheInfo(result.walletTokenCacheInfo);
      }
      feeGroupRef.current = result.feeGroup || null;
      feeAttemptedRef.current = false;
      setFeeStatus(result.feeGroup ? "pending" : null);
      // Combined batch failed preflight: Exit will isolate per item
      // automatically. Nothing for the user to pick.
      setAutoIsolate(!!plan.autoIsolate);
    },
    [],
  );

  const handleScan = useCallback(
    async ({ forceRefresh = false } = {}) => {
      if (!(await ensureNoPendingUserOp())) return;
      setPhase("scanning");
      setRecoveredSubmission(null);
      setScanProgress({
        percent: 2,
        message: `Starting ${CHAIN_LABEL[chainName] || "network"} scan…`,
        discoveries: [],
      });
      try {
        const prepared = await prepareExitPlan({
          forceRefreshWalletTokens: forceRefresh,
        });
        applyPreparedPlan(prepared);
        // A group that failed to build is not "nothing": it could not be read
        if (prepared.result.groups.length === 0) {
          recordChainStatus("empty", "Nothing transferable found.");
        }
        setPhase("ready");
      } catch (error) {
        openNotificationWithIcon(
          notificationAPI,
          "Scan failed",
          "error",
          error?.message || String(error),
        );
        setPhase("idle");
      }
    },
    [
      ensureNoPendingUserOp,
      prepareExitPlan,
      applyPreparedPlan,
      notificationAPI,
      chainName,
      recordChainStatus,
    ],
  );

  // Prepared calldata embeds the recipient, so an edited destination or a flipped
  // submission mode has to rebuild before anything is signed. The wallet-token
  // snapshot is reused, so this costs no third-party lookup.
  const ensureFreshPlan = useCallback(async () => {
    const plannedRecipient = planRecipientRef.current?.toLowerCase();
    const currentRecipient = recipient.toLowerCase();
    const plannedDirectMode = planDirectModeRef.current;
    if (
      plannedRecipient === currentRecipient &&
      plannedDirectMode === directMode
    ) {
      return { ok: true, plan: planRef.current || { batches: [] } };
    }

    setPhase("scanning");
    setScanProgress((current) => ({
      ...current,
      percent: 55,
      message:
        plannedRecipient !== currentRecipient
          ? "Updating the exit plan for the new destination without re-fetching wallet tokens…"
          : "Updating the exit plan for the selected submission mode without re-fetching wallet tokens…",
    }));
    try {
      const prepared = await prepareExitPlan({
        walletTokensOverride: walletTokenSnapshotRef.current,
      });
      applyPreparedPlan(prepared);
      return { ok: true, plan: prepared.plan };
    } catch (error) {
      openNotificationWithIcon(
        notificationAPI,
        "Could not update destination",
        "error",
        error?.message || String(error),
      );
      setPhase("ready");
      return { ok: false };
    }
  }, [
    applyPreparedPlan,
    directMode,
    notificationAPI,
    prepareExitPlan,
    recipient,
  ]);

  // The $1 fee, submitted only after principal has moved and only once per
  // scan. Best-effort by design: any failure is reported in the fee line and
  // strands at most ~$1 in the AA — it never blocks or reverts the exit.
  const attemptFee = useCallback(async () => {
    const feeGroup = feeGroupRef.current;
    if (!feeGroup || feeAttemptedRef.current) return;
    const movedSomething = Object.values(statusRef.current).some(
      (rowStatus) => rowStatus === "success" || rowStatus === "partial",
    );
    if (!movedSomething) {
      setFeeStatus("skipped");
      return;
    }
    feeAttemptedRef.current = true;
    try {
      const result = await runAaExitGroups({
        groups: [feeGroup],
        sendBatchTransaction: sendExitBatchTransaction,
        updateGroup: () => {},
        rebuildGroup,
        onBatchStage: handleBatchStage,
        combinedAllowed: false,
      });
      const feeResult = result.groups?.[0];
      setFeeStatus(
        feeResult?.status === "success"
          ? "success"
          : result.status === "submitted" || result.status === "unknown"
          ? "pending"
          : "failed",
      );
    } catch {
      setFeeStatus("failed");
    }
  }, [handleBatchStage, rebuildGroup, sendExitBatchTransaction]);

  // One signature per item. Each group runs its own simulate + estimate
  // before signing, degrades to per-transaction submission on failure, and a
  // broken item is named by its own error and skipped instead of stopping
  // the rest. This is the automatic fallback, not a mode the user picks.
  const runIsolated = useCallback(async () => {
    const units = groupsRef.current.filter(
      (group) => !group.buildError && (group.txns || []).length > 0,
    );
    if (units.length === 0) {
      setPhase("ready");
      return { status: "empty" };
    }
    const result = await withSubmissionLock(async () => {
      setPhase("running");
      return runAaExitGroups({
        groups: materializeExitCandidate({ units, chainMetadata, recipient }),
        sendBatchTransaction: sendExitBatchTransaction,
        updateGroup,
        rebuildGroup,
        onBatchStage: handleBatchStage,
        combinedAllowed: false,
        continueOnPreSubmitFailure: true,
      });
    });
    if (result.status === "locked") {
      openNotificationWithIcon(
        notificationAPI,
        "AA Exit is already open in another tab",
        "warning",
        "Finish or close the other submission before trying again.",
      );
      setPhase("ready");
      return result;
    }
    if (result.status === "blocked-pending") return result;
    // Rows that never built were not part of the run but are still left behind
    groupsRef.current = [
      ...(result.groups || units),
      ...groupsRef.current.filter((group) => group.buildError),
    ];
    if (
      result.status !== "cancelled" &&
      result.status !== "unknown" &&
      result.status !== "submitted"
    ) {
      await attemptFee();
    }
    finishRun(result.status);
    return result;
  }, [
    attemptFee,
    chainMetadata,
    finishRun,
    handleBatchStage,
    notificationAPI,
    rebuildGroup,
    recipient,
    sendExitBatchTransaction,
    updateGroup,
    withSubmissionLock,
  ]);

  const handleRun = useCallback(async () => {
    const fresh = await ensureFreshPlan();
    if (!fresh.ok) return;
    const activePlan = fresh.plan;

    // Combined preflight already failed at scan time: go straight to the
    // per-item isolation run.
    if (activePlan.autoIsolate || (activePlan.batches || []).length === 0) {
      await runIsolated();
      return;
    }

    const result = await withSubmissionLock(async () => {
      setPhase("running");
      return executeAaExitPlan({
        plan: activePlan,
        sendBatchTransaction: sendExitBatchTransaction,
        updateGroup,
        onBatchStage: handleBatchStage,
      });
    });

    if (result.status === "locked") {
      openNotificationWithIcon(
        notificationAPI,
        "AA Exit is already open in another tab",
        "warning",
        "Finish or close the other submission before trying again.",
      );
      setPhase("ready");
      return;
    }
    if (result.status === "blocked-pending") {
      return;
    }

    // The combined batch moved nothing (never submitted, or reverted
    // atomically): isolate per item automatically instead of stopping.
    if (result.status === "pre-submit-failed") {
      openNotificationWithIcon(
        notificationAPI,
        "Combined batch did not go through — sending item by item",
        "warning",
        [
          result.error?.message ||
            "The combined batch failed before submission. Nothing moved; each item will now be sent on its own and broken items skipped.",
          sponsorshipHint(result.error, directMode),
        ]
          .filter(Boolean)
          .join(" "),
      );
      await runIsolated();
      return;
    }
    if (result.status === "success") {
      await attemptFee();
    }
    finishRun(result.status);
  }, [
    attemptFee,
    sendExitBatchTransaction,
    updateGroup,
    handleBatchStage,
    withSubmissionLock,
    ensureFreshPlan,
    directMode,
    finishRun,
    notificationAPI,
    runIsolated,
  ]);

  const handleRetry = useCallback(
    async (uniqueId) => {
      const slot = groupsRef.current.find(
        (group) => group.uniqueId === uniqueId,
      );
      if (!slot) return;
      // There is nothing to resend for a row that was never read: read it again
      if (slot.buildError) {
        await handleScan({ forceRefresh: true });
        return;
      }
      setRetrying(uniqueId);
      try {
        // rebuilt from fresh balances, so a row whose transactions actually
        // landed comes back empty rather than reverting a second time
        const rebuilt = await rebuildGroup(slot, slot.level, groupsRef.current);
        const target = { ...slot, txns: rebuilt ? rebuilt.txns : [] };
        const result = await withSubmissionLock(async () => {
          setPhase("running");
          return runAaExitGroups({
            groups: [target],
            sendBatchTransaction: sendExitBatchTransaction,
            updateGroup,
            rebuildGroup,
            onBatchStage: handleBatchStage,
            // a single group is already one signature, so there is no combined
            // attempt to make
            combinedAllowed: false,
          });
        });
        if (result.status === "locked") {
          openNotificationWithIcon(
            notificationAPI,
            "AA Exit is already open in another tab",
            "warning",
            "Finish or close the other submission before trying again.",
          );
          setPhase("partial");
          return;
        }
        if (result.status === "blocked-pending") return;
        groupsRef.current = groupsRef.current.map((group) =>
          group.uniqueId === uniqueId ? result.groups[0] || group : group,
        );
        if (result.status === "pre-submit-failed") {
          openNotificationWithIcon(
            notificationAPI,
            "Transaction was not submitted",
            "error",
            result.error?.message || "UserOperation failed before submission.",
          );
        }
        if (
          result.status !== "cancelled" &&
          result.status !== "unknown" &&
          result.status !== "submitted" &&
          result.status !== "pre-submit-failed"
        ) {
          await attemptFee();
        }
        finishRun(result.status);
      } finally {
        setRetrying(null);
      }
    },
    [
      attemptFee,
      handleScan,
      rebuildGroup,
      withSubmissionLock,
      sendExitBatchTransaction,
      updateGroup,
      handleBatchStage,
      notificationAPI,
      finishRun,
    ],
  );

  // useAdminWallet falls back to the active wallet, so an "admin" equal to the
  // smart wallet is not one
  const adminAddress = adminWallet?.getAccount()?.address;
  const agentHandoffText = buildAgentHandoffText({
    smartAccountAddress: aaOn ? account?.address : undefined,
    adminAddress:
      aaOn && adminAddress?.toLowerCase() !== account?.address?.toLowerCase()
        ? adminAddress
        : undefined,
    recipient: account && aaOn && !recipientError ? recipient : undefined,
    chainStatus: account ? chainStatus : {},
    feeUsd: EXIT_FEE_USD,
    treasuryAddress: PROTOCOL_TREASURY_ADDRESS,
  });

  if (!account) {
    return (
      <BasePage chainId={activeChain} switchChain={switchChain}>
        {notificationContextHolder}
        {/* antd's default typography is dark, and the app shell is black, so
            this page paints its own light surface the way the other standalone
            rescue pages do */}
        <div className={PAGE_SURFACE}>
          <div className="max-w-2xl mx-auto px-4 py-8 flex flex-col gap-4">
            <Card className="text-center">
              <ExclamationTriangleIcon className="h-14 w-14 text-amber-500 mx-auto mb-4" />
              <Title level={4}>Connect your wallet</Title>
              <Paragraph type="secondary">
                Connect in AA mode to exit everything your zapPilot smart wallet
                holds.
              </Paragraph>
            </Card>
            <AgentHandoffCard text={agentHandoffText} />
          </div>
        </div>
      </BasePage>
    );
  }

  const movableRows = rows.filter((row) => row.txnCount > 0);
  const canSubmit =
    phase === "ready" &&
    movableRows.length > 0 &&
    !!recipient &&
    !recipientError &&
    confirmed;
  const handoffText = buildHandoffText({
    smartAccountAddress: account.address,
    recipient,
    chainStatus,
    currentChain: chainName,
    rows,
    untransferableTokens,
    feeStatus,
  });
  const showHandoff =
    Object.keys(chainStatus).length > 0 ||
    phase === "done" ||
    phase === "partial";
  const aaTransactionsUrl =
    explorerUrl && account?.address
      ? `${explorerUrl}txsAA?f=${account.address}`
      : "";

  return (
    <BasePage chainId={activeChain} switchChain={switchChain}>
      {notificationContextHolder}
      <div className={PAGE_SURFACE}>
        <div className="max-w-3xl mx-auto px-4 py-8 flex flex-col gap-4">
          <Card>
            <Title level={3}>
              AA Exit — everything back to your own wallet
            </Title>
            <Paragraph type="secondary" className="mb-2">
              Hands over everything your zapPilot smart wallet holds on one
              chain: each position unstaked and sent as its raw LP / receipt
              token, NFT positions moved whole, plus every loose ERC20 and the
              native ETH.{" "}
              <Text strong>No swaps, no slippage, no price lookups</Text> — so
              it still works when a token has depegged and breaks the normal
              withdraw.
            </Paragraph>
            <Paragraph type="secondary" className="mb-0">
              Nothing is unwound and no rewards are claimed: liquidity stays
              liquidity, and unclaimed rewards stay in the protocols, credited
              to your smart wallet — claim them first if they matter to you,
              because your own wallet cannot claim them later. You receive the
              LP and receipt tokens themselves and unwind them yourself on each
              protocol&apos;s own site. Only positions you actually hold
              something in are included, so a protocol you never entered costs
              nothing.
            </Paragraph>
          </Card>

          <AgentHandoffCard text={agentHandoffText} />

          {aaOn && (
            <Card title="Exit all three chains">
              <Paragraph type="secondary" className="mb-3">
                Your smart wallet can hold assets on Arbitrum, Base and
                Optimism. Exit each chain to the same destination wallet — the
                address is remembered, and progress below is saved on this
                device.
              </Paragraph>
              <div className="flex flex-col gap-2">
                {AA_EXIT_CHAINS.map((chain) => {
                  const entry = chainStatus[chain];
                  const isCurrent = chain === chainName;
                  return (
                    <div
                      key={chain}
                      className="flex items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-2">
                        <Text strong>{CHAIN_LABEL[chain]}</Text>
                        {entry ? (
                          <Tag
                            color={
                              entry.status === "done"
                                ? "green"
                                : entry.status === "empty"
                                ? "default"
                                : "orange"
                            }
                          >
                            {CHAIN_STATUS_LABEL[entry.status] || entry.status}
                          </Tag>
                        ) : (
                          <Tag>Not done yet</Tag>
                        )}
                        {isCurrent && <Tag color="blue">Current</Tag>}
                      </div>
                      <Button
                        size="small"
                        disabled={isCurrent || busy}
                        onClick={() =>
                          switchChain(
                            CHAIN_ID_TO_CHAIN[AA_EXIT_CHAIN_IDS[chain]],
                          )
                        }
                      >
                        {entry ? "Re-check" : "Go"}
                      </Button>
                    </div>
                  );
                })}
              </div>
            </Card>
          )}

          {initializedFromUrl && !aaOn && (
            <Alert
              type="error"
              showIcon
              message="AA mode required"
              description="This tool exits your zapPilot smart wallet. You are in EOA mode, where your wallet is already your own — switch with the AA/EOA toggle in the header, or reload with ?mode=aa."
            />
          )}

          {aaOn && !onSupportedChain && (
            <Alert
              type="warning"
              showIcon
              message="Unsupported network"
              description={
                <div className="flex items-center gap-2 flex-wrap">
                  <span>AA Exit runs on Arbitrum, Base and Optimism.</span>
                  {Object.entries(AA_EXIT_CHAIN_IDS).map(([key, id]) => (
                    <Button
                      key={key}
                      size="small"
                      type="primary"
                      onClick={() => switchChain(CHAIN_ID_TO_CHAIN[id])}
                    >
                      {CHAIN_LABEL[key]}
                    </Button>
                  ))}
                </div>
              }
            />
          )}

          {/* Shown whatever the toggle currently says: the record blocks a new
            submission either way, and hiding it would leave the exit blocked
            with no explanation on screen. */}
          {pendingUserOp && (
            <Alert
              type="warning"
              showIcon
              message={
                submissionStage === "submitting"
                  ? "UserOperation signed — checking bundler submission"
                  : "UserOperation submitted — waiting for confirmation"
              }
              description={
                <div className="text-sm">
                  <p className="mb-1">
                    This operation will not be signed or sent again until its
                    status is known. The page is checking
                    {` ${CHAIN_LABEL[chainName] || chainName}`} for its receipt,
                    including after a reload.
                  </p>
                  <div className="flex items-center gap-2 flex-wrap">
                    <Text code copyable={{ text: pendingUserOp.userOpHash }}>
                      {shortAddress(pendingUserOp.userOpHash)}
                    </Text>
                    {aaTransactionsUrl && (
                      <a
                        href={aaTransactionsUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        View AA transactions
                      </a>
                    )}
                    {submissionStage && (
                      <Text type="secondary">Stage: {submissionStage}</Text>
                    )}
                  </div>
                  {/* Records written before the paymaster validity window was
                    stored cannot be verified on chain, so the automatic expiry
                    check leaves them blocking forever. Clearing anything
                    unverifiable on its behalf would reopen the duplicate-exit
                    hole, so the decision belongs to whoever can read the
                    explorer. */}
                  <p className="mb-0 mt-2">
                    Checked the link above and this operation never executed?{" "}
                    <Button
                      size="small"
                      danger
                      onClick={handleDiscardPendingUserOp}
                    >
                      Clear this record
                    </Button>
                  </p>
                </div>
              }
            />
          )}

          {pendingDirectTransaction && (
            <Alert
              type="warning"
              showIcon
              message="Direct admin transaction submitted — waiting for confirmation"
              description={
                <div className="text-sm">
                  <p className="mb-1">
                    This executeBatch transaction will not be sent again until
                    its receipt is known. The page resumes checking after a
                    reload.
                  </p>
                  <div className="flex items-center gap-2 flex-wrap">
                    <Text
                      code
                      copyable={{
                        text: pendingDirectTransaction.transactionHash,
                      }}
                    >
                      {shortAddress(pendingDirectTransaction.transactionHash)}
                    </Text>
                    {explorerUrl && (
                      <a
                        href={`${explorerUrl}tx/${pendingDirectTransaction.transactionHash}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        View transaction
                      </a>
                    )}
                  </div>
                </div>
              }
            />
          )}

          {!pendingUserOp &&
            !pendingDirectTransaction &&
            recoveredSubmission?.status === "confirmed" && (
              <Alert
                type="success"
                showIcon
                message="Previous UserOperation confirmed"
                description={
                  <div className="text-sm">
                    Its receipt was recovered after the page stopped waiting.
                    Scan again to rebuild any remaining batches from fresh
                    balances.{" "}
                    {recoveredSubmission.transactionHash && explorerUrl && (
                      <a
                        href={`${explorerUrl}tx/${recoveredSubmission.transactionHash}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        View transaction
                      </a>
                    )}
                  </div>
                }
              />
            )}

          {!pendingUserOp &&
            !pendingDirectTransaction &&
            recoveredSubmission?.status === "failed" && (
              <Alert
                type="error"
                showIcon
                message="Submitted UserOperation reverted"
                description={recoveredSubmission.error}
              />
            )}

          {!pendingUserOp &&
            !pendingDirectTransaction &&
            recoveredSubmission?.status === "direct-confirmed" && (
              <Alert
                type="success"
                showIcon
                message="Previous direct transaction confirmed"
                description={
                  <span>
                    Its receipt was recovered. Scan fresh balances before
                    starting another exit.{" "}
                    {explorerUrl && recoveredSubmission.transactionHash && (
                      <a
                        href={`${explorerUrl}tx/${recoveredSubmission.transactionHash}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        View transaction
                      </a>
                    )}
                  </span>
                }
              />
            )}

          {!pendingUserOp &&
            !pendingDirectTransaction &&
            recoveredSubmission?.status === "direct-failed" && (
              <Alert
                type="error"
                showIcon
                message="Direct transaction reverted atomically"
                description="No assets moved. Scan again to rebuild the exit from fresh balances."
              />
            )}

          {!pendingUserOp &&
            !pendingDirectTransaction &&
            recoveredSubmission?.status === "expired" && (
              <Alert
                type="info"
                showIcon
                message="Previous sponsored operation expired unexecuted"
                description="Its paymaster validity window expired and its nonce was not consumed. Direct mode is now safe to use after a fresh scan."
              />
            )}

          {!pendingUserOp &&
            !pendingDirectTransaction &&
            recoveredSubmission?.status === "cleared" && (
              <Alert
                type="info"
                showIcon
                message="Pending status changed in another tab"
                description="Scan fresh balances before starting another exit."
              />
            )}

          {aaOn && (
            <Card title="Where should everything go?">
              <div className="mb-4 rounded-lg border border-gray-200 bg-gray-50 p-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <Text strong>Direct mode — admin wallet pays gas</Text>
                    <Text type="secondary" className="block text-xs mt-1">
                      {directMode
                        ? `Every call goes out as one admin → AA.executeBatch transaction, bypassing the Thirdweb bundler and its paymaster policy. ${AA_EXIT_GAS_PAYER_NOTE} If the admin wallet holds no ETH on this chain, the same calls are retried automatically as a sponsored UserOperation so the paymaster covers gas instead of the exit getting stuck.`
                        : "Off: the exit is submitted as a sponsored Thirdweb UserOperation, so the paymaster covers gas but the batch depends on Thirdweb's bundler and sponsorship policy. Direct mode is the default; turn it back on if sponsorship is rejected."}
                    </Text>
                  </div>
                  <Switch
                    aria-label="Direct mode — admin wallet pays gas"
                    checked={directMode}
                    disabled={busy}
                    onChange={(checked) => {
                      setDirectMode(checked);
                      setConfirmed(false);
                    }}
                  />
                </div>
              </div>
              <label className="block text-sm mb-1" htmlFor="aa-exit-recipient">
                Your own wallet address
              </label>
              <Input
                id="aa-exit-recipient"
                placeholder="0x..."
                status={recipientError ? "error" : ""}
                value={recipient}
                disabled={busy}
                onChange={(event) => {
                  setRecipientTouched(true);
                  setRecipient(event.target.value.trim());
                }}
              />
              {recipientError && (
                <Text type="danger" className="text-sm block mt-1">
                  Enter a valid address that is not this smart wallet itself.
                </Text>
              )}
              <Alert
                className="mt-3"
                type="warning"
                showIcon
                message="Never use an exchange deposit address"
                description={
                  <div className="text-sm">
                    <p className="mb-1">
                      Use a wallet whose keys <Text strong>you control</Text>{" "}
                      (MetaMask, Rabby, a hardware wallet). The address that
                      signs for this smart wallet is prefilled.
                    </p>
                    <p className="mb-0">
                      LP and receipt tokens sent to an exchange are{" "}
                      <Text strong>permanently lost</Text> — exchanges do not
                      recognise them and cannot return them.
                    </p>
                  </div>
                }
              />
              <Checkbox
                className="mt-3"
                checked={confirmed}
                disabled={busy}
                onChange={(event) => handleConfirm(event.target.checked)}
              >
                <span className="text-sm">
                  I confirm this is a wallet I hold the keys to, not an exchange
                  deposit address.
                </span>
              </Checkbox>
              {exitPlanStale && (
                <Alert
                  className="mt-3"
                  type="info"
                  showIcon
                  message={
                    recipientPlanStale
                      ? "Destination changed — no new wallet scan needed"
                      : "Submission mode changed — no new wallet scan needed"
                  }
                  description="Reconfirm the address, then use the Exit button below, or scan again if you have already exited. The exact batch is dry-run again before signing."
                />
              )}
              <div className="mt-3 flex items-center gap-2 flex-wrap">
                {(!exitPlanStale || phase !== "ready") && (
                  <>
                    <Button
                      type="primary"
                      disabled={!canScan}
                      loading={phase === "scanning"}
                      onClick={() => handleScan()}
                    >
                      Scan {CHAIN_LABEL[chainName] || "this network"}
                    </Button>
                    <Button
                      disabled={!canScan}
                      onClick={() => handleScan({ forceRefresh: true })}
                    >
                      Re-fetch wallet tokens
                    </Button>
                  </>
                )}
              </div>
              {walletTokenCacheInfo && (
                <Text type="secondary" className="block text-xs mt-2">
                  Wallet token list:{" "}
                  {walletTokenCacheInfo.fromCache
                    ? `cached, ${cacheAgeLabel(
                        walletTokenCacheInfo.fetchedAt,
                      )} old`
                    : "fetched fresh this scan"}
                  . Cached for {AA_EXIT_WALLET_TOKEN_CACHE_HOURS}h — use
                  &ldquo;Re-fetch wallet tokens&rdquo; to bypass it.
                </Text>
              )}

              {phase === "scanning" && (
                <div
                  className="mt-4 rounded-lg border border-gray-200 bg-gray-50 p-3"
                  aria-live="polite"
                >
                  <div className="flex items-center justify-between gap-3 mb-1">
                    <Text strong>Scan in progress</Text>
                    <Text type="secondary">{scanProgress.percent}%</Text>
                  </div>
                  <Progress
                    percent={scanProgress.percent}
                    showInfo={false}
                    status="active"
                  />
                  <Text type="secondary" className="block text-sm mt-1">
                    {scanProgress.message || "Scanning wallet…"}
                  </Text>

                  {scanProgress.discoveries.length > 0 && (
                    <div className="mt-3">
                      <Text className="text-xs block mb-1">Found so far</Text>
                      <div className="flex flex-wrap gap-1">
                        {scanProgress.discoveries.map((item) => (
                          <Tag
                            key={item.id}
                            color={item.kind === "native" ? "geekblue" : "blue"}
                          >
                            {item.label}
                          </Tag>
                        ))}
                      </div>
                    </div>
                  )}

                  <Text type="secondary" className="block text-xs mt-2">
                    Keep this page open. The scan can take a while because each
                    discovered position is checked before anything is sent.
                  </Text>
                </div>
              )}
            </Card>
          )}

          {untransferableTokens.length > 0 && (
            <Alert
              type="warning"
              showIcon
              message={`${untransferableTokens.length} token${
                untransferableTokens.length === 1 ? "" : "s"
              } cannot be transferred`}
              description={
                <div className="text-xs">
                  These tokens were excluded before batching because their
                  contracts fail a transfer simulation. They remain in the smart
                  wallet and do not block the rest of the exit.
                  <div className="mt-1 break-all">
                    {untransferableTokens.map((token) => (
                      <div key={token.address}>
                        {token.symbol}: {shortAddress(token.address)}
                      </div>
                    ))}
                  </div>
                </div>
              }
            />
          )}

          {phase === "ready" && rows.length === 0 && (
            <Alert
              type="success"
              showIcon
              message={`Nothing transferable to exit on ${
                CHAIN_LABEL[chainName] || chainName
              }`}
              description={
                untransferableTokens.length > 0
                  ? "No transferable positions, tokens or ETH remain. The token warning above lists assets whose contracts prevent them from being moved, and no fee will be charged."
                  : "This smart wallet holds no positions, tokens or ETH on this chain, so there is nothing to move and no fee to charge."
              }
            />
          )}

          {rows.length > 0 && (
            <Card
              title={`Exit plan — ${movableRows.length} ${
                movableRows.length === 1 ? "item" : "items"
              }`}
            >
              {walletScanFailed && (
                <Alert
                  className="mb-3"
                  type="warning"
                  showIcon
                  message="Wallet token list unavailable"
                  description="Your positions still exit, but loose tokens were left behind and the gas fee is waived. Retry that row once the API recovers."
                />
              )}

              <div className="mb-3 text-sm">
                {feePlan ? (
                  <Text type="secondary">
                    Gas fee ~${EXIT_FEE_USD} →{" "}
                    <Text strong>
                      {formatAmount(feePlan.feeRaw, feePlan.decimals)}{" "}
                      {feePlan.symbol}
                    </Text>{" "}
                    to the protocol treasury (
                    {shortAddress(PROTOCOL_TREASURY_ADDRESS)}). Rounded down, so
                    it is never more than ${EXIT_FEE_USD}. Charged separately
                    after your assets have moved — if the fee transfer fails,
                    your exit still stands.
                    {feeStatus === "success" && " Fee paid."}
                    {feeStatus === "failed" &&
                      " Fee transfer failed; ~$1 stayed in the smart wallet."}
                    {feeStatus === "skipped" &&
                      " Fee skipped because nothing moved."}
                  </Text>
                ) : (
                  <Text type="secondary">
                    Gas fee: waived — no priced token available to charge it in.
                  </Text>
                )}
              </div>

              {gasPayer && (
                <div className="mb-3 text-sm">
                  <Text type="secondary">
                    Gas payer:{" "}
                    <Text code copyable={{ text: gasPayer.address }}>
                      {shortAddress(gasPayer.address)}
                    </Text>{" "}
                    <Text
                      strong
                      type={gasPayer.balanceWei === "0" ? "danger" : undefined}
                    >
                      {Number(
                        ethers.utils.formatEther(gasPayer.balanceWei),
                      ).toFixed(6)}{" "}
                      ETH
                    </Text>{" "}
                    on {CHAIN_LABEL[chainName] || chainName}.{" "}
                    {AA_EXIT_GAS_PAYER_NOTE}
                  </Text>
                </div>
              )}

              {autoIsolate && phase === "ready" && (
                <Alert
                  className="mb-3"
                  type="info"
                  showIcon
                  message="Items will be sent one at a time"
                  description="The combined batch did not pass its dry run, so Exit will submit each item on its own automatically. An item that still fails is skipped with its reason shown below, and everything else still exits. You do not need to pick anything."
                />
              )}

              {phase === "unknown" && (
                <Alert
                  className="mb-3"
                  type="warning"
                  showIcon
                  message="One transaction's status is unknown"
                  description="Do not retry yet — it may still confirm. Check your wallet or the block explorer, then scan again."
                />
              )}

              {phase === "cancelled" && (
                <Alert
                  className="mb-3"
                  type="warning"
                  showIcon
                  message="Cancelled in your wallet"
                  description="Nothing further was sent. Scan again when you are ready."
                />
              )}

              {phase === "partial" && (
                <Alert
                  className="mb-3"
                  type="warning"
                  showIcon
                  message="Some items did not go through"
                  description="Everything that succeeded is done. Retry the rows below, or scan again to rebuild the plan from fresh balances."
                />
              )}

              {phase === "done" && (
                <Alert
                  className="mb-3"
                  type="success"
                  showIcon
                  message="Exit complete"
                  description="Everything listed below has been sent to your wallet."
                />
              )}

              <div>
                {rows.map((row) => (
                  <ResultRow
                    key={row.uniqueId}
                    row={row}
                    explorerUrl={explorerUrl}
                    smartAccountAddress={account.address}
                    disabled={
                      busy || retrying !== null || !confirmed || exitPlanStale
                    }
                    onRetry={() => handleRetry(row.uniqueId)}
                  />
                ))}
              </div>

              {/* Only a fresh scan may be run wholesale: after a run, rows that
                succeeded are done, and re-sending them would ask for balances
                that have already left the wallet. Individual rows retry above. */}
              <div className="mt-4">
                <Button
                  danger
                  type="primary"
                  block
                  loading={phase === "running" && retrying === null}
                  disabled={!canSubmit}
                  onClick={handleRun}
                >
                  {autoIsolate
                    ? `Exit everything on ${
                        CHAIN_LABEL[chainName] || chainName
                      } (one item at a time)`
                    : `Exit everything on ${
                        CHAIN_LABEL[chainName] || chainName
                      }`}
                </Button>
              </div>

              <Paragraph type="secondary" className="text-xs mt-2 mb-0">
                Exit first tries one combined batch. If that cannot pass its dry
                run — or fails before anything moves — it automatically sends
                each item on its own, then transaction by transaction, skipping
                anything that still fails and reporting it below. Reward claims
                are never attempted: unclaimed rewards stay in the protocols,
                credited to the smart wallet. Amounts are fixed when you scan,
                so a little dust can stay behind.
              </Paragraph>
            </Card>
          )}

          {showHandoff && (
            <Card title="Handoff — what happens next">
              <Paragraph type="secondary">
                Everything that could move now sits in your own wallet as raw LP
                / receipt / NFT tokens. This page does no swaps and no unwinding
                on purpose. From here it is your call: convert back to fiat,
                keep investing safely, or just leave the tokens as they are.
                Copy the summary below to your own AI and ask it to walk you
                through whichever path you choose, step by step.
              </Paragraph>
              <Input.TextArea
                readOnly
                autoSize={{ minRows: 8, maxRows: 20 }}
                value={handoffText}
              />
              <div className="mt-2">
                <Text copyable={{ text: handoffText }}>
                  Copy handoff summary
                </Text>
              </div>
            </Card>
          )}
        </div>
      </div>
    </BasePage>
  );
}

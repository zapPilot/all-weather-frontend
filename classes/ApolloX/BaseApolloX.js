import logger from "../../utils/logger";
import ApolloXABI from "../../lib/contracts/ApolloX.json" assert { type: "json" };
import ERC20_ABI from "../../lib/contracts/ERC20.json" assert { type: "json" };
import axios from "axios";
import { ethers } from "ethers";
import { PROVIDER } from "../../utils/general.js";
import axiosRetry from "axios-retry";
import { getContract, prepareContractCall } from "thirdweb";
import THIRDWEB_CLIENT from "../../utils/thirdweb";
import { approve, CHAIN_ID_TO_CHAIN } from "../../utils/general.js";
import BaseProtocol from "../BaseProtocol.js";
// Payout tokens an emergency redemption may fall back to, in order, when the
// pool cannot cover the whole position in the default one
const EXIT_PAYOUT_FALLBACKS = [
  "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f", // WBTC
  "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", // USDT
  "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8", // USDC.e
];
const EXIT_INTERFACE = new ethers.utils.Interface([
  "function withdraw(uint256)",
  "function approve(address,uint256)",
  "function burnAlp(address,uint256,uint256,address)",
]);

// For PancakeSwap Stake
import SmartChefInitializable from "../../lib/contracts/PancakeSwap/SmartChefInitializable.json" assert { type: "json" };

axiosRetry(axios, { retryDelay: axiosRetry.exponentialDelay });

// PancakeSwap rotated the ALP SmartChef pool roughly weekly, and every rotation
// stranded whatever was still staked in the previous one. All three addresses
// are verified on-chain to stake ALP (0xbc76...d9c9) and reward ARB, and a
// single owner can hold a balance in more than one of them at the same time, so
// an exit has to read all of them. Newest first.
const LEGACY_STAKE_FARM_ADDRESSES = [
  "0xD2e71125ec0313874d578454E28086fba7444c0c",
  "0xaA0DE632A4071642d72Ceb03577F5534ea196927",
  "0x97E3384447B52A63374EBA93cb36e02a20633926",
];

export class BaseApolloX extends BaseProtocol {
  constructor(chain, chaindId, symbolList, mode, customParams) {
    super(chain, chaindId, symbolList, mode, customParams);
    // arbitrum's Apollox is staked on PancakeSwap
    this.protocolName = "pancakeswap";
    this.protocolVersion = "v3";
    this.assetDecimals = 18;
    this.assetContract = getContract({
      client: THIRDWEB_CLIENT,
      address: "0xbc76b3fd0d18c7496c0b04aea0fe7c3ed0e4d9c9",
      chain: CHAIN_ID_TO_CHAIN[this.chainId],
      abi: ERC20_ABI,
    });
    this.protocolContract = getContract({
      client: THIRDWEB_CLIENT,
      address: "0xB3879E95a4B8e3eE570c232B19d520821F540E48",
      chain: CHAIN_ID_TO_CHAIN[this.chainId],
      abi: ApolloXABI,
    });
    this.legacyStakeFarmContracts = LEGACY_STAKE_FARM_ADDRESSES.map((address) =>
      getContract({
        client: THIRDWEB_CLIENT,
        address,
        chain: CHAIN_ID_TO_CHAIN[this.chainId],
        abi: SmartChefInitializable,
      }),
    );
    // The newest pool, kept because BaseProtocol requires the field. Exits walk
    // legacyStakeFarmContracts instead.
    this.stakeFarmContract = this.legacyStakeFarmContracts[0];
    this._checkIfParamsAreSet();

    this.hardcodedProtocolFee = 0.003; // 0.3%
  }
  rewards() {
    return [
      {
        symbol: "arb",
        priceId: {
          coinmarketcapApiId: 11841,
        },
        address: "0x912ce59144191c1204e64559fe8253a0e49e6548",
        decimals: this.assetDecimals,
      },
    ];
  }
  async pendingRewards(owner, tokenPricesMappingTable, updateProgress) {
    // NOTE: we don't have stake farm reward for now
    return {};
    const stakeFarmContractInstance = new ethers.Contract(
      this.stakeFarmContract.address,
      SmartChefInitializable,
      PROVIDER(this.chain),
    );
    const pendingReward = (
      await stakeFarmContractInstance.functions.pendingReward(owner)
    )[0];
    let rewardBalance = {};
    for (const token of this.rewards()) {
      rewardBalance[token.address] = {
        symbol: token.symbol,
        balance: pendingReward,
        usdDenominatedValue:
          (tokenPricesMappingTable[token.symbol] * pendingReward) /
          Math.pow(10, token.decimals),
        decimals: token.decimals,
        chain: this.chain,
      };
    }
    return rewardBalance;
  }
  async customDeposit(
    owner,
    inputToken,
    bestTokenAddressToZapIn,
    amountToZapIn,
    bestTokenToZapInDecimal,
    tokenPricesMappingTable,
    slippage,
    updateProgress,
  ) {
    const approveForZapInTxn = approve(
      bestTokenAddressToZapIn,
      this.protocolContract.address,
      amountToZapIn,
      updateProgress,
      this.chainId,
    );

    const latestPrice = await this._fetchAlpPrice(updateProgress);
    // on Arbitrum, we don't stake and then put ALP to pancakeswap for higher APY
    const inputTokenUsdValue =
      (tokenPricesMappingTable[inputToken] * amountToZapIn) /
      Math.pow(10, bestTokenToZapInDecimal);
    const estimatedAlpAmount = inputTokenUsdValue / latestPrice;
    const minAlpAmount = Math.floor(
      (estimatedAlpAmount * (100 - slippage)) / 100,
    );
    const mintTxn = prepareContractCall({
      contract: this.protocolContract,
      method: "mintAlp", // <- this gets inferred from the contract
      params: [bestTokenAddressToZapIn, amountToZapIn, minAlpAmount, false],
    });
    const tradingLoss = -inputTokenUsdValue * this.hardcodedProtocolFee;
    return [[approveForZapInTxn, mintTxn], tradingLoss];
  }
  async customWithdrawAndClaim(
    owner,
    amount,
    slippage,
    tokenPricesMappingTable,
    updateProgress,
  ) {
    const approveAlpTxn = approve(
      this.assetContract.address,
      this.protocolContract.address,
      amount,
      updateProgress,
      this.chainId,
    );
    const latestPrice = await this._fetchAlpPrice(updateProgress);
    const estimatedZapOutUsdValue =
      (amount * latestPrice * (100 - slippage)) / 100;
    // ApolloX's USDC.e side is currently depleted. Redeem to WETH instead and
    // keep minOut deliberately permissive so users can exit even while the
    // pool is imbalanced, while still protecting against a near-zero redemption.
    const wethPrice = Number(
      tokenPricesMappingTable.weth ?? tokenPricesMappingTable.eth,
    );
    if (!Number.isFinite(wethPrice) || wethPrice <= 0) {
      throw new Error("ApolloX zap-out requires a valid WETH/ETH price");
    }
    const estimatedWethOut = estimatedZapOutUsdValue / wethPrice;
    // Floor before converting to wei so floating-point rounding can never make
    // the rescue threshold stricter than the intended 20% of estimated output.
    const conservativeEstimatedWeth =
      Math.floor(estimatedWethOut * 1e12) / 1e12;
    const estimatedWethWei = ethers.utils.parseUnits(
      conservativeEstimatedWeth.toFixed(12),
      18,
    );
    const parsedMinOut = estimatedWethWei.mul(20).div(100);
    const minOutAmount = parsedMinOut.isZero()
      ? ethers.constants.One
      : parsedMinOut;
    const [
      symbolOfBestTokenToZapOut,
      bestTokenAddressToZapOut,
      decimalOfBestTokenToZapOut,
    ] = this._getTheBestTokenAddressToZapOut();
    const burnTxn = prepareContractCall({
      contract: this.protocolContract,
      method: "burnAlp", // <- this gets inferred from the contract
      params: [bestTokenAddressToZapOut, amount, minOutAmount, owner],
    });
    const tradingLoss = -estimatedZapOutUsdValue * this.hardcodedProtocolFee;
    return [
      [approveAlpTxn, burnTxn],
      symbolOfBestTokenToZapOut,
      bestTokenAddressToZapOut,
      decimalOfBestTokenToZapOut,
      minOutAmount,
      tradingLoss,
    ];
  }
  async customClaim(owner, tokenPricesMappingTable, updateProgress) {
    return [[], {}];
    // NOTE: the rewardings campaign is not available for now
    // const pendingRewards = await this.pendingRewards(
    //   owner,
    //   tokenPricesMappingTable,
    //   updateProgress,
    // );
    // const claimTxn = prepareContractCall({
    //   contract: this.stakeFarmContract,
    //   method: "deposit",
    //   params: [0],
    // });
    // return [[claimTxn], pendingRewards];
  }

  // Arbitrum ALP is intentionally non-transferable between wallets. Old
  // positions may also still sit in any of the historical Pancake SmartChef
  // pools this integration used before staking rewards were removed. Emergency
  // exit must therefore unwind the position instead of building an ERC20
  // transfer: one legacy withdraw per funded pool -> approve -> burn ALP, with
  // the underlying sent straight to the user's recipient address.
  async _legacyStakedAlpPositions(owner) {
    const positions = await Promise.all(
      // A pool that fails to read must not hide the pools that did read, so
      // each one is tolerated on its own.
      this.legacyStakeFarmContracts.map(async (contract) => {
        try {
          const stakeFarmContractInstance = new ethers.Contract(
            contract.address,
            SmartChefInitializable,
            PROVIDER(this.chain),
          );
          const userInfo =
            await stakeFarmContractInstance.functions.userInfo(owner);
          return {
            contract,
            amount: ethers.BigNumber.from(userInfo.amount || userInfo[0] || 0),
          };
        } catch (error) {
          logger.warn(
            `ApolloX emergency exit: could not read legacy Pancake stake at ${contract.address}; continuing with the remaining pools`,
            error,
          );
          return { contract, amount: ethers.constants.Zero };
        }
      }),
    );
    return positions.filter((position) => !position.amount.isZero());
  }

  // The redemption reverts when the pool holds too little of the payout token,
  // and ALP cannot be transferred instead, so the token has to be one the whole
  // unstake -> approve -> burn sequence actually simulates with. eth_call cannot
  // chain those steps, hence eth_simulateV1. An RPC without it keeps the default.
  async _payableExitToken(
    owner,
    recipient,
    stakedPositions,
    amount,
    preferred,
  ) {
    for (const tokenOut of [preferred, ...EXIT_PAYOUT_FALLBACKS]) {
      const step = (to, method, params) => ({
        from: owner,
        to,
        data: EXIT_INTERFACE.encodeFunctionData(method, params),
      });
      const calls = [
        ...stakedPositions.map((position) =>
          step(position.contract.address, "withdraw", [position.amount]),
        ),
        step(this.assetContract.address, "approve", [
          this.protocolContract.address,
          amount,
        ]),
        step(this.protocolContract.address, "burnAlp", [
          tokenOut,
          amount,
          0,
          recipient,
        ]),
      ];
      try {
        const [block] = await PROVIDER(this.chain).send("eth_simulateV1", [
          { blockStateCalls: [{ calls }] },
          "latest",
        ]);
        if (block.calls.every((call) => call.status === "0x1")) return tokenOut;
      } catch (error) {
        logger.warn("ApolloX emergency exit: cannot simulate payouts", error);
        break;
      }
    }
    return preferred;
  }

  async emergencyTransfer(owner, recipient, updateProgress, options = {}) {
    const [walletBalance, stakedPositions] = await Promise.all([
      options.skipWalletBalance
        ? ethers.constants.Zero
        : this.assetBalanceOf(owner),
      this._legacyStakedAlpPositions(owner),
    ]);
    const walletAlp = ethers.BigNumber.from(walletBalance || 0);
    const stakedAlp = stakedPositions.reduce(
      (total, position) => total.add(position.amount),
      ethers.constants.Zero,
    );
    const totalAlp = walletAlp.add(stakedAlp);
    if (totalAlp.isZero()) {
      return { txns: [], rewardBalances: [] };
    }

    const txns = stakedPositions.map((position) =>
      prepareContractCall({
        contract: position.contract,
        method: "withdraw",
        params: [position.amount],
      }),
    );

    txns.push(
      approve(
        this.assetContract.address,
        this.protocolContract.address,
        totalAlp,
        updateProgress,
        this.chainId,
      ),
    );
    const [, preferredTokenOut] = this._getTheBestTokenAddressToZapOut();
    const tokenOutAddress = await this._payableExitToken(
      owner,
      recipient,
      stakedPositions,
      totalAlp,
      preferredTokenOut,
    );
    txns.push(
      prepareContractCall({
        contract: this.protocolContract,
        method: "burnAlp",
        // This is an escape hatch, not a price-sensitive zap-out. Avoid the
        // third-party ALP price API and let the protocol redeem at its own NAV.
        params: [tokenOutAddress, totalAlp, 0, recipient],
      }),
    );

    return { txns, rewardBalances: [] };
  }

  async fullExitUnwind(
    owner,
    slippage,
    tokenPricesMappingTable,
    updateProgress,
  ) {
    const { txns } = await this.emergencyTransfer(owner, owner, updateProgress);
    if (!txns.length) return { txns: [], expectedTokens: [] };
    const [symbol, address, decimals] = this._getTheBestTokenAddressToZapOut();
    return {
      txns,
      expectedTokens: [
        {
          id: address,
          address,
          symbol,
          optimized_symbol: symbol,
          decimals,
        },
      ],
    };
  }

  async usdBalanceOf(owner, tokenPricesMappingTable) {
    const [balance, latestAlpPrice] = await Promise.all([
      this.assetBalanceOf(owner),
      this._fetchAlpPrice(() => {}),
    ]);
    return balance * latestAlpPrice;
  }
  async assetUsdPrice(tokenPricesMappingTable) {
    return await this._fetchAlpPrice(() => {});
  }
  async _fetchAlpPrice(updateProgress) {
    const response = await axios({
      method: "post",
      url: "https://www.apollox.finance/bapi/futures/v1/public/future/symbol/history-price",
      headers: {
        "Content-Type": "application/json",
      },
      data: {
        channel: "ARB",
        currency: "alb",
        dataSize: 1,
      },
      referrer: "https://www.apollox.finance/en/ALP",
    });
    const latestPrice = response.data.data[0].price;
    return latestPrice / Math.pow(10, this.assetDecimals);
  }
  _getTheBestTokenAddressToZapIn(inputToken, tokenAddress, InputTokenDecimals) {
    // TODO: minor, but we can read the composition of ALP to get the cheapest token to zap in
    const usdcBridgedAddress = "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8";
    return ["usdc.e", usdcBridgedAddress, 6];
  }
  _getTheBestTokenAddressToZapOut() {
    // ApolloX's USDC.e side is currently depleted, so all ALP redemptions use
    // WETH as the exit asset.
    const wethAddress = "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1";
    return ["weth", wethAddress, 18];
  }
  async lockUpPeriod(address) {
    try {
      if (!address || !ethers.utils.isAddress(address)) {
        throw new Error("Invalid address");
      }

      const protocolContractInstance = new ethers.Contract(
        this.protocolContract.address,
        ApolloXABI,
        PROVIDER(this.chain),
      );

      const lastMintedTimestamp =
        await protocolContractInstance.lastMintedTimestamp(address);
      // Return 0 if user has never minted
      if (lastMintedTimestamp.eq(0)) {
        return 0;
      }

      const coolingDuration = await protocolContractInstance.coolingDuration();
      const currentTimestamp = Math.floor(Date.now() / 1000);

      // Convert BigNumber to number for arithmetic
      const unlockTimestamp =
        lastMintedTimestamp.toNumber() + coolingDuration.toNumber();
      if (unlockTimestamp > currentTimestamp) {
        return unlockTimestamp - currentTimestamp;
      }
      return 0;
    } catch (error) {
      logger.error("Error fetching lock-up period:", error);
      return 0;
    }
  }
  async _stake(amount, updateProgress) {
    // NOTE: currently no staking campaign on Arbitrum, so need to return [] for the correct "dust" calculation
    return [];
    // const approveAlpTxn = approve(
    //   this.assetContract.address,
    //   this.stakeFarmContract.address,
    //   amount,
    //   updateProgress,
    //   this.chainId,
    // );
    // const depositTxn = prepareContractCall({
    //   contract: this.stakeFarmContract,
    //   method: "deposit", // <- this gets inferred from the contract
    //   params: [amount],
    // });
    // return [approveAlpTxn, depositTxn];
  }
  async _unstake(owner, percentage, updateProgress) {
    const assetContractInstance = new ethers.Contract(
      this.assetContract.address,
      ERC20_ABI,
      PROVIDER(this.chain),
    );
    const percentagePrecision = 10000;
    const percentageBN = ethers.BigNumber.from(
      BigInt(Math.floor(percentage * percentagePrecision)),
    );
    const balance = await assetContractInstance.balanceOf(owner);
    const amount = balance.mul(percentageBN).div(percentagePrecision);
    return [[], amount];
  }
}

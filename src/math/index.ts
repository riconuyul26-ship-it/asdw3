// ============================================================
// src/math/index.ts
// Precision math utilities using BigInt for all on-chain values.
// Uses Decimal.js only for human-readable price conversion.
// ============================================================

import Decimal from "decimal.js";
import { ArbDirection, ArbOpportunity, CetusPrice, DeepBookPrice } from "../types";

// --- Constants ---
export const BASIS_POINTS = 10_000n;   // 100% = 10,000 bps
export const PRICE_PRECISION = 10n ** 18n; // Internal fixed-point precision

// DeepBook V3 flash loan fee: 5 bps (0.05%)
export const DEEPBOOK_FLASH_LOAN_FEE_BPS = 5n;

// MIST per SUI (1 SUI = 1_000_000_000 MIST)
export const MIST_PER_SUI = 1_000_000_000n;

// USDC decimals = 6 → 1 USDC = 1_000_000 micro-USDC
export const MICRO_PER_USDC = 1_000_000n;

// --- Decimal Normalization ---

/**
 * Converts raw on-chain units to a human-readable Decimal.
 * e.g. 1_500_000_000n with decimals=9 → Decimal("1.5") for SUI
 */
export function toHumanDecimal(rawAmount: bigint, decimals: number): Decimal {
  return new Decimal(rawAmount.toString()).div(new Decimal(10).pow(decimals));
}

/**
 * Converts a human-readable amount back to raw on-chain units (BigInt).
 * e.g. Decimal("1.5"), decimals=9 → 1_500_000_000n
 */
export function toRawUnits(humanAmount: Decimal, decimals: number): bigint {
  return BigInt(
    humanAmount.mul(new Decimal(10).pow(decimals)).toFixed(0, Decimal.ROUND_DOWN)
  );
}

// --- Fee Calculations ---

/**
 * Calculates the DeepBook V3 flash loan fee.
 * Fee = amount * DEEPBOOK_FLASH_LOAN_FEE_BPS / BASIS_POINTS
 */
export function calcDeepbookFlashLoanFee(amountBase: bigint): bigint {
  return (amountBase * DEEPBOOK_FLASH_LOAN_FEE_BPS) / BASIS_POINTS;
}

/**
 * Calculates the Cetus swap fee.
 * @param feeRateBps - Pool fee rate in basis points (e.g., 25 = 0.25%)
 */
export function calcCetusFee(amountIn: bigint, feeRateBps: bigint): bigint {
  return (amountIn * feeRateBps) / BASIS_POINTS;
}

// --- Price Impact (Slippage) Estimation ---

/**
 * Estimates price impact for a trade on a CLMM pool.
 * This is a simplified linear approximation. For production,
 * you'd simulate the full tick traversal using Cetus SDK.
 *
 * @param tradeAmountBase - Amount being traded (base asset units)
 * @param poolLiquidity - Current pool liquidity
 * @returns Estimated price impact in basis points
 */
export function estimatePriceImpactBps(
  tradeAmountBase: bigint,
  poolLiquidity: bigint
): number {
  if (poolLiquidity === 0n) return 10_000; // 100% impact = no liquidity
  // Simplified: impact ≈ (tradeAmount / liquidity) * 10000 bps
  const impactBps = (tradeAmountBase * BASIS_POINTS) / poolLiquidity;
  return Number(impactBps);
}

// --- Cetus Price Conversion ---

/**
 * Converts Cetus sqrtPriceX64 to a human-readable price.
 * Cetus stores price as sqrt(price) * 2^64.
 * Price = (sqrtPriceX64 / 2^64)^2
 * For SUI/USDC: price is in USDC per SUI (adjusted for decimals).
 *
 * @param sqrtPriceX64 - Raw sqrtPrice from Cetus pool state
 * @param decimalsA - Decimals of coin A (e.g., 9 for SUI)
 * @param decimalsB - Decimals of coin B (e.g., 6 for USDC)
 */
export function sqrtPriceX64ToPrice(
  sqrtPriceX64: bigint,
  decimalsA: number,
  decimalsB: number
): number {
  const TWO_POW_64 = new Decimal(2).pow(64);
  const sqrtPrice = new Decimal(sqrtPriceX64.toString()).div(TWO_POW_64);
  const rawPrice = sqrtPrice.pow(2); // price in raw units ratio
  // Adjust for decimal difference: rawPrice * 10^(decimalsA - decimalsB)
  const decimalAdjustment = new Decimal(10).pow(decimalsA - decimalsB);
  return rawPrice.mul(decimalAdjustment).toNumber();
}

/**
 * Converts a desired price limit (with slippage) back to sqrtPriceX64.
 * Used to set the price limit in Cetus swap to prevent excessive slippage.
 */
export function priceToSqrtPriceX64(
  price: number,
  decimalsA: number,
  decimalsB: number
): bigint {
  const TWO_POW_64 = new Decimal(2).pow(64);
  const decimalAdjustment = new Decimal(10).pow(decimalsA - decimalsB);
  const adjustedPrice = new Decimal(price).div(decimalAdjustment);
  const sqrtPrice = adjustedPrice.sqrt();
  const sqrtPriceX64 = sqrtPrice.mul(TWO_POW_64);
  return BigInt(sqrtPriceX64.toFixed(0, Decimal.ROUND_DOWN));
}

// --- Core Profitability Calculator ---

/**
 * The heart of the bot: determines if an arbitrage opportunity is profitable.
 *
 * Strategy A: BUY on DeepBook (via flash loan), SELL on Cetus
 *   1. Borrow X SUI from DeepBook flash loan
 *   2. Buy USDC on DeepBook (sell SUI at DeepBook ask price)
 *   3. Sell USDC for SUI on Cetus (buy SUI at Cetus price)
 *   4. Repay flash loan + fee
 *   5. Profit = SUI received from Cetus - SUI repaid to DeepBook
 *
 * Strategy B: BUY on Cetus, SELL on DeepBook (reverse)
 */
export function calculateArbitrageProfit(
  flashLoanAmountBase: bigint,
  deepbookPrice: DeepBookPrice,
  cetusPrice: CetusPrice,
  cetusFeeRateBps: bigint,
  slippageBps: bigint,
  estimatedGasMist: bigint
): ArbOpportunity {
  const timestamp = Date.now();

  // --- Strategy A: Flash loan SUI → Sell on DeepBook → Buy back on Cetus ---
  // DeepBook: sell flashLoanAmount SUI at bid price → receive USDC
  // cetusPrice.currentPrice = USDC per SUI (e.g., 1.5 USDC/SUI)
  const deepbookBidPriceDecimal = toHumanDecimal(deepbookPrice.bestBidPrice, 9); // Normalize
  const cetusPriceDecimal = new Decimal(cetusPrice.currentPrice);

  // Step 1: USDC received from selling SUI on DeepBook at bid
  const suiHuman = toHumanDecimal(flashLoanAmountBase, 9);
  const usdcFromDeepbook = suiHuman.mul(deepbookBidPriceDecimal);

  // Step 2: SUI received from selling USDC on Cetus (USDC → SUI)
  const cetusFeeDecimal = new Decimal(Number(cetusFeeRateBps)).div(10000);
  const usdcAfterFee = usdcFromDeepbook.mul(new Decimal(1).sub(cetusFeeDecimal));
  const suiFromCetus = usdcAfterFee.div(cetusPriceDecimal);

  // Apply slippage penalty to Cetus output
  const slippageDecimal = new Decimal(Number(slippageBps)).div(10000);
  const suiFromCetusAfterSlippage = suiFromCetus.mul(new Decimal(1).sub(slippageDecimal));

  // Step 3: Flash loan repayment amount
  const flashLoanFee = calcDeepbookFlashLoanFee(flashLoanAmountBase);
  const repaymentAmount = flashLoanAmountBase + flashLoanFee;
  const repaymentHuman = toHumanDecimal(repaymentAmount, 9);

  // Step 4: Gross profit (before gas)
  const grossProfitSui = suiFromCetusAfterSlippage.sub(repaymentHuman);
  const gasCostSui = toHumanDecimal(estimatedGasMist, 9);
  const netProfitSui = grossProfitSui.sub(gasCostSui);

  const netProfitRaw = toRawUnits(netProfitSui, 9);

  // Estimate profit in USD (using Cetus price as reference)
  const profitUsd = netProfitSui.mul(cetusPriceDecimal).toNumber();

  // Price impact estimate
  const priceImpactBps = estimatePriceImpactBps(flashLoanAmountBase, cetusPrice.liquidity);

  // Strategy A result
  const stratA: ArbOpportunity = {
    direction: ArbDirection.BUY_DEEPBOOK_SELL_CETUS,
    flashLoanAmountBase,
    expectedProfitBase: netProfitRaw > 0n ? netProfitRaw : 0n,
    expectedProfitUSD: profitUsd,
    deepbookFee: flashLoanFee,
    cetusFee: toRawUnits(usdcFromDeepbook.mul(cetusFeeDecimal), 6),
    estimatedGasMist,
    priceImpactBps,
    isProfitable: profitUsd > 0,
    deepbookPrice,
    cetusPrice,
    timestamp,
  };

  // --- Strategy B: Flash loan SUI → Buy on Cetus → Sell on DeepBook at ask ---
  // Cetus: sell SUI for USDC at current price
  const usdcFromCetus = suiHuman.mul(cetusPriceDecimal);
  const usdcFromCetusAfterFee = usdcFromCetus.mul(new Decimal(1).sub(cetusFeeDecimal));

  // DeepBook: sell USDC at ask (buy SUI at ask price) — we want ask here
  const deepbookAskPriceDecimal = toHumanDecimal(deepbookPrice.bestAskPrice, 9);
  const suiFromDeepbook = usdcFromCetusAfterFee.div(deepbookAskPriceDecimal);
  const suiFromDeepbookAfterSlippage = suiFromDeepbook.mul(new Decimal(1).sub(slippageDecimal));

  const grossProfitB = suiFromDeepbookAfterSlippage.sub(repaymentHuman);
  const netProfitB = grossProfitB.sub(gasCostSui);
  const netProfitBRaw = toRawUnits(netProfitB, 9);
  const profitBUsd = netProfitB.mul(cetusPriceDecimal).toNumber();

  const stratB: ArbOpportunity = {
    direction: ArbDirection.BUY_CETUS_SELL_DEEPBOOK,
    flashLoanAmountBase,
    expectedProfitBase: netProfitBRaw > 0n ? netProfitBRaw : 0n,
    expectedProfitUSD: profitBUsd,
    deepbookFee: flashLoanFee,
    cetusFee: toRawUnits(usdcFromCetus.mul(cetusFeeDecimal), 6),
    estimatedGasMist,
    priceImpactBps,
    isProfitable: profitBUsd > 0,
    deepbookPrice,
    cetusPrice,
    timestamp,
  };

  // Return the more profitable strategy
  return stratA.expectedProfitUSD >= stratB.expectedProfitUSD ? stratA : stratB;
}

/**
 * Checks if an opportunity clears the minimum profit threshold.
 */
export function meetsMinProfitThreshold(
  opportunity: ArbOpportunity,
  minProfitUsd: number
): boolean {
  return opportunity.isProfitable && opportunity.expectedProfitUSD >= minProfitUsd;
}

/**
 * Calculates the minimum sqrtPriceLimit for a Cetus swap with slippage.
 * For a2b=true (sell coin A), limit prevents price from going below threshold.
 * For a2b=false (sell coin B), limit prevents price from going above threshold.
 */
export function getCetusSwapPriceLimit(
  currentSqrtPriceX64: bigint,
  a2b: boolean,
  slippageBps: number
): bigint {
  const slippageFactor = new Decimal(1).sub(new Decimal(slippageBps).div(10000));
  const currentSqrt = new Decimal(currentSqrtPriceX64.toString());

  if (a2b) {
    // Buying coin B: price decreases, set minimum floor
    const minSqrtPrice = currentSqrt.mul(slippageFactor.sqrt());
    return BigInt(minSqrtPrice.toFixed(0, Decimal.ROUND_DOWN));
  } else {
    // Buying coin A: price increases, set maximum ceiling
    const maxSqrtPrice = currentSqrt.div(slippageFactor.sqrt());
    return BigInt(maxSqrtPrice.toFixed(0, Decimal.ROUND_UP));
  }
}

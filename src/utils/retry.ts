// ============================================================
// src/utils/retry.ts
// Retry logic for RPC calls with exponential backoff
// ============================================================

import { logger } from "./logger";

export interface RetryOptions {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
  factor: number;           // Exponential backoff multiplier
  retryOn?: (error: unknown) => boolean; // Custom predicate
}

const DEFAULT_OPTIONS: RetryOptions = {
  maxAttempts: 5,
  initialDelayMs: 500,
  maxDelayMs: 10000,
  factor: 2,
};

/**
 * Wraps an async function with exponential backoff retry logic.
 * Automatically retries on network errors and rate limits (429).
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  context: string,
  options: Partial<RetryOptions> = {}
): Promise<T> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  let lastError: unknown;
  let delay = opts.initialDelayMs;

  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error: unknown) {
      lastError = error;
      const errMsg = error instanceof Error ? error.message : String(error);

      // Check if error is retryable
      const isRateLimit = errMsg.includes("429") || errMsg.includes("rate limit") || errMsg.includes("Too Many Requests");
      const isNetwork = errMsg.includes("ECONNRESET") || errMsg.includes("ETIMEDOUT") || errMsg.includes("ENOTFOUND") || errMsg.includes("socket");
      const isTimeout = errMsg.includes("timeout") || errMsg.includes("Timeout");
      const customRetry = opts.retryOn ? opts.retryOn(error) : false;

      if (!isRateLimit && !isNetwork && !isTimeout && !customRetry) {
        // Non-retryable error — fail fast
        throw error;
      }

      if (attempt === opts.maxAttempts) {
        logger.error(`[${context}] All ${opts.maxAttempts} attempts failed`, { error: errMsg });
        throw lastError;
      }

      logger.warn(`[${context}] Attempt ${attempt}/${opts.maxAttempts} failed, retrying in ${delay}ms`, { error: errMsg });
      await sleep(delay);

      // Exponential backoff with jitter
      delay = Math.min(delay * opts.factor + Math.random() * 200, opts.maxDelayMs);
    }
  }

  throw lastError;
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

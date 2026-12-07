export interface RetryAttemptContext {
  attempt: number;
  remainingMs: number;
}

export interface RetryOptions<TResult> {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  totalDeadlineMs: number;
  shouldRetry: (result: TResult) => boolean;
  random?: (() => number) | undefined;
  sleep?: ((delayMs: number) => Promise<void>) | undefined;
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

/** Executes a bounded retry sequence with exponential backoff and full jitter. */
export async function executeWithRetry<TResult>(
  operation: (context: RetryAttemptContext) => Promise<TResult>,
  options: RetryOptions<TResult>,
): Promise<TResult> {
  /**
   * Non-finite input must still attempt once.
   *
   * `Math.max(1, Math.floor(NaN))` is NaN, and `attempt <= NaN` is false for every attempt, so
   * the loop never ran and the function resolved `undefined` — which its `Promise<TResult>`
   * signature forbids. The same value would leak into `remainingMs` as NaN and from there into
   * a caller's `Math.min(timeoutMs, remainingMs)`, producing an invalid request timeout.
   * Neither gateway can reach this today (both sanitise config through `positiveNumber`), but
   * the signature promises otherwise.
   */
  const maxAttempts = Number.isFinite(options.maxAttempts)
    ? Math.max(1, Math.floor(options.maxAttempts))
    : 1;
  const totalDeadlineMs = Number.isFinite(options.totalDeadlineMs)
    ? Math.max(1, options.totalDeadlineMs)
    : Number.MAX_SAFE_INTEGER;
  const baseDelayMs = Math.max(0, options.baseDelayMs);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs);
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  const startedAt = Date.now();

  let lastResult: TResult | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const remainingMs = totalDeadlineMs - (Date.now() - startedAt);
    if (remainingMs <= 0 && lastResult !== undefined) return lastResult;

    lastResult = await operation({
      attempt,
      remainingMs: Math.max(1, remainingMs),
    });
    if (!options.shouldRetry(lastResult) || attempt === maxAttempts) return lastResult;

    const exponentialCap = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
    const delayMs = Math.floor(random() * (exponentialCap + 1));
    if (Date.now() - startedAt + delayMs >= totalDeadlineMs) return lastResult;
    if (delayMs > 0) await sleep(delayMs);
  }

  return lastResult as TResult;
}

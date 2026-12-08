/** Stop dispatch on failure and wait for in-flight transfers before releasing the caller's lock. */
export async function mapLimit<T, R>(
  items: readonly T[],
  concurrency: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new RangeError("Concurrency must be an integer between 1 and 16");
  }
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  let failed = false;
  let failure: unknown;

  async function worker(): Promise<void> {
    while (!failed && nextIndex < items.length) {
      const index = nextIndex++;
      try {
        results[index] = await work(items[index], index);
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (failed) throw failure;
  return results;
}

export async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  shouldRetry: (error: unknown) => boolean,
  options: { maxRetries?: number; baseDelayMs?: number; retryAfterMs?: (error: unknown) => number | undefined } = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 500;
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 3 ||
      !Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    throw new RangeError("Invalid retry configuration");
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= maxRetries || !shouldRetry(error)) throw error;
      const backoff = baseDelayMs * 2 ** attempt * (0.5 + Math.random() * 0.5);
      const delay = Math.max(backoff, options.retryAfterMs?.(error) ?? 0);
      // Times outside the browser timer range would otherwise retry immediately.
      if (delay > 2_147_483_647) throw error;
      if (delay > 0) await new Promise<void>(resolve => setTimeout(resolve, delay));
    }
  }
}

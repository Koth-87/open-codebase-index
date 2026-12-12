/**
 * Synchronous retry for filesystem renames that can lose a short race with a
 * concurrent reader on Windows. A reader holding a file open without
 * FILE_SHARE_DELETE makes a replacement rename fail with EBUSY/EPERM/EACCES
 * only while it is loading. Bounded delays reduce those transient failures but
 * cannot eliminate them, so the attempts can still be exhausted. The callback
 * owns the filesystem call so callers can wrap both live-file and
 * backup-directory renames.
 */
const TRANSIENT_FILESYSTEM_ERROR_CODES: ReadonlySet<string> = new Set([
  "EBUSY",
  "EPERM",
  "EACCES",
]);

// Fixed delays between the five attempts. Worst case 375 ms of waiting: enough
// to reduce transient failures while still failing closed promptly.
const RETRY_DELAYS_MS: readonly number[] = [25, 50, 100, 200];
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

function getErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function isTransientFilesystemError(error: unknown): boolean {
  const code = getErrorCode(error);
  return code !== undefined && TRANSIENT_FILESYSTEM_ERROR_CODES.has(code);
}

/**
 * Runs `operation`, retrying only EBUSY/EPERM/EACCES with fixed bounded
 * synchronous delays over five attempts. Non-transient errors propagate
 * immediately; exhausting every attempt rethrows the last error unchanged.
 */
export function retryTransientFilesystemOperation<T>(operation: () => T): T {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      lastError = error;
      if (!isTransientFilesystemError(error)) throw error;
      if (attempt < MAX_ATTEMPTS - 1) {
        const delay = RETRY_DELAYS_MS[attempt] ?? 0;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
      }
    }
  }
  throw lastError;
}

/**
 * A provider's error reply, read off the wire before any classification.
 * `code` is the provider's own error code (classified before `status`,
 * because some providers report capacity and throttling as server-class
 * codes);
 * `message` is already scrubbed of credentials; `retryAfter` is in seconds.
 * `status` 0 is a request that got no reply (a network failure).
 *
 * This is the data shape `classify` takes; `ProviderCallError` is the
 * throwable that carries it.
 */
export type ProviderHttpError = {
  status: number;
  code?: string;
  message: string;
  retryAfter?: number;
};

/**
 * What an adapter makes of a provider error. Only `capacity` and `quota`
 * fail a region over to its next candidate; `busy` is a resource the
 * provider is still working on (a 409 or 423 "locked"), retried on delete.
 */
export type ErrorClass =
  | "capacity"
  | "quota"
  | "credentials"
  | "validation"
  | "rateLimited"
  | "busy"
  | "notFound"
  | "transient"
  | "unknown";

/** A provider error, thrown: `providerFetch` and adapters throw this. */
export class ProviderCallError extends Error implements ProviderHttpError {
  override readonly name = "ProviderCallError";
  readonly status: number;
  // `declare`: an absent field stays absent, not `undefined`.
  declare readonly code?: string;
  declare readonly retryAfter?: number;

  constructor(e: ProviderHttpError) {
    super(e.message);
    this.status = e.status;
    if (e.code !== undefined) this.code = e.code;
    if (e.retryAfter !== undefined) this.retryAfter = e.retryAfter;
  }
}

/** Whether `e` is a thrown provider error (and so has a class). */
export function isProviderCallError(e: unknown): e is ProviderCallError {
  return e instanceof ProviderCallError;
}

/**
 * The class by HTTP status alone. Adapters match their provider's codes
 * first (`classifyByCode`) and fall back to this. 408 (request timeout) and
 * 425 (too early) are transient, not validation.
 */
export function defaultClassify(e: ProviderHttpError): ErrorClass {
  const s = e.status;
  if (s === 401 || s === 403) return "credentials";
  if (s === 404) return "notFound";
  if (s === 409 || s === 423) return "busy";
  if (s === 429) return "rateLimited";
  if (s === 0 || s === 408 || s === 425 || (s >= 500 && s <= 599)) {
    return "transient";
  }
  if (s >= 400 && s <= 499) return "validation";
  return "unknown";
}

/**
 * An adapter's classifier: the provider's own code first (`codes` is a
 * plain object of code to class; only its own keys count, so a code such as
 * `"constructor"` never matches), then `fallback` (by status).
 */
export function classifyByCode(
  codes: Readonly<Record<string, ErrorClass>>,
  e: ProviderHttpError,
  fallback: (e: ProviderHttpError) => ErrorClass = defaultClassify,
): ErrorClass {
  if (e.code !== undefined && Object.hasOwn(codes, e.code)) {
    return codes[e.code] as ErrorClass;
  }
  return fallback(e);
}

// ---------------------------------------------------------------------------
// Retry policy
// ---------------------------------------------------------------------------

/** A provider call as the pools see it. */
export type RetryOp = "create" | "delete" | "read";

/** Workpool's retry behaviour: `maxAttempts` counts the first try. */
export type RetryBehavior = {
  maxAttempts: number;
  initialBackoffMs: number;
  base: number;
};

/**
 * Each operation's retry behaviour, set when it is enqueued. A create is
 * never retried: its outcome may be ambiguous, and reconciliation finds it
 * by token instead. A delete that runs out raises `deleteStuck` and is
 * rechecked slowly.
 */
export const RETRY_BEHAVIOR: Record<RetryOp, RetryBehavior | false> = {
  create: false,
  delete: { maxAttempts: 8, initialBackoffMs: 2000, base: 2 },
  read: { maxAttempts: 5, initialBackoffMs: 1000, base: 2 },
};

const RETRYABLE: Record<RetryOp, readonly ErrorClass[]> = {
  create: [],
  delete: ["busy", "transient", "rateLimited"],
  read: ["transient", "rateLimited"],
};

export type RetryPolicy = { retry: false } | ({ retry: true } & RetryBehavior);

/** Whether a class is retried for an operation, and how. */
export function retryPolicy(cls: ErrorClass, op: RetryOp): RetryPolicy {
  const behavior = RETRY_BEHAVIOR[op];
  if (behavior === false || !RETRYABLE[op].includes(cls)) {
    return { retry: false };
  }
  return { retry: true, ...behavior };
}

/** The backoff before attempt `attempt + 1` (`attempt` from 1), without jitter. */
export function backoffMs(b: RetryBehavior, attempt: number): number {
  return b.initialBackoffMs * b.base ** (attempt - 1);
}

/** A provider error as data, once it is not retried. */
export type ProviderFailure = ProviderHttpError & { class: ErrorClass };

/**
 * Applies the policy inside a pooled action: throws `e` itself for a class
 * retried on `op` (Workpool retries any throw), and returns the failure as
 * data for every other class.
 */
export function settle(
  e: ProviderCallError,
  cls: ErrorClass,
  op: RetryOp,
): ProviderFailure {
  if (retryPolicy(cls, op).retry) throw e;
  const out: ProviderFailure = {
    class: cls,
    status: e.status,
    message: e.message,
  };
  if (e.code !== undefined) out.code = e.code;
  if (e.retryAfter !== undefined) out.retryAfter = e.retryAfter;
  return out;
}

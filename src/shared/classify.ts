/**
 * A provider's error reply, read off the wire before any classification.
 * `code` is the provider's own error code (classified before `status`,
 * because some providers report capacity and throttling as server-class
 * codes);
 * `message` is already scrubbed of credentials; `retryAfter` is in seconds.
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

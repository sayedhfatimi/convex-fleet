import {
  classifyByCode,
  type ErrorClass,
  type ProviderHttpError,
} from "../../shared/classify.js";

/**
 * Google's error codes that settle the class, before the HTTP status
 * (`ProviderCallError.code` is the most specific one an error carries: an
 * `ErrorInfo` reason, else `errors[0].reason`, else `error.status`; an
 * operation's `errors[0].code`; the token endpoint's `error`).
 *
 * From Google's documentation (2026-12-11), UNVERIFIED live: which codes
 * HTTP replies carry and which only operation errors carry is for the
 * recording run and the live test to settle.
 */
export const CODES: Record<string, ErrorClass> = {
  // "Troubleshoot resource availability errors". `POOL_CAPACITY_INSUFFICIENT`
  // is about instance counts in a pool, not a zone's capacity: not matched.
  ZONE_RESOURCE_POOL_EXHAUSTED: "capacity",
  ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS: "capacity",
  REGION_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS: "capacity",
  // A quota refusal: an operation's code, or an HTTP reply's reason.
  QUOTA_EXCEEDED: "quota",
  quotaExceeded: "quota",
  // Rate limits arrive as 403 or 429; never `credentials`.
  rateLimitExceeded: "rateLimited",
  userRateLimitExceeded: "rateLimited",
  RATE_LIMIT_EXCEEDED: "rateLimited",
  // A name already taken (HTTP 409): the create may have happened, so it
  // is ambiguous and reconciled by token, never `busy` (409's default).
  alreadyExists: "unknown",
  ALREADY_EXISTS: "unknown",
  // The resource is still being worked on: retried on delete.
  resourceInUseByAnotherResource: "busy",
  resourceNotReady: "busy",
  conditionNotMet: "busy",
  notFound: "notFound",
  invalid: "validation",
  badRequest: "validation",
  forbidden: "credentials",
  insufficientPermissions: "credentials",
  PERMISSION_DENIED: "credentials",
  SERVICE_DISABLED: "credentials",
  // The token endpoint's `error` values for a key it won't take.
  invalid_grant: "credentials",
  unauthorized_client: "credentials",
  invalid_client: "credentials",
  // Operation errors' SCREAMING_SNAKE spellings of the reasons above
  // (UNVERIFIED: inferred from QUOTA_EXCEEDED's form).
  RESOURCE_ALREADY_EXISTS: "unknown",
  RESOURCE_OPERATION_RATE_EXCEEDED: "rateLimited",
  RESOURCE_NOT_READY: "busy",
  RESOURCE_IN_USE_BY_ANOTHER_RESOURCE: "busy",
  RESOURCE_NOT_FOUND: "notFound",
  // The adapter's own: a read before an insert got no answer, so nothing
  // was made; requeued like a throttled create.
  preflight_failed: "rateLimited",
  backendError: "transient",
  internalError: "transient",
};

/** Google's code first, then the common status classes. */
export function classify(e: ProviderHttpError): ErrorClass {
  return classifyByCode(CODES, e);
}

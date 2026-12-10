import {
  classifyByCode,
  defaultClassify,
  type ErrorClass,
  type ProviderHttpError,
} from "../../shared/classify.js";

/**
 * Vultr's error bodies carry a message (`error`) and no code, so nothing is
 * matched by code. Capacity and quota have no documented reply: their
 * matchers stay empty until Task 19 records one live (field evidence such as
 * `400 "Invalid plan chosen."` falls to `validation`), and the adapter
 * declares `failover: { capacity: false, quota: false }`.
 */
const CODES: Readonly<Record<string, ErrorClass>> = {};

/**
 * - a 5xx whose message says "locked" (field evidence: `500 "…Server is
 *   currently locked"` on a delete) is `busy`, so a delete retries;
 * - 409 is `busy` and 429 `rateLimited` by status;
 * - 401 is `credentials`, including Vultr's API IP allowlist refusal
 *   `401 "Unauthorized IP address"`, whose message is kept as sent so the
 *   README's allowlist note can be matched.
 */
export function classify(e: ProviderHttpError): ErrorClass {
  return classifyByCode(CODES, e, (err) =>
    err.status >= 500 && err.status <= 599 && /locked/i.test(err.message)
      ? "busy"
      : defaultClassify(err),
  );
}

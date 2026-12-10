import {
  classifyByCode,
  type ErrorClass,
  type ProviderHttpError,
} from "../../shared/classify.js";

/**
 * Linode's error bodies are `{ errors: [{ reason, field? }] }`, with no
 * code: classification is by status (`defaultClassify`): 401 (the token)
 * and 403 (its scopes) are `credentials`, 429 `rateLimited`, 404
 * `notFound`, other 4xx `validation`, 5xx `transient`.
 *
 * Linode documents no capacity or quota error, so this table is empty
 * until Task 19 records the real replies and proves a matcher; until then
 * `capacity` and `quota` are never returned and failover stays off
 * (`capabilities.failover`).
 */
const CODES: Readonly<Record<string, ErrorClass>> = {};

/**
 * Recorded live (Task 19, `linode/postShutdownLinodeInstance.busy.json`):
 * an action sent while another runs (a shutdown during a reboot) is a 400
 * whose only reason is exactly "Linode busy.", for about 50 s after a
 * reboot. It is `busy`, so the call is retried.
 */
const BUSY_REASON = "Linode busy.";

export function classify(e: ProviderHttpError): ErrorClass {
  if (e.status === 400 && e.message.trim() === BUSY_REASON) return "busy";
  return classifyByCode(CODES, e);
}

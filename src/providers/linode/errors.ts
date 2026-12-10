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
 * Linode documents no capacity or quota error. Task 19 recorded one
 * capacity reply live (a region restricted for new resources, below), so
 * capacity fails over; quota is unrecorded, never returned, and its
 * failover stays off (`capabilities.failover`).
 */
const CODES: Readonly<Record<string, ErrorClass>> = {};

/**
 * Recorded live (Task 19, `linode/postShutdownLinodeInstance.busy.json`):
 * an action sent while another runs (a shutdown during a reboot) is a 400
 * whose only reason is exactly "Linode busy.", for about 50 s after a
 * reboot. It is `busy`, so the call is retried.
 */
const BUSY_REASON = "Linode busy.";

/**
 * Recorded live (Task 19, `linode/postLinodeInstance.regionRestricted.json`):
 * 400 "Resource creation in this region is currently restricted. Please
 * select another region." (field `region`). `capacity`, so a region create
 * moves to its next candidate.
 */
const REGION_RESTRICTED =
  /^resource creation in this region is currently restricted/i;

export function classify(e: ProviderHttpError): ErrorClass {
  if (e.status === 400 && e.message.trim() === BUSY_REASON) return "busy";
  if (e.status === 400 && REGION_RESTRICTED.test(e.message.trim())) {
    return "capacity";
  }
  return classifyByCode(CODES, e);
}

import {
  classifyByCode,
  defaultClassify,
  type ErrorClass,
  type ProviderHttpError,
} from "../../shared/classify.js";

/**
 * The API's error `id`s that settle the class (`shared/responses/*.yml`:
 * each `id` names its status). Capacity and quota are undocumented (the
 * audit; community reports say 422 "Size is not available in this region"
 * and droplet-limit messages), so they have no matcher until one is proven
 * live (Task 19): such a 422 is `validation`.
 */
const CODES: Record<string, ErrorClass> = {
  unauthorized: "credentials",
  forbidden: "credentials",
  not_found: "notFound",
  too_many_requests: "rateLimited",
};

/**
 * The code of the error a snapshot throws once its action is accepted: the
 * snapshot's image id is known only when it completes, so the create is
 * left ambiguous (status 0, `transient`) for reconciliation by token.
 */
export const SNAPSHOT_PENDING = "snapshot_pending";

/**
 * By code first, then: a 422 whose message mentions a lock is `busy` (a
 * locked droplet fails new actions with 422, per the audit; the exact
 * message is unverified, so the match is the word "lock" or "locked",
 * case-insensitive, never "block", "unlock" or "clock");
 * otherwise the common status classes (401/403 credentials, 404 notFound,
 * 409/423 busy, 429 rateLimited, 0/5xx transient, other 4xx validation).
 */
/**
 * Field evidence (Task 19, `createDroplet.subnetUnavailable.json`): a
 * region's first droplet create on a new account was refused with this
 * message, as `not_found`, and the same create succeeded minutes later. A
 * passing state of DigitalOcean's network, so `transient`: a create it
 * refuses is left ambiguous (`unknown`) for reconciliation, never failed.
 */
const SUBNET_UNAVAILABLE = /^subnet status is not available\.?$/i;

export function classify(e: ProviderHttpError): ErrorClass {
  if (SUBNET_UNAVAILABLE.test(e.message.trim())) return "transient";
  return classifyByCode(CODES, e, (e) =>
    e.status === 422 && /\block(ed)?\b/i.test(e.message)
      ? "busy"
      : defaultClassify(e),
  );
}

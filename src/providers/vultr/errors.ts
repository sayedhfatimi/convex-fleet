import {
  classifyByCode,
  defaultClassify,
  type ErrorClass,
  type ProviderHttpError,
} from "../../shared/classify.js";

/**
 * Vultr's error bodies carry a message (`error`) and no code, so nothing is
 * matched by code. Capacity has one matcher, recorded live in Task 19 (a
 * plan not offered in the region); quota has none yet (field evidence such
 * as `400 "Invalid plan chosen."` falls to `validation`), so the adapter
 * declares `failover: { capacity: true, quota: false }`.
 */
const CODES: Readonly<Record<string, ErrorClass>> = {};

/**
 * Recorded live (Task 19): a reserved IP whose server was deleted is still
 * held as attached for a while (about 90 s, re-verified live), refused
 * with 400 as "IP is already attached to a server" by the attach
 * (`attachReservedIp.alreadyAttached.json`), or as "Floating IPv4 address
 * is already attached to another server" by a create naming it
 * (`createInstance.reservedIpAttached.json`). Release lag: `busy`, so an
 * attach is retried until the old server lets go (an IP truly held by a
 * live server is retried too, until the pool's retries run out).
 */
const IP_STILL_ATTACHED =
  /^(server add failed: )?(floating ipv4 address is already attached to another server|ip is already attached to a server)\.?$/i;

/**
 * Recorded live (Task 19, `createInstance.planUnavailable.json`): 400
 * "Cannot add instance plan is not available in the selected region", a
 * plan offered elsewhere but not here. `capacity`, so a region create
 * moves to its next candidate.
 */
const PLAN_UNAVAILABLE =
  /^(cannot add instance )?plan is not available in the selected region\.?$/i;

/**
 * The recorded messages above first, then:
 * - a 5xx whose message says "locked" (field evidence: `500 "…Server is
 *   currently locked"` on a delete) is `busy`, so a delete retries;
 * - 409 is `busy` and 429 `rateLimited` by status;
 * - 401 is `credentials`, including Vultr's API IP allowlist refusal
 *   `401 "Unauthorized IP address"`, whose message is kept as sent so the
 *   README's allowlist note can be matched.
 */
export function classify(e: ProviderHttpError): ErrorClass {
  if (e.status === 400 && IP_STILL_ATTACHED.test(e.message.trim())) {
    return "busy";
  }
  if (e.status === 400 && PLAN_UNAVAILABLE.test(e.message.trim())) {
    return "capacity";
  }
  return classifyByCode(CODES, e, (err) =>
    err.status >= 500 && err.status <= 599 && /locked/i.test(err.message)
      ? "busy"
      : defaultClassify(err),
  );
}

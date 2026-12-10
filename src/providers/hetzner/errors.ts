import {
  classifyByCode,
  type ErrorClass,
  type ProviderHttpError,
} from "../../shared/classify.js";

/**
 * Hetzner's documented error codes (API reference, "Errors": the error
 * code table, and each operation's own errors), by class. Anything else
 * falls back to the status (`defaultClassify`).
 */
const CODES: Readonly<Record<string, ErrorClass>> = {
  // 412: "not available for order" in that location.
  resource_unavailable: "capacity",
  // 422 "An error during the placement occurred": one of POST /servers'
  // own errors (not in the general table). That it means capacity is
  // unverified (audit): prove in Task 19.
  placement_error: "capacity",
  // 403: "exceeding the maximum quantity of a resource for an account".
  resource_limit_exceeded: "quota",
  unauthorized: "credentials",
  forbidden: "credentials",
  // 403 "Cannot perform operation due to maintenance": passes, so it is
  // not a credentials error.
  maintenance: "transient",
  // 423 "there is already an Action running" (unverified for DELETE).
  locked: "busy",
  // 409 "The resource has changed during the request, please retry."
  conflict: "busy",
  // 422 on DELETE /firewalls/{id}: still applied to a resource, which
  // clears once its servers are deleted.
  resource_in_use: "busy",
  // 422 on DELETE /primary_ips: still assigned. A server being deleted
  // detaches its IPs as it goes, and an unassign is an action that may
  // still run, so this clears with time: busy, retried. An IP on a running
  // server never clears; its delete runs out of retries (deleteStuck)
  // rather than failing outright.
  must_be_unassigned: "busy",
  // 409 on a create: the create path answers it by token; anywhere else
  // retrying does not help.
  uniqueness_error: "validation",
  // 423 "The Action you are trying to start is protected": retrying does
  // not help until someone lifts the protection.
  protected: "validation",
  rate_limit_exceeded: "rateLimited",
  not_found: "notFound",
};

export const classify = (e: ProviderHttpError): ErrorClass =>
  classifyByCode(CODES, e);

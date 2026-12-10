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
  // 422 "error during placement". Not in the reference's table; its
  // meaning is unverified (audit), classed as capacity: prove in Task 19.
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

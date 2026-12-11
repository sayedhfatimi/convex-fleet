import { ProviderCallError } from "../../shared/classify.js";
import { credentialSecrets, MAX_ERROR_MESSAGE } from "../../shared/http.js";
import { scrub } from "../../shared/scrub.js";
import type { AdapterContext } from "../types.js";
import { compute, lastSegment, seg } from "./http.js";

/** A `compute#operation`, as far as the adapter reads one. */
export type Operation = {
  name: string;
  status?: string;
  zone?: string;
  region?: string;
  targetLink?: string;
  targetId?: string;
  httpErrorStatusCode?: number;
  httpErrorMessage?: string;
  error?: { errors?: { code?: string; message?: string }[] };
};

/**
 * The most `wait` calls one operation gets. `wait` returns at `DONE` or
 * after about two minutes, but is best effort: it "may return early or
 * even immediately" (zoneOperations reference), so it is called again
 * until `DONE`, the deadline, or this many calls.
 */
export const MAX_WAITS = 6;

/** The longest an operation is waited on: well inside an action's ten minutes. */
export const WAIT_DEADLINE_MS = 4 * 60_000;

/** One `wait` request may take up to two minutes, and its reply a little more. */
const WAIT_TIMEOUT_MS = 130_000;

/** The code a wait that ran out throws: `transient`, so a create is left ambiguous. */
export const OPERATION_PENDING = "operation_pending";

/** The path of an operation's `wait`, by its scope. */
function waitPath(op: Operation): string {
  const name = seg(op.name, "operation name");
  const zone = lastSegment(op.zone);
  if (zone !== undefined) {
    return `zones/${seg(zone, "zone")}/operations/${name}/wait`;
  }
  const region = lastSegment(op.region);
  if (region !== undefined) {
    return `regions/${seg(region, "region")}/operations/${name}/wait`;
  }
  return `global/operations/${name}/wait`;
}

/**
 * `op` once it is `DONE`. An operation that failed throws a
 * `ProviderCallError` with its first error's code (a capacity refusal, a
 * quota) and its HTTP status (400 where it gives none). A wait that runs
 * out throws a transient error (status 0), so a create stays ambiguous
 * and reconciliation finds it by its token.
 */
export async function settle(
  ctx: AdapterContext,
  op: Operation,
  secrets: string[] = [],
): Promise<Operation> {
  const started = Date.now();
  let current = op;
  for (let waits = 0; current.status !== "DONE"; waits++) {
    if (waits >= MAX_WAITS || Date.now() - started > WAIT_DEADLINE_MS) {
      throw new ProviderCallError({
        status: 0,
        code: OPERATION_PENDING,
        message: `operation ${op.name} was not done when the wait ran out`,
      });
    }
    current = await compute<Operation>(ctx, "POST", waitPath(current), {
      timeoutMs: WAIT_TIMEOUT_MS,
      secrets,
    });
  }
  const first = current.error?.errors?.[0];
  if (current.error !== undefined && current.error !== null) {
    const all = [...credentialSecrets(ctx.credentials), ...secrets];
    const message =
      first?.message ?? current.httpErrorMessage ?? "the operation failed";
    throw new ProviderCallError({
      status: current.httpErrorStatusCode ?? 400,
      ...(first?.code ? { code: scrub(first.code, all) } : {}),
      message: scrub(message, all).slice(0, MAX_ERROR_MESSAGE),
    });
  }
  return current;
}

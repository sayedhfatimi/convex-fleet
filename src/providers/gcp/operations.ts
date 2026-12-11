import {
  isProviderCallError,
  ProviderCallError,
} from "../../shared/classify.js";
import {
  credentialSecrets,
  endpointSecrets,
  MAX_ERROR_MESSAGE,
} from "../../shared/http.js";
import { malformedReply } from "../../shared/paging.js";
import { scrub } from "../../shared/scrub.js";
import type { AdapterContext } from "../types.js";
import { accessFor } from "./auth.js";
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
 * How long one adapter call may wait on its operations, all of them
 * together (a firewall's rule group settles several): well inside an
 * action's ten minutes.
 */
export const WAIT_BUDGET_MS = 4 * 60_000;

/** One `wait` request may take up to two minutes, and its reply a little more. */
const WAIT_TIMEOUT_MS = 130_000;

/**
 * `wait` is best effort and "may return early or even immediately"
 * (zoneOperations reference): a reply sooner than this that isn't `DONE`
 * is followed by a pause, so an overloaded API isn't asked again at once.
 */
const QUICK_MS = 5_000;
const PAUSE_MS = 2_000;

/** The code a wait that ran out throws: `transient`, so a create is left ambiguous. */
export const OPERATION_PENDING = "operation_pending";

/** The code a failed `wait` request throws: also `transient`. */
export const OPERATION_WAIT_FAILED = "operation_wait_failed";

/** Each adapter call's wait deadline, by its context (one per call). */
const deadlines = new WeakMap<AdapterContext, number>();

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

/** Everything a message about this call must not hold. */
async function secretsOf(
  ctx: AdapterContext,
  extra: string[],
): Promise<string[]> {
  const out = [
    ...credentialSecrets(ctx.credentials),
    ...endpointSecrets(ctx.endpoint),
    ...extra,
  ];
  try {
    out.push((await accessFor(ctx)).token);
  } catch {
    // No token to scrub.
  }
  return out;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * `op` once it is `DONE`, waited on within the adapter call's one budget
 * (`WAIT_BUDGET_MS`, from its first wait). An operation that failed throws
 * a `ProviderCallError` with its first error's code (a capacity refusal, a
 * quota) and its HTTP status (400 where it gives none). Once Google has
 * accepted the request, nothing else is a refusal: a wait that runs out,
 * or a `wait` request that fails (a rate limit, an expired token), throws
 * a transient error (status 0), so a create stays ambiguous and
 * reconciliation finds it by its token.
 */
export async function settle(
  ctx: AdapterContext,
  op: Operation,
  secrets: string[] = [],
): Promise<Operation> {
  let deadline = deadlines.get(ctx);
  if (deadline === undefined) {
    deadline = Date.now() + WAIT_BUDGET_MS;
    deadlines.set(ctx, deadline);
  }
  let current = op;
  while (current.status !== "DONE") {
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new ProviderCallError({
        status: 0,
        code: OPERATION_PENDING,
        message: `operation ${op.name} was not done when the wait ran out`,
      });
    }
    const started = Date.now();
    let reply: unknown;
    try {
      reply = await compute<unknown>(ctx, "POST", waitPath(current), {
        timeoutMs: Math.min(WAIT_TIMEOUT_MS, left),
        secrets,
      });
    } catch (e) {
      if (!isProviderCallError(e)) throw e;
      throw new ProviderCallError({
        status: 0,
        code: OPERATION_WAIT_FAILED,
        message: `waiting on operation ${op.name} failed (HTTP ${e.status}${
          e.code ? ` ${e.code}` : ""
        }): ${e.message}`.slice(0, MAX_ERROR_MESSAGE),
      });
    }
    if (
      typeof reply !== "object" ||
      reply === null ||
      Array.isArray(reply) ||
      typeof (reply as Operation).name !== "string"
    ) {
      throw malformedReply(`POST ${waitPath(current)}: not an operation`);
    }
    current = reply as Operation;
    if (current.status !== "DONE" && Date.now() - started < QUICK_MS) {
      await sleep(Math.min(PAUSE_MS, Math.max(0, deadline - Date.now())));
    }
  }
  if (current.error !== undefined && current.error !== null) {
    const first = current.error.errors?.[0];
    const all = await secretsOf(ctx, secrets);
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

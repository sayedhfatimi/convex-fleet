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

/** One adapter call's wait budget: an absolute deadline its operations share. */
export type WaitBudget = { deadline: number };

/**
 * A fresh budget, made by each adapter method that waits. It is never
 * keyed by the context: the component passes one context to every call
 * of an action (the firewalls a server create makes, then the insert), so
 * a per-context budget would leave the insert, whose refusal decides a
 * region's failover, only what the firewalls left.
 */
export function waitBudget(): WaitBudget {
  return { deadline: Date.now() + WAIT_BUDGET_MS };
}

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

/** The code a read before an insert throws when it got no answer: nothing was made. */
export const PREFLIGHT_FAILED = "preflight_failed";

/** The code anything after an accepted insert throws: the resource may exist. */
export const AFTER_ACCEPTED = "after_accepted";

/**
 * A failure once Google has accepted a create: whatever it is (a read
 * refused, a rate limit, a reply that can't be read), the resource may
 * exist, so it is ambiguous (status 0), reconciled by its token.
 */
export function afterAccepted(e: unknown, what: string): ProviderCallError {
  if (isProviderCallError(e) && e.status === 0) return e;
  const detail = isProviderCallError(e)
    ? `HTTP ${e.status}${e.code ? ` ${e.code}` : ""}: ${e.message}`
    : e instanceof Error
      ? e.message
      : String(e);
  return new ProviderCallError({
    status: 0,
    code: AFTER_ACCEPTED,
    message: `${what} was accepted, then: ${detail}`.slice(
      0,
      MAX_ERROR_MESSAGE,
    ),
  });
}

/**
 * A read made before an insert that got no answer (`transient`,
 * `unknown`): nothing was sent, so it is no ambiguous create. It becomes
 * `preflight_failed`, which the classifier calls `rateLimited`, so the
 * component requeues the create rather than waiting on reconciliation.
 * Any other failure (a refusal) stands as it is.
 */
export function beforeInsert(
  e: unknown,
  classOf: (e: ProviderCallError) => string,
): unknown {
  if (!isProviderCallError(e)) return e;
  const cls = classOf(e);
  if (cls !== "transient" && cls !== "unknown") return e;
  return new ProviderCallError({
    status: e.status === 0 ? 503 : e.status,
    code: PREFLIGHT_FAILED,
    message:
      `nothing was made: a read before the insert failed: ${e.message}`.slice(
        0,
        MAX_ERROR_MESSAGE,
      ),
    retryAfter: e.retryAfter ?? 5,
  });
}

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
 * `op` once it is `DONE`, waited on within `budget`: the adapter call's
 * own (`waitBudget`), shared by its operations; a fresh one by default. An operation that failed throws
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
  budget: WaitBudget = waitBudget(),
): Promise<Operation> {
  const { deadline } = budget;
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
    let path: string;
    try {
      path = waitPath(current);
    } catch (e) {
      // An operation reply naming no usable scope or name: the request was
      // accepted, so the outcome is unknown.
      throw afterAccepted(e, `operation ${String(op.name).slice(0, 64)}`);
    }
    let reply: unknown;
    try {
      reply = await compute<unknown>(ctx, "POST", path, {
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
      throw malformedReply(`POST ${path}: not an operation`);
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

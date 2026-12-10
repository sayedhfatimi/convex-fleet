// Follows convex-objects 0.1.2 (src/component/credentials.ts), same author,
// Apache-2.0: the callback's own error never escapes, and every error text
// is scrubbed before it is kept.
import type { FunctionHandle } from "convex/server";
import { ConvexError } from "convex/values";
import {
  accountEndpointProblem,
  testEndpointProblem,
} from "../shared/endpoints.js";
import { MAX_ERROR_MESSAGE } from "../shared/http.js";
import { scrub } from "../shared/scrub.js";
import {
  type CredentialPurpose,
  type FleetConfig,
  FleetError,
  type FleetErrorData,
  type HandleRef,
  type ProviderCredentials,
  simulatedCredentials,
} from "../shared/types.js";
import type { ActionCtx } from "./_generated/server.js";

export { credentialSecrets } from "../shared/http.js";

/** The only error text a failing credentials callback ever leaves behind. */
export const CREDENTIALS_FAILED = "credentials callback failed";

type HandleCtx = Pick<ActionCtx, "runQuery" | "runAction">;

/**
 * Calls one of the app's handles the way the app declared it: a query with
 * `runQuery`, an action with `runAction` (as Workpool calls app actions).
 */
export async function callHandle(
  ctx: HandleCtx,
  ref: HandleRef,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (ref.kind === "action") {
    return await ctx.runAction(ref.handle as FunctionHandle<"action">, args);
  }
  return await ctx.runQuery(ref.handle as FunctionHandle<"query">, args);
}

const isText = (x: unknown): x is string => typeof x === "string" && x !== "";

function isProviderCredentials(x: unknown): x is ProviderCredentials {
  if (typeof x !== "object" || x === null) return false;
  const c = x as Record<string, unknown>;
  if ("token" in c) return isText(c.token);
  return (
    isText(c.accessKeyId) &&
    isText(c.secretAccessKey) &&
    (c.sessionToken === undefined || typeof c.sessionToken === "string")
  );
}

/** What one provider call goes with: its credentials, and the API base URL that replaces the provider's, if any. */
export type Access = { credentials: ProviderCredentials; endpoint?: string };

/**
 * What one provider call for `account` goes with. Every provider call gets
 * its credentials here, and only here is the app's `credentials` handle
 * called.
 *
 * - A simulated account never reaches the handle (so the handle's fleet id
 *   check, too, is only skipped for it): it gets the fixed placeholder of
 *   its provider's credential shape, and its `endpoint`.
 * - A real account gets the handle's answer (`credentials`, called with the
 *   account, the purpose and the config's fleet id), and its
 *   `testEndpoints` entry, if any.
 *
 * The client checks endpoints at construction; they are checked again here,
 * before the handle is asked, so a real credential can't go to a public
 * host even when the client's check was skipped: `VALIDATION`, and the
 * handle isn't called.
 */
export async function forAccount(
  ctx: HandleCtx,
  config: Pick<
    FleetConfig,
    "credentials" | "fleetId" | "accounts" | "testEndpoints"
  >,
  account: string,
  purpose: CredentialPurpose,
): Promise<Access> {
  // An account the config no longer declares (a delete under a later
  // config, say) is a real one with no override of its own.
  const decl = config.accounts.find((a) => a.id === account);
  const problem = decl === undefined ? null : accountEndpointProblem(decl);
  if (problem !== null) {
    throw new FleetError("VALIDATION", `account "${account}": ${problem}`);
  }
  if (decl?.simulated === true && decl.endpoint !== undefined) {
    return {
      credentials: simulatedCredentials(decl.provider),
      endpoint: decl.endpoint,
    };
  }
  const endpoint = config.testEndpoints?.[account];
  if (endpoint !== undefined) {
    const refused = testEndpointProblem(endpoint);
    if (refused !== null) {
      throw new FleetError("VALIDATION", `testEndpoints.${account} ${refused}`);
    }
  }
  const credentials = await fromHandle(ctx, config, account, purpose);
  return endpoint === undefined ? { credentials } : { credentials, endpoint };
}

/**
 * The app's credentials for one provider call, from its `credentials`
 * handle with the declared account and the purpose. Used for that call and
 * never stored. Whatever the handle throws is dropped (its message may carry
 * a secret): `CREDENTIALS` with our own text is all that escapes. `null`, or
 * anything unusable, is `CREDENTIALS` too. Only `forAccount` calls it.
 */
async function fromHandle(
  ctx: HandleCtx,
  config: Pick<FleetConfig, "credentials" | "fleetId">,
  account: string,
  purpose: CredentialPurpose,
): Promise<ProviderCredentials> {
  let result: unknown;
  try {
    result = await callHandle(ctx, config.credentials, {
      account,
      purpose,
      fleetId: config.fleetId,
    });
  } catch {
    throw new FleetError("CREDENTIALS", CREDENTIALS_FAILED);
  }
  if (result === null) {
    throw new FleetError(
      "CREDENTIALS",
      `credentials callback returned none for account "${account}"`,
    );
  }
  if (!isProviderCredentials(result)) {
    throw new FleetError(
      "CREDENTIALS",
      `credentials callback returned no usable credentials for account "${account}"`,
    );
  }
  return result;
}

/** A `FleetError`'s data, also across a function call (a `ConvexError` with a code); else `null`. */
export function fleetErrorData(e: unknown): FleetErrorData | null {
  if (
    e instanceof ConvexError &&
    typeof e.data === "object" &&
    e.data !== null &&
    typeof (e.data as { code?: unknown }).code === "string"
  ) {
    return e.data as FleetErrorData;
  }
  return null;
}

/** Text fit to keep (on a row, in an event, a log or a thrown error): scrubbed, then cut. */
export function clean(text: string, secrets: string[]): string {
  return scrub(text, secrets).slice(0, MAX_ERROR_MESSAGE);
}

/**
 * Any error as `"<what>: <message>"`, scrubbed of `secrets` and cut: a
 * `FleetError`'s code, else `error`.
 */
export function describeError(e: unknown, secrets: string[]): string {
  const data = fleetErrorData(e);
  if (data) return clean(`${data.code}: ${data.message}`, secrets);
  const text = e instanceof Error ? e.message : String(e);
  return clean(`error: ${text}`, secrets);
}

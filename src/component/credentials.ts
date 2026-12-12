// Follows convex-objects 0.1.2 (src/component/credentials.ts), same author,
// Apache-2.0: the callback's own error never escapes, and every error text
// is scrubbed before it is kept.
import type { FunctionHandle } from "convex/server";
import { ConvexError } from "convex/values";
import {
  accountEndpointProblem,
  normalEndpoint,
  testEndpointProblem,
} from "../shared/endpoints.js";
import {
  credentialSecrets,
  endpointSecrets,
  MAX_ERROR_MESSAGE,
} from "../shared/http.js";
import { scrub } from "../shared/scrub.js";
import {
  type AccountDecl,
  type BootScriptArgs,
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

/**
 * Everything an access holds that error text must never keep: its
 * credentials, and its endpoint (a stand-in's URL may carry a secret path).
 */
export function accessSecrets(access: Access): string[] {
  return [
    ...credentialSecrets(access.credentials),
    ...endpointSecrets(access.endpoint),
  ];
}

/** The only error text a failing credentials callback ever leaves behind. */
export const CREDENTIALS_FAILED = "credentials callback failed";

type HandleCtx = Pick<ActionCtx, "runQuery" | "runAction">;

/**
 * Calls one of the app's handles the way the app declared it: a query with
 * `runQuery`, an action with `runAction` (as Workpool calls app actions).
 * Private: the credentials handle is reached only through `forAccount`,
 * the boot script only through `renderBootScript` (`credentials.test.ts`
 * holds every other module to that).
 */
async function callHandle(
  ctx: HandleCtx,
  ref: HandleRef,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (ref.kind === "action") {
    return await ctx.runAction(ref.handle as FunctionHandle<"action">, args);
  }
  return await ctx.runQuery(ref.handle as FunctionHandle<"query">, args);
}

/**
 * The app's `bootScript` handle's answer for one server, unchecked (the
 * caller checks it is text); `undefined` if the config declares none.
 */
export async function renderBootScript(
  ctx: HandleCtx,
  config: Pick<FleetConfig, "bootScript">,
  args: BootScriptArgs,
): Promise<unknown> {
  if (config.bootScript === undefined) return undefined;
  return await callHandle(ctx, config.bootScript, args);
}

const isText = (x: unknown): x is string => typeof x === "string" && x !== "";

/** The secret field each credential shape is told apart by. */
const SHAPE_FIELDS = [
  "token",
  "accessKeyId",
  "serviceAccountKey",
  "accessToken",
] as const;

function isProviderCredentials(x: unknown): x is ProviderCredentials {
  if (typeof x !== "object" || x === null) return false;
  const c = x as Record<string, unknown>;
  // One shape only: an object carrying two shapes' fields could be read
  // as one here and used as the other by an adapter.
  if (SHAPE_FIELDS.filter((f) => f in c).length !== 1) return false;
  if ("token" in c) return isText(c.token);
  // GCP: the key's JSON is parsed by the adapter, not here.
  if ("serviceAccountKey" in c) {
    return (
      isText(c.serviceAccountKey) &&
      (c.projectId === undefined || isText(c.projectId))
    );
  }
  if ("accessToken" in c) return isText(c.accessToken) && isText(c.projectId);
  return (
    isText(c.accessKeyId) &&
    isText(c.secretAccessKey) &&
    (c.sessionToken === undefined || typeof c.sessionToken === "string")
  );
}

/**
 * What one provider call goes with: its credentials, the API base URL that
 * replaces the provider's, if any, and the account's declaration where the
 * config still declares it.
 */
export type Access = {
  credentials: ProviderCredentials;
  endpoint?: string;
  account?: AccountDecl;
};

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
 * handle isn't called. The endpoint returned is the URL as parsed for that
 * check (`normalEndpoint`), so what was checked is what is fetched.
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
      endpoint: normalEndpoint(decl.endpoint),
      account: decl,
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
  return {
    credentials,
    ...(endpoint === undefined ? {} : { endpoint: normalEndpoint(endpoint) }),
    ...(decl === undefined ? {} : { account: decl }),
  };
}

/**
 * The app's credentials for one provider call, from its `credentials`
 * handle with the declared account and the purpose. Used for that call and
 * never stored. Whatever the handle throws is dropped (its message may carry
 * a secret): `CREDENTIALS` with our own text is all that escapes. Anything
 * unusable is `CREDENTIALS` too. `null` says the account has no credentials
 * on this deployment: `NOT_CONFIGURED`, which background work skips quietly
 * where it can. Only `forAccount` calls it.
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
      "NOT_CONFIGURED",
      `account "${account}" has no credentials on this deployment (the credentials handle answered null)`,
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

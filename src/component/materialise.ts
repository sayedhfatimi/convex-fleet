import { v } from "convex/values";
import { assertOwned } from "../providers/guard.js";
import { adapterFor } from "../providers/registry.js";
import type {
  AdapterContext,
  FirewallRules,
  FleetAdapter,
} from "../providers/types.js";
import { RETRY_BEHAVIOR } from "../shared/classify.js";
import { base64url, canonical, sha256Hex } from "../shared/hash.js";
import { newRowToken } from "../shared/tokens.js";
import {
  type FirewallDecl,
  type FleetConfig,
  FleetError,
  MAX_BATCH,
} from "../shared/types.js";
import { vResourceStatus } from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  type ActionCtx,
  internalAction,
  internalMutation,
  type MutationCtx,
} from "./_generated/server.js";
// Import cycle: calls.ts imports this module back. Module load order then
// depends on which module a function call reaches first, so neither may use
// the other's bindings at module top level (in a validator, say): only
// inside functions. (A cycle through resources.ts once had it read
// calls.ts's job validator while calls.ts was still loading, which broke
// every function when the sweep was the first module loaded.)
import {
  CREATING_STUCK_MS,
  createOutcome,
  fresh,
  poolFor,
  requeueDelay,
  runOwned,
} from "./calls.js";
import { accountOf, configByHash, recordConfig } from "./config.js";
import { describeError } from "./credentials.js";
import { emit } from "./events.js";
import { LEASE_MS } from "./leases.js";
import { lacking } from "./pinning.js";

/**
 * Declared firewalls and key sets, materialised where a server needs them:
 * the first create in an account (or, where the provider scopes them to a
 * location, in an account and location) makes the provider object, with a
 * row of its own (`group` = the declared name) written before the call.
 * Later creates there reuse it. Where keys go inline at create, a key set
 * makes no object and no row.
 */

/**
 * A firewall update in flight is not queued again for this long. One the
 * provider refused waits this long, doubling with each refusal up to
 * `UPDATE_BACKOFF_MAX_MS`, before `tick` tries again.
 */
export const UPDATE_GUARD_MS = 5 * 60_000;
export const UPDATE_BACKOFF_MAX_MS = 60 * 60_000;
/**
 * How long after a firewall's last refused rules update its count of
 * refusals in a row is stale: twice the longest backoff, so a rollout
 * still pushing the refused rules (sent again each time its backoff is
 * over) keeps counting.
 */
export const UPDATE_FAILURES_STALE_MS = 2 * UPDATE_BACKOFF_MAX_MS;
/** Refused declarations a firewall row remembers having reported (`reportedDeclHashes`). */
export const REPORTED_MAX = 10;
/** Rows read per declared object (newest first); history past this is not looked at. */
const GROUP_SCAN = 50;

const vJob = { rowId: v.id("resources"), configHash: v.string() };

// ---------------------------------------------------------------------------
// Hashes
// ---------------------------------------------------------------------------

/** A firewall declaration's rules, as the provider takes them. */
export function rulesOf(decl: FirewallDecl): FirewallRules {
  return decl.outbound === undefined
    ? { inbound: decl.inbound }
    : { inbound: decl.inbound, outbound: decl.outbound };
}

/** What a firewall row's `declHash` holds: the hash of its declared rules. */
export function firewallHash(decl: FirewallDecl): Promise<string> {
  return sha256Hex(canonical(rulesOf(decl)));
}

/** A key object's provider name: its set's name and its key's hash. */
export function keyName(set: string, hash: string): string {
  return `${set}-${hash.slice(0, 8)}`;
}

/** A key row's `declHash`: the hash of its public key, which names the row within its set. */
export function keyHash(publicKey: string): Promise<string> {
  return sha256Hex(publicKey.trim());
}

// ---------------------------------------------------------------------------
// Claiming a declared object's row
// ---------------------------------------------------------------------------

const vDeclaredKind = v.union(v.literal("firewall"), v.literal("sshKey"));

/**
 * The live row of a declared object in an account (and location, where it
 * is scoped to one), made under this config's fleet id, never an adopted
 * one; for a key, the one
 * holding that key (`sameDecl`). `created`: ready, with its provider id.
 * Otherwise a create (or a delete) is in flight or unresolved: wait. None:
 * the caller makes it, and this inserts its row first, already `creating`
 * (so a create action that dies leaves a row `tick` resolves).
 */
export const claim = internalMutation({
  args: {
    configHash: v.string(),
    kind: vDeclaredKind,
    group: v.string(),
    account: v.string(),
    location: v.optional(v.string()),
    declHash: v.string(),
    sameDecl: v.boolean(),
    name: v.string(),
  },
  returns: v.union(
    v.object({
      status: v.literal("ready"),
      rowId: v.id("resources"),
      providerId: v.string(),
    }),
    v.object({ status: v.literal("wait"), rowStatus: vResourceStatus }),
    v.object({
      status: v.literal("claimed"),
      rowId: v.id("resources"),
      token: v.string(),
    }),
  ),
  handler: async (ctx, a) => {
    const config = await configByHash(ctx, a.configHash);
    if (config === null) throw new Error(`no config ${a.configHash}`);
    const account = accountOf(config, a.account);
    const rows = await ctx.db
      .query("resources")
      .withIndex("by_group", (q) =>
        q
          .eq("kind", a.kind)
          .eq("group", a.group)
          .eq("account", a.account)
          .eq("location", a.location),
      )
      .order("desc")
      .take(GROUP_SCAN);
    // An adopted row is never a declaration's: its rules are the owner's.
    const live = rows.find(
      (r) =>
        r.status !== "deleted" &&
        r.status !== "failed" &&
        !r.adopted &&
        r.fleetId === config.fleetId &&
        (!a.sameDecl || r.declHash === a.declHash),
    );
    if (live?.status === "created" && live.providerId !== undefined) {
      return {
        status: "ready" as const,
        rowId: live._id,
        providerId: live.providerId,
      };
    }
    if (live) return { status: "wait" as const, rowStatus: live.status };
    const token = newRowToken();
    const now = Date.now();
    const rowId = await ctx.db.insert("resources", {
      kind: a.kind,
      account: account.id,
      provider: account.provider,
      configHash: config.hash,
      ...(a.location === undefined ? {} : { location: a.location }),
      fleetId: config.fleetId,
      token,
      name: a.name,
      group: a.group,
      declHash: a.declHash,
      status: "creating",
      desired: { present: true },
      protected: false,
      adopted: false,
      createdAt: now,
      madeAt: now,
      startedAt: now,
      nextCheckAt: now + CREATING_STUCK_MS,
    });
    return { status: "claimed" as const, rowId, token };
  },
});

// ---------------------------------------------------------------------------
// ensure: the provider ids a create needs, made on first need
// ---------------------------------------------------------------------------

/** What `ensure` works with: the create action's context, config, adapter and call context. */
export type Env = {
  ctx: ActionCtx;
  config: FleetConfig;
  adapter: FleetAdapter;
  actx: AdapterContext;
  secrets: string[];
};

/**
 * `ready`: the provider ids (and inline key texts) to pass at create, and
 * the rows they live in. `wait`: another create is making one, or its
 * outcome is unknown until reconciliation finds it. `failed`: it can't be
 * made (scrubbed reason).
 */
export type Ensured =
  | {
      kind: "ready";
      providerIds: string[];
      inline: string[];
      rows: Id<"resources">[];
    }
  | { kind: "wait"; reason: string }
  | { kind: "failed"; reason: string };

type One =
  | { kind: "ready"; providerId: string; rowId: Id<"resources"> }
  | { kind: "wait"; reason: string }
  | { kind: "failed"; reason: string };

/**
 * A declared firewall (`firewall`) or key set (`sshKey`) by name, in an
 * account and the create's location: the provider objects, made on first
 * need. Where it lives is the adapter's `scope` (per account, or per
 * account and location); where keys go inline, the key texts.
 */
export async function ensure(
  env: Env,
  kind: "firewall" | "sshKey",
  declName: string,
  account: string,
  location: string,
): Promise<Ensured> {
  const { adapter, config, actx } = env;
  const caps = adapter.capabilities;
  if (kind === "firewall") {
    const decl = config.firewalls?.find((f) => f.name === declName);
    if (!decl) return failed(`no firewall "${declName}" is declared`);
    const group = adapter.firewalls;
    if (!caps.firewalls || !group) {
      return failed("CAPABILITY: this provider has no firewalls");
    }
    const where = caps.scope.firewall === "location" ? location : undefined;
    const one = await materialiseOne(
      env,
      {
        kind,
        group: declName,
        account,
        ...(where === undefined ? {} : { location: where }),
        declHash: await firewallHash(decl),
        sameDecl: false,
        name: declName,
      },
      (token) =>
        group.create(actx, {
          name: declName,
          ...(where === undefined ? {} : { location: where }),
          ...rulesOf(decl),
          fleetId: config.fleetId,
          token,
        }),
    );
    return one.kind === "ready"
      ? {
          kind: "ready",
          providerIds: [one.providerId],
          inline: [],
          rows: [one.rowId],
        }
      : one;
  }

  const decl = config.keySets?.find((k) => k.name === declName);
  if (!decl) return failed(`no key set "${declName}" is declared`);
  if (caps.sshKeys === "inline") {
    return {
      kind: "ready",
      providerIds: [],
      inline: decl.publicKeys,
      rows: [],
    };
  }
  const group = adapter.sshKeys;
  if (caps.sshKeys !== "object" || !group) {
    return failed("CAPABILITY: this provider has no SSH keys");
  }
  const where = caps.scope.sshKey === "location" ? location : undefined;
  const out: Ensured = { kind: "ready", providerIds: [], inline: [], rows: [] };
  for (const publicKey of decl.publicKeys) {
    const hash = await keyHash(publicKey);
    const name = keyName(declName, hash);
    const one = await materialiseOne(
      env,
      {
        kind,
        group: declName,
        account,
        ...(where === undefined ? {} : { location: where }),
        declHash: hash,
        sameDecl: true,
        name,
      },
      (token) =>
        group.create(actx, {
          name,
          publicKey,
          ...(where === undefined ? {} : { location: where }),
          fleetId: config.fleetId,
          token,
        }),
    );
    if (one.kind !== "ready") return one;
    out.providerIds.push(one.providerId);
    out.rows.push(one.rowId);
  }
  return out;
}

const failed = (reason: string) => ({ kind: "failed" as const, reason });

/** Claims a declared object's row and, if this call claimed it, makes it. */
async function materialiseOne(
  env: Env,
  spec: {
    kind: "firewall" | "sshKey";
    group: string;
    account: string;
    location?: string;
    declHash: string;
    sameDecl: boolean;
    name: string;
  },
  make: (token: string) => Promise<{ providerId: string }>,
): Promise<One> {
  const { ctx, config, adapter, secrets } = env;
  const what = `${spec.kind === "firewall" ? "firewall" : "key set"} "${spec.group}"`;
  const claimed = await ctx.runMutation(internal.materialise.claim, {
    configHash: config.hash,
    ...spec,
  });
  if (claimed.status === "ready") {
    return {
      kind: "ready",
      providerId: claimed.providerId,
      rowId: claimed.rowId,
    };
  }
  if (claimed.status === "wait") {
    return { kind: "wait", reason: `the ${what} is ${claimed.rowStatus}` };
  }
  const job = { rowId: claimed.rowId, configHash: config.hash };
  let made: { providerId: string };
  try {
    made = await make(claimed.token);
  } catch (e) {
    const outcome = createOutcome(e, adapter, secrets);
    if ("ambiguous" in outcome) {
      await ctx.runMutation(internal.resources.markAmbiguous, {
        ...job,
        reason: outcome.ambiguous,
      });
      return { kind: "wait", reason: `the ${what}'s create is unknown` };
    }
    await ctx.runMutation(internal.resources.markFailed, {
      ...job,
      reason: outcome.failed,
    });
    return failed(`${what}: ${outcome.failed}`);
  }
  try {
    await ctx.runMutation(internal.resources.markCreated, {
      ...job,
      providerId: made.providerId,
      state: "present",
    });
  } catch (e) {
    await ctx.runMutation(internal.resources.markAmbiguous, {
      ...job,
      reason: describeError(e, secrets),
    });
    return { kind: "wait", reason: `the ${what}'s create is unknown` };
  }
  return { kind: "ready", providerId: made.providerId, rowId: claimed.rowId };
}

// ---------------------------------------------------------------------------
// Keeping materialised firewalls to their declaration
// ---------------------------------------------------------------------------

/**
 * Records the config the app passed (`recordConfig`), then queues a rules
 * update for each of its declared firewalls' materialised rows whose
 * `declHash` differs from the declaration's (`toDeclaration`).
 */
export async function record(
  ctx: MutationCtx,
  config: FleetConfig,
): Promise<void> {
  await recordConfig(ctx, config);
  await syncFirewalls(ctx, config);
}

async function syncFirewalls(
  ctx: MutationCtx,
  config: FleetConfig,
): Promise<void> {
  const hashes = new Map<string, string>();
  for (const decl of config.firewalls ?? []) {
    hashes.set(decl.name, await firewallHash(decl));
  }
  if (hashes.size === 0) return;
  for (const account of config.accounts) {
    // Live rows only: a group's failed and deleted history is never read.
    const rows = await ctx.db
      .query("resources")
      .withIndex("by_account_kind_status", (q) =>
        q
          .eq("account", account.id)
          .eq("kind", "firewall")
          .eq("status", "created"),
      )
      .take(MAX_BATCH);
    if (rows.length === MAX_BATCH) {
      console.warn(
        `[convex-fleet] account ${account.id} has ${MAX_BATCH} or more firewalls; only the first ${MAX_BATCH} were checked against their declarations`,
      );
    }
    for (const row of rows) {
      const decl = config.firewalls?.find((f) => f.name === row.group);
      const hash = row.group === undefined ? undefined : hashes.get(row.group);
      if (
        decl !== undefined &&
        hash !== undefined &&
        !row.adopted &&
        row.fleetId === config.fleetId
      ) {
        await toDeclaration(ctx, row, config, decl, hash, false);
      }
    }
  }
}

/**
 * Brings a firewall row (this fleet's, not adopted) to its declaration
 * (`hash`, its `firewallHash`). Already there: nothing to send, and what
 * a refused update left is shed (`shedRefusals`). A declaration its provider can never take
 * (`lacking`) is not sent (`refuseForGood`). The first time, the row is
 * marked refused (`refusedDeclHash`), the reason goes on `failure`, any
 * recheck is dropped and `updateRefused` is raised (once per declaration,
 * `reportedDeclHashes`). While another declaration's refused update is
 * backing off, first time or again, the row keeps that update's reason,
 * recheck and count (only the report is recorded), so `tick` comes back
 * to the row. Else the update is queued (`enqueueUpdate`). Only here, under the
 * config the app is pushing, is a refusal reported.
 */
async function toDeclaration(
  ctx: MutationCtx,
  row: Doc<"resources">,
  config: FleetConfig,
  decl: FirewallDecl,
  hash: string,
  force: boolean,
): Promise<"current" | "refused" | "queued"> {
  if (row.declHash === hash) {
    if (leftByCapability(row)) {
      // 0.1.2's retrying of rules since declared away: nothing is due.
      await ctx.db.patch(row._id, {
        refusedDeclHash: undefined,
        failure: undefined,
        updateFailure: undefined,
        readFailure: undefined,
        updateFailures: undefined,
        updateFailedAt: undefined,
        nextCheckAt: undefined,
        reportedDeclHashes: [],
      });
    } else {
      await shedRefusals(ctx, row);
    }
    return "current";
  }
  const reason = impossible(row, decl);
  if (reason !== null) {
    await refuseForGood(ctx, row, config, hash, reason);
    return "refused";
  }
  if (row.refusedDeclHash !== undefined) {
    // The refused declaration is gone; `failure` clears once this lands.
    await ctx.db.patch(row._id, { refusedDeclHash: undefined });
  }
  if (leftByCapability(row)) {
    // Its backoff is 0.1.2's retrying of rules this provider can never
    // take: it doesn't hold rules it can. Passed over once (the marker),
    // so a refusal of these backs off like any other.
    await ctx.db.patch(row._id, {
      updateFailures: undefined,
      reportedDeclHashes: [],
    });
    force = true;
  }
  await enqueueUpdate(ctx, row, config.hash, force);
  return "queued";
}

/**
 * A firewall row whose rules are the ones declared: what a refused update
 * of other rules left on it goes, but only what an update wrote
 * (`updateFailure`), never a failure another path wrote since (a refused
 * delete's `FOREIGN`, say), nor an update's own `FOREIGN` (the firewall
 * isn't this fleet's, whatever is declared). A refusal for good
 * (`refusedDeclHash`) is unmarked, as its rules are no longer pushed. A
 * reason backing off stays until it is due, under a mark or not: another
 * app version may still push those rules in a rollout. Its count of
 * refusals in a row (`updateFailures`) stays while it may still grow, so
 * that version's sends keep backing off up to the hour, and goes once no
 * refusal has come for `UPDATE_FAILURES_STALE_MS`. A `failure` 0.3.0
 * wrote can't be told from another path's, so it stays until an update
 * lands or is refused; its count gets a time here, so it goes later.
 * `tick`'s recheck drops the row's `nextCheckAt` (`recheckFirewall`).
 */
async function shedRefusals(
  ctx: MutationCtx,
  row: Doc<"resources">,
): Promise<void> {
  const patch: Partial<Doc<"resources">> = {};
  // An update's own ownership refusal says the firewall isn't this
  // fleet's, whatever rules are declared: it stays.
  const shed =
    row.failure !== undefined &&
    row.failure === row.updateFailure &&
    !row.failure.startsWith("FOREIGN:") &&
    !backingOff(row);
  // Marked before 0.3.1, a refusal for good wrote its CAPABILITY reason
  // with no `updateFailure`.
  const legacy =
    row.refusedDeclHash !== undefined &&
    row.updateFailure === undefined &&
    row.failure?.startsWith("CAPABILITY:") === true &&
    !backingOff(row);
  if (row.refusedDeclHash !== undefined) patch.refusedDeclHash = undefined;
  if (shed || legacy) {
    patch.failure = undefined;
    patch.updateFailure = undefined;
    patch.readFailure = undefined;
  }
  if (staleFailures(row)) {
    patch.updateFailures = undefined;
    patch.updateFailedAt = undefined;
  } else if (
    row.updateFailures !== undefined &&
    row.updateFailedAt === undefined &&
    !backingOff(row)
  ) {
    // A count 0.3.0 left, with no time: its stale clock starts now.
    patch.updateFailedAt = Date.now();
  }
  if (Object.keys(patch).length > 0) await ctx.db.patch(row._id, patch);
}

/** Whether a firewall row's refused update is backing off, not yet due. */
function backingOff(row: Doc<"resources">): boolean {
  return (
    row.updateFailures !== undefined && (row.nextCheckAt ?? 0) > Date.now()
  );
}

/**
 * Whether a firewall row's count of refused updates in a row is stale: no
 * refusal for `UPDATE_FAILURES_STALE_MS`, and none backing off. A count
 * written before 0.3.1 (no `updateFailedAt`) is not stale until
 * `shedRefusals` has given it a time.
 */
function staleFailures(row: Doc<"resources">): boolean {
  return refusedLongAgo(row) && !backingOff(row);
}

/**
 * Whether a firewall row's last refused update was more than
 * `UPDATE_FAILURES_STALE_MS` ago (never, for a count written before 0.3.1,
 * with no `updateFailedAt`): a refusal now is not one more in a row.
 */
function refusedLongAgo(row: Doc<"resources">): boolean {
  return (
    row.updateFailures !== undefined &&
    row.updateFailedAt !== undefined &&
    Date.now() - row.updateFailedAt >= UPDATE_FAILURES_STALE_MS
  );
}

/**
 * Whether a firewall row is backing off a capability refusal that no 0.2
 * version has handled (`reportedDeclHashes` unset), as 0.1.2 left one: it
 * retried a declaration its provider could never take. It can't tell that
 * from a 0.2 `updateFailed` whose reason is a `CAPABILITY` error an adapter
 * threw at run time (`describeError` formats both alike). That costs at
 * most one reset backoff and one extra send per row: the marker the
 * callers set (`reportedDeclHashes: []`) stops it after that.
 */
function leftByCapability(row: Doc<"resources">): boolean {
  return (
    row.reportedDeclHashes === undefined &&
    row.updateFailures !== undefined &&
    row.failure?.startsWith("CAPABILITY:") === true
  );
}

/**
 * Why a firewall row's provider can never take a declaration's rules (it
 * lacks a capability the declaration needs), or `null` when it can.
 */
function impossible(row: Doc<"resources">, decl: FirewallDecl): string | null {
  const lack = lacking(adapterFor(row.provider).capabilities, {
    firewalls: [decl],
  });
  if (lack === null) return null;
  const named = lack.reason.endsWith(lack.capability)
    ? ""
    : ` (${lack.capability})`;
  return `CAPABILITY: this provider ${lack.reason}${named}, so firewall "${decl.name}" keeps its rules until its declaration changes`;
}

/**
 * Stops a firewall's rules update that can never succeed: the reason on
 * `failure`, and the first time this declaration (`hash`) is refused,
 * `updateRefused` and no recheck by `tick`. While another declaration's
 * refused update is backing off (as when two app versions tick in a
 * rollout), first refusal or not, its recheck, backoff and count are left
 * as they are, so its next refusal is one more in a row, and when due
 * `recheckFirewall` handles it under whichever declaration is then pushed.
 * Until that backoff is over, the row is not marked refused and `failure`
 * keeps the reason that update was refused. Refused again, the
 * declaration is not reported.
 */
async function refuseForGood(
  ctx: MutationCtx,
  row: Doc<"resources">,
  config: FleetConfig,
  hash: string,
  reason: string,
): Promise<void> {
  const reported = row.reportedDeclHashes ?? [];
  if (reported.includes(hash)) {
    // Another declaration's refused update is backing off: the row keeps
    // that reason until it is due (and is not marked refused, so should
    // that update land, nothing stale is left on it).
    if (backingOff(row)) return;
    if (row.refusedDeclHash !== hash || row.failure !== reason) {
      await ctx.db.patch(row._id, {
        refusedDeclHash: hash,
        failure: reason,
        updateFailure: reason,
        readFailure: undefined,
      });
    }
    return;
  }
  // The first refusal of this declaration: reported now. Another
  // declaration's refused update backing off is left as on a later
  // refusal (in a rollout the other app version still pushes those
  // rules); only the report is recorded. Otherwise the row is marked and
  // its recheck goes, but a count of refusals in a row stays until it is
  // stale (`UPDATE_FAILURES_STALE_MS`), as everywhere else, so that
  // version's next refusal is still one more in a row. A backoff 0.1.2
  // left is this refusal's own (it retried rules the provider can never
  // take), so its count goes too.
  const reportedNow = [...reported, hash].slice(-REPORTED_MAX);
  const own = leftByCapability(row);
  if (backingOff(row) && !own) {
    await ctx.db.patch(row._id, { reportedDeclHashes: reportedNow });
  } else {
    await ctx.db.patch(row._id, {
      refusedDeclHash: hash,
      failure: reason,
      updateFailure: reason,
      readFailure: undefined,
      nextCheckAt: undefined,
      ...(own || refusedLongAgo(row)
        ? { updateFailures: undefined, updateFailedAt: undefined }
        : {}),
      reportedDeclHashes: reportedNow,
    });
  }
  console.warn(
    `[convex-fleet] the rules update of firewall ${row._id} is not sent: ${reason}`,
  );
  await emit(ctx, config, { type: "updateRefused", id: row._id, reason });
}

/**
 * Queues a firewall row's rules update under `configHash`, unless one was
 * queued within `UPDATE_GUARD_MS`. The guard is the row's `nextCheckAt`:
 * an update that never lands is queued again by `reconcile.tick`.
 */
export async function enqueueUpdate(
  ctx: MutationCtx,
  row: Doc<"resources">,
  configHash: string,
  force = false,
): Promise<void> {
  const now = Date.now();
  if (!force && (row.nextCheckAt ?? 0) > now) return;
  await ctx.db.patch(row._id, { nextCheckAt: now + UPDATE_GUARD_MS });
  await poolFor(row.provider).enqueueAction(
    ctx,
    internal.materialise.update,
    { rowId: row._id, configHash },
    { retry: RETRY_BEHAVIOR.delete },
  );
}

/**
 * A firewall row `tick` found due (an update that never landed): updated
 * again if it is this fleet's, not adopted, and its rules still differ
 * from the declaration's, unless its provider can never take them
 * (`toDeclaration`); otherwise nothing is due.
 */
export async function recheckFirewall(
  ctx: MutationCtx,
  row: Doc<"resources">,
  config: FleetConfig,
): Promise<void> {
  const decl = config.firewalls?.find((f) => f.name === row.group);
  if (
    decl !== undefined &&
    !row.adopted &&
    row.fleetId === config.fleetId &&
    (await toDeclaration(
      ctx,
      row,
      config,
      decl,
      await firewallHash(decl),
      true,
    )) === "queued"
  ) {
    return;
  }
  await ctx.db.patch(row._id, { nextCheckAt: undefined });
}

/** The longest an update waiting on another's hold waits before looking again. */
export const UPDATE_BUSY_WAIT_MS = 30_000;

/**
 * How long an update waits on a hold until `until`: what is left of it,
 * at least `requeueDelay()` and at most `UPDATE_BUSY_WAIT_MS` (a live
 * holder lets go within seconds, a dead one only at `until`).
 */
export function busyWait(until: number): number {
  return Math.min(
    UPDATE_BUSY_WAIT_MS,
    Math.max(requeueDelay(), until - Date.now()),
  );
}

/**
 * Takes a firewall row for one rules update's call (`updateLease`), so no
 * other update's call is in flight beside it: two in flight could land at
 * the provider in one order and be recorded in the other, leaving the row
 * naming rules the provider doesn't hold. `busyUntil` while another
 * update holds it (the job queues itself again), `gone` once the row isn't
 * `created`. A lease past its `until` (its action died) is taken over.
 */
export const beginUpdate = internalMutation({
  args: { ...vJob, holder: v.string() },
  returns: v.union(
    v.literal("held"),
    v.literal("gone"),
    v.object({ busyUntil: v.number() }),
  ),
  handler: async (ctx, { rowId, holder }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "created") return "gone";
    const now = Date.now();
    const lease = row.updateLease;
    if (lease !== undefined && lease.holder !== holder && lease.until > now) {
      return { busyUntil: lease.until };
    }
    await ctx.db.patch(rowId, {
      updateLease: { holder, until: now + LEASE_MS },
    });
    return "held";
  },
});

/** Expired update leases one `tick` clears at most; the rest go on later ticks. */
export const EXPIRED_LEASE_BATCH = 100;

/**
 * Clears update leases past their `until`, at most `EXPIRED_LEASE_BATCH`,
 * whatever the row's status or declaration: one left by an update whose
 * action died (between `beginUpdate` and giving it back) otherwise stays
 * until a later update of that firewall, and for good on a row none
 * reaches. Its holder is past an action's time limit, so it records
 * nothing (`setDeclHash`) whether the lease is cleared or taken over. A
 * live lease is left to its update.
 */
export async function clearExpiredUpdateLeases(
  ctx: MutationCtx,
  now: number,
): Promise<void> {
  const expired = await ctx.db
    .query("resources")
    .withIndex("by_update_lease", (q) =>
      q.gte("updateLease.until", 0).lte("updateLease.until", now),
    )
    .take(EXPIRED_LEASE_BATCH);
  for (const row of expired) {
    await ctx.db.patch(row._id, { updateLease: undefined });
  }
}

/** Gives a rules update's hold on its row back, its call refused or lost. */
export const endUpdate = internalMutation({
  args: { ...vJob, holder: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, holder }) => {
    const row = await ctx.db.get(rowId);
    if (row?.updateLease?.holder === holder) {
      await ctx.db.patch(rowId, { updateLease: undefined });
    }
    return null;
  },
});

/**
 * The rules a firewall row now carries: its `declHash`, written by the
 * update that holds the row (`beginUpdate`), which gives it back. One
 * whose hold was taken over (it outlived its lease) records nothing: the
 * update that took it records its own rules. A refusal for good of a
 * later declaration (an update that landed after it was refused) stays
 * on the row.
 */
export const setDeclHash = internalMutation({
  args: { ...vJob, declHash: v.string(), holder: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, declHash, holder }) => {
    const row = await ctx.db.get(rowId);
    if (row === null || row.updateLease?.holder !== holder) return null;
    const refused =
      row.refusedDeclHash !== undefined && row.refusedDeclHash !== declHash;
    await ctx.db.patch(rowId, {
      declHash,
      updateLease: undefined,
      nextCheckAt: undefined,
      updateFailures: undefined,
      updateFailedAt: undefined,
      ...(refused
        ? {}
        : {
            failure: undefined,
            updateFailure: undefined,
            readFailure: undefined,
            refusedDeclHash: undefined,
          }),
    });
    return null;
  },
});

/**
 * A rules update the provider (or the credentials, or the ownership check)
 * refused: the reason on the row's `failure` (and `updateFailure`, which
 * marks it as an update's), and `tick` tries again after
 * `UPDATE_GUARD_MS`, doubled with each refusal in a row, at most
 * `UPDATE_BACKOFF_MAX_MS`. A refusal more than `UPDATE_FAILURES_STALE_MS`
 * after the last one starts the count again.
 */
export const updateFailed = internalMutation({
  args: { ...vJob, reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { rowId, reason }) => {
    const row = await ctx.db.get(rowId);
    if (row?.status !== "created") return null;
    const now = Date.now();
    // The update's own guard (`enqueueUpdate`) is set: only the time of
    // the last refusal says whether this one is in a row.
    const failures = (refusedLongAgo(row) ? 0 : (row.updateFailures ?? 0)) + 1;
    const wait = Math.min(
      UPDATE_BACKOFF_MAX_MS,
      UPDATE_GUARD_MS * 2 ** (failures - 1),
    );
    await ctx.db.patch(rowId, {
      failure: reason,
      updateFailure: reason,
      readFailure: undefined,
      updateFailures: failures,
      updateFailedAt: now,
      nextCheckAt: now + wait,
    });
    console.warn(
      `[convex-fleet] the rules update of firewall ${rowId} was refused (${failures} in a row): ${reason}`,
    );
    return null;
  },
});

/**
 * Applies the declared rules (of the config the job carries) to a
 * materialised firewall, after checking it is this deployment's. Nothing to
 * do when its `declHash` already matches, the firewall is no longer
 * declared, or it is adopted (an adopted firewall's rules are the owner's).
 * Rules its provider can never take are not sent, and nothing is written:
 * the job (queued before its declaration was checked, as by a resolve, or
 * by 0.1.2) may carry a config the app no longer pushes, and the row's
 * recheck may be another update's guard or backoff. When it falls due,
 * `tick` handles the row under the declaration then pushed
 * (`toDeclaration`), refusing and reporting it there if it still can't be
 * taken. A refusal is noted on the row (`updateFailed`), and `tick` tries
 * again.
 */
export const update = internalAction({
  args: vJob,
  returns: v.null(),
  handler: async (ctx, job) => {
    const loaded = await ctx.runQuery(internal.resources.load, job);
    if (loaded === null) return null;
    const { row, config } = loaded;
    const providerId = row.providerId;
    // An adopted firewall's rules are never rewritten.
    if (
      row.kind !== "firewall" ||
      row.status !== "created" ||
      row.adopted ||
      providerId === undefined
    ) {
      return null;
    }
    const decl = config.firewalls?.find((f) => f.name === row.group);
    if (!decl) return null;
    const declHash = await firewallHash(decl);
    if (row.declHash === declHash) return null;
    const adapter = adapterFor(row.provider);
    const group = adapter.firewalls;
    if (!group) return null;
    if (impossible(row, decl) !== null) return null;
    const requeue = (runAfter: number) =>
      poolFor(row.provider).enqueueAction(
        ctx,
        internal.materialise.update,
        job,
        { retry: RETRY_BEHAVIOR.delete, runAfter },
      );
    await runOwned(
      ctx,
      config,
      row,
      {
        purpose: "create",
        op: "delete",
        requeue,
        onFailure: (reason) =>
          ctx.runMutation(internal.materialise.updateFailed, {
            ...job,
            reason,
          }),
      },
      async (actx) => {
        // One update at a time per firewall, its read and its call: what
        // lands last is what is recorded last. Taken before any provider
        // call, so an update waiting on another (or on a dead action's
        // hold) calls the provider nothing while it waits.
        const holder = `${row._id}:${base64url(crypto.getRandomValues(new Uint8Array(9)))}`;
        const begun = await ctx.runMutation(internal.materialise.beginUpdate, {
          ...job,
          holder,
        });
        if (begun === "gone") return;
        if (begun !== "held") {
          await requeue(busyWait(begun.busyUntil));
          return;
        }
        try {
          const found = await group.get(actx, providerId, row.location);
          if (found === null) {
            // Within the consistency window this is only early; either way
            // `tick` tries again.
            throw new FleetError(
              "NOT_FOUND",
              fresh(row)
                ? "the provider does not list the firewall yet, just after making it"
                : "the firewall is gone at the provider",
            );
          }
          assertOwned(
            adapter,
            "firewall",
            found,
            { fleetId: config.fleetId, rowFleetId: row.fleetId },
            "updated",
          );
          await group.update(actx, providerId, rulesOf(decl), row.location);
        } catch (e) {
          await ctx.runMutation(internal.materialise.endUpdate, {
            ...job,
            holder,
          });
          throw e;
        }
        await ctx.runMutation(internal.materialise.setDeclHash, {
          ...job,
          declHash,
          holder,
        });
      },
    );
    return null;
  },
});

/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type BootCall,
  resetScript,
  SCRIPT_MARKER,
  script,
  TEST_TOKEN,
} from "../../test/app/script.js";
import {
  BOOT_URL_BASE,
  COMPONENT_PATHS,
  credentialsAction,
  MINUTE,
  NOW,
  POOLS,
  SECOND,
  setup,
} from "../../test/harness.js";
import { FAKE_ERRORS } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import { ProviderCallError } from "../shared/classify.js";
import { internal } from "./_generated/api.js";
import schema from "./schema.js";

// Each test drives a whole pool through fake time; on a loaded machine
// that can take longer than the 5 s default.
vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetAdapters();
});

/** Workpool's tables, and its batch worker's. */
const WORKPOOL_TABLES = [
  "globals",
  "internalState",
  "work",
  "pendingStart",
  "pendingCompletion",
  "pendingCancelation",
  "deadLetter",
  "payload",
];
const BATCH_WORKER_TABLES = ["workers", "workerState"];

/** Silences and records every console line. */
function captureLogs(): string[] {
  const lines: string[] = [];
  const show = (x: unknown) =>
    x instanceof Error
      ? `${x.message} ${x.stack ?? ""} ${JSON.stringify((x as { data?: unknown }).data ?? null)}`
      : typeof x === "string"
        ? x
        : JSON.stringify(x);
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(show).join(" "));
    });
  }
  return lines;
}

const callsOf = (fake: { calls: { method: string }[] }, method: string) =>
  fake.calls.filter((c) => c.method === method);

describe("create", () => {
  test("get and list return a server's key set names, absent when its create named none", async () => {
    const s = setup({
      options: {
        keySets: [
          {
            name: "ops",
            publicKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIkeyA ops@a"],
          },
          {
            name: "ci",
            publicKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIkeyB ci@b"],
          },
        ],
      },
    });
    const withKeys = await s.created({ keySets: ["ops", "ci"] });
    const without = await s.created({ name: "web-2" });
    const got = await s.t.run((ctx) => s.fleet.get(ctx, withKeys));
    expect(got?.keySetNames).toEqual(["ops", "ci"]);
    const bare = await s.t.run((ctx) => s.fleet.get(ctx, without));
    expect(bare).not.toHaveProperty("keySetNames");
    const listed = await s.t.run((ctx) =>
      s.fleet.list(ctx, {
        kind: "server",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(
      Object.fromEntries(listed.page.map((r) => [r.id, r.keySetNames])),
    ).toEqual({ [withKeys]: ["ops", "ci"], [without]: undefined });
  });

  test("create writes the row before the provider call", async () => {
    const { fake, inComponent, create, settle, row, fleet, t } = setup();
    const seen: Record<string, unknown>[] = [];
    fake.onCall = async (call) => {
      if (call.method !== "servers.create") return;
      const { token } = call.args[0] as { token: string };
      const all = await inComponent((ctx) =>
        ctx.db.query("resources").collect(),
      );
      seen.push(...all.filter((r) => r.token === token));
    };
    const id = await create();
    expect(await row(id)).toMatchObject({
      kind: "server",
      status: "requested",
      account: "main",
      provider: "hetzner",
      fleetId: "dev",
      desired: { present: true },
    });
    expect(callsOf(fake, "servers.create")).toEqual([]);
    await settle();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ _id: id, status: "creating" });
    const server = fake.resources("server")[0];
    expect(await row(id)).toMatchObject({
      status: "created",
      providerId: server?.providerId,
      ip: server?.ipv4,
      observed: { state: "running", at: expect.any(Number) },
    });
    expect(server?.carrier).toMatchObject({ fleetId: "dev" });
    const info = await t.run((ctx) => fleet.get(ctx, id));
    expect(info).toMatchObject({
      id,
      kind: "server",
      status: "created",
      name: "web-1",
      location: "loc-a",
      costAtCreation: { source: "unknown" },
    });
  });

  test("an unknown cost has no currency", async () => {
    const { t, fleet, created, row } = setup();
    // No catalog sync and no figure of the app's own: the cost is unknown.
    const id = await created();
    expect((await row(id))?.costAtCreation).toEqual({ source: "unknown" });
    const info = await t.run((ctx) => fleet.get(ctx, id));
    expect(info?.costAtCreation).toEqual({ source: "unknown" });
    const listed = await t.run((ctx) =>
      fleet.list(ctx, {
        kind: "server",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(listed.page[0]?.costAtCreation).toEqual({ source: "unknown" });
  });

  test("on an account with no catalog filter, a location the synced catalog lacks is VALIDATION before any write", async () => {
    const { fake, inComponent, create, settle, rows, t, fleet } = setup();
    await inComponent((ctx) =>
      ctx.db.insert("catalogLocations", {
        account: "main",
        code: "loc-a",
        bootScript: true,
        syncedAt: NOW,
      }),
    );
    await expect(create({ location: "evil.example/x?" })).rejects.toMatchObject(
      { data: { code: "VALIDATION" } },
    );
    await expect(
      t.run((ctx) =>
        fleet.createReservedIp(ctx, { account: "main", location: "loc-z" }),
      ),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
    expect(await rows("resources")).toEqual([]);
    expect(await rows("config")).toEqual([]);
    // A location the catalog holds is created as before.
    await create();
    await settle();
    expect(callsOf(fake, "servers.create")).toHaveLength(1);
  });

  test("another account's catalog does not vouch for a location", async () => {
    const { inComponent, create, rows } = setup({
      options: {
        accounts: [
          { id: "main", provider: "hetzner" },
          { id: "other", provider: "hetzner" },
        ],
      },
    });
    await inComponent((ctx) =>
      ctx.db.insert("catalogLocations", {
        account: "main",
        code: "loc-z",
        bootScript: true,
        syncedAt: NOW,
      }),
    );
    await inComponent((ctx) =>
      ctx.db.insert("catalogLocations", {
        account: "other",
        code: "loc-a",
        bootScript: true,
        syncedAt: NOW,
      }),
    );
    await expect(
      create({ account: "other", location: "loc-z" }),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
    expect(await rows("resources")).toEqual([]);
  });

  test("on an account with a catalog locations filter, a location outside it goes through to the provider", async () => {
    // The filter limits what the catalog holds, not what can be created.
    const { fake, inComponent, create, settle, row, t, fleet } = setup({
      options: {
        accounts: [
          {
            id: "main",
            provider: "hetzner",
            catalog: { locations: ["loc-a"] },
          },
        ],
      },
    });
    await inComponent((ctx) =>
      ctx.db.insert("catalogLocations", {
        account: "main",
        code: "loc-a",
        bootScript: true,
        syncedAt: NOW,
      }),
    );
    const id = await create({ location: "loc-b" });
    const ip = await t.run((ctx) =>
      fleet.createReservedIp(ctx, { account: "main", location: "loc-b" }),
    );
    await settle();
    expect(callsOf(fake, "servers.create")).toHaveLength(1);
    expect(await row(id)).toMatchObject({
      location: "loc-b",
      status: "created",
    });
    expect((await row(ip))?.location).toBe("loc-b");
  });

  test("with no catalog synced, a direct create's location is the provider's to validate", async () => {
    const { fake, create, settle, row } = setup();
    const id = await create({ location: "loc-z" });
    await settle();
    expect(callsOf(fake, "servers.create")).toHaveLength(1);
    expect((await row(id))?.location).toBe("loc-z");
  });

  /** When each `servers.create` call went out. */
  function callTimes(fake: ReturnType<typeof setup>["fake"]): number[] {
    const at: number[] = [];
    fake.onCall = async (call) => {
      if (call.method === "servers.create") at.push(Date.now());
    };
    return at;
  }

  test("a 429 create is requeued and then created", async () => {
    const { fake, create, settle, advance, row, rows } = setup();
    const at = callTimes(fake);
    let seen: Record<string, unknown> | null = null;
    fake.fail("servers.create", 1, {
      ...FAKE_ERRORS.rateLimited,
      retryAfter: 120,
    });
    const id = await create();
    const token = (await row(id))?.token;
    // The first attempt, refused; the requeue is not due within the window.
    await settle();
    const waiting = await row(id);
    // The same row, back to `requested`: no new row, the same token, no
    // booted token hash, nothing marked as made.
    expect(waiting).toMatchObject({ status: "requested", token });
    expect(
      (waiting?.boot as { tokenHash?: string } | undefined)?.tokenHash,
    ).toBeUndefined();
    expect(waiting?.madeAt).toBeUndefined();
    expect(waiting?.startedAt).toBeUndefined();
    expect(waiting?.failure).toBeUndefined();
    expect(at).toHaveLength(1);
    fake.onCall = async (call) => {
      if (call.method !== "servers.create") return;
      at.push(Date.now());
      seen = await row(id);
    };
    await advance(2 * MINUTE);
    expect(at).toHaveLength(2);
    // Not before the Retry-After.
    expect((at[1] as number) - (at[0] as number)).toBeGreaterThanOrEqual(
      120 * SECOND,
    );
    // The second attempt drew a new booted token: its hash was stored
    // before the call, as the first one's was.
    expect(seen).toMatchObject({ status: "creating", token });
    const r = await row(id);
    expect(r).toMatchObject({ status: "created", token });
    expect(await rows("resources")).toHaveLength(1);
    // Both attempts carried the row's own token.
    expect(
      fake.calls
        .filter((c) => c.method === "servers.create")
        .map((c) => (c.args[0] as { token: string }).token),
    ).toEqual([token, token]);
  });

  test("5 rate-limited attempts then fail", async () => {
    const { fake, create, advance, row } = setup();
    fake.fail("servers.create", 10, FAKE_ERRORS.rateLimited);
    const id = await create();
    await advance(10 * MINUTE);
    expect(callsOf(fake, "servers.create")).toHaveLength(5);
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed", failedBy: "refused" });
    expect(r?.failure).toMatch(/^rateLimited: /);
  });

  test("a rate-limited create waits at least the backoff when Retry-After is short", async () => {
    const { fake, create, advance, row } = setup();
    const at = callTimes(fake);
    fake.fail("servers.create", 4, {
      ...FAKE_ERRORS.rateLimited,
      retryAfter: 0,
    });
    const id = await create();
    await advance(MINUTE);
    expect(at).toHaveLength(5);
    const gaps = at.slice(1).map((t, i) => t - (at[i] as number));
    // 2 s, then 4, 8 and 16.
    expect(gaps.map((g) => g >= 2 * SECOND)).toEqual([true, true, true, true]);
    expect(gaps[1]).toBeGreaterThanOrEqual(4 * SECOND);
    expect(gaps[2]).toBeGreaterThanOrEqual(8 * SECOND);
    expect(gaps[3]).toBeGreaterThanOrEqual(16 * SECOND);
    expect(await row(id)).toMatchObject({ status: "created" });
  });

  test("a row inserted under another fleet id shows that id", async () => {
    const { t, fleet, makeFleet, created } = setup();
    // A prod row in dev's register, as a data import leaves it.
    const prod = makeFleet({ fleetId: "prod" });
    const theirs = await created({ name: "theirs" }, prod);
    const ours = await created({ name: "ours" });
    expect((await t.run((ctx) => fleet.get(ctx, theirs)))?.fleetId).toBe(
      "prod",
    );
    expect((await t.run((ctx) => fleet.get(ctx, ours)))?.fleetId).toBe("dev");
    const listed = await t.run((ctx) =>
      fleet.list(ctx, {
        kind: "server",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(
      Object.fromEntries(listed.page.map((r) => [r.name, r.fleetId])),
    ).toEqual({ theirs: "prod", ours: "dev" });
  });

  test("the app's cost is recorded when the catalog has none", async () => {
    const { created, row } = setup();
    const id = await created({
      cost: { hourly: "0.0100", monthly: "6.00", currency: "USD" },
    });
    expect((await row(id))?.costAtCreation).toEqual({
      hourly: "0.0100",
      monthly: "6.00",
      currency: "USD",
      source: "app",
    });
  });

  test("config is written only when its hash is new", async () => {
    const { makeFleet, fleet, create, rows, advance } = setup();
    const other = makeFleet({ bootDeadline: "30m" });
    await create({}, fleet);
    const first = await rows("config");
    expect(first).toHaveLength(1);
    await advance(MINUTE);
    await create({ name: "web-2" }, other);
    await advance(MINUTE);
    await create({ name: "web-3" }, fleet);
    const after = await rows("config");
    expect(after).toHaveLength(2);
    expect(after.find((r) => r._id === first[0]?._id)).toEqual(first[0]);
  });

  test("capacity error fails the row with a scrubbed reason", async () => {
    const { fake, created, row } = setup();
    fake.fail("servers.create", 1, {
      ...FAKE_ERRORS.capacity,
      message: `no capacity for key ${TEST_TOKEN}`,
    });
    const id = await created();
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/^capacity: no capacity for key \[redacted\]/);
    expect(r?.failure).not.toContain(TEST_TOKEN);
    expect(r?.nextCheckAt).toBeUndefined();
    // A create is never retried.
    expect(callsOf(fake, "servers.create")).toHaveLength(1);
    expect(script.events).toContainEqual({
      type: "status",
      id,
      status: "failed",
      previous: "creating",
    });
  });

  test("create without fleet id throws NO_FLEET_ID", async () => {
    const { makeFleet, create, created, rows, t, fake } = setup();
    const unset = makeFleet({ fleetId: "" });
    await expect(create({}, unset)).rejects.toMatchObject({
      data: { code: "NO_FLEET_ID" },
    });
    expect(await rows("resources")).toEqual([]);
    const id = await created();
    await expect(t.run((ctx) => unset.delete(ctx, id))).rejects.toMatchObject({
      data: { code: "NO_FLEET_ID" },
    });
    expect(fake.resources("server")).toHaveLength(1);
  });

  test("credentials as an action handle are called with runAction", async () => {
    const { created, row } = setup({
      options: { credentials: { action: credentialsAction } },
    });
    const id = await created();
    expect(await row(id)).toMatchObject({ status: "created" });
    expect(script.calls).toEqual([
      { account: "main", purpose: "create", fleetId: "dev", via: "action" },
    ]);
  });

  test("imported job with another fleet id is not configured and makes no provider call", async () => {
    // The deployment's own fleet id is `dev`; a handle that compares it
    // (as `envCredentials` does) refuses a job whose config says `prod`.
    const { fake, created, row } = setup({ options: { fleetId: "prod" } });
    script.respond = (call) =>
      call.fleetId === "dev" ? { token: TEST_TOKEN } : null;
    const id = await created();
    expect(script.calls).toEqual([
      { account: "main", purpose: "create", fleetId: "prod", via: "query" },
    ]);
    expect(await row(id)).toMatchObject({
      status: "failed",
      failure: expect.stringMatching(/^NOT_CONFIGURED: /),
    });
    expect(fake.calls).toEqual([]);
  });

  test("credentials handle throwing gives CREDENTIALS", async () => {
    const { fake, created, row } = setup();
    script.respond = () => {
      throw new Error(`the vault refused ${TEST_TOKEN}`);
    };
    const id = await created();
    expect(await row(id)).toMatchObject({
      status: "failed",
      failure: "CREDENTIALS: credentials callback failed",
    });
    expect(fake.calls).toEqual([]);
  });

  test("a handle answering null is NOT_CONFIGURED, handled where CREDENTIALS was", async () => {
    captureLogs();
    const { fake, created, row, t, fleet, advance } = setup();
    const notConfigured = `NOT_CONFIGURED: account "main" has no credentials on this deployment (the credentials handle answered null)`;
    // A create: its row fails, naming the account, with no provider call.
    script.respond = () => null;
    const none = await created({ name: "web-2" });
    expect(await row(none)).toMatchObject({
      status: "failed",
      failure: notConfigured,
    });
    expect(script.events).toContainEqual(
      expect.objectContaining({ type: "status", id: none, status: "failed" }),
    );
    expect(fake.calls).toEqual([]);

    // Made while the account had credentials, then its keys go.
    script.respond = () => ({ token: TEST_TOKEN });
    const live = await created({ name: "web-3" });
    const lost = await created({ name: "web-4" });
    script.respond = () => null;
    const before = fake.calls.length;
    // A power call: the reason on the row, which stays as it was.
    await t.run((ctx) => fleet.power(ctx, live, "off"));
    await advance(MINUTE);
    expect(await row(live)).toMatchObject({
      status: "created",
      failure: notConfigured,
    });
    // A delete: stuck, not retried in place, rechecked by `tick`.
    await t.run((ctx) => fleet.delete(ctx, lost));
    await advance(MINUTE);
    expect(await row(lost)).toMatchObject({
      status: "deleting",
      failure: notConfigured,
    });
    expect(script.events).toContainEqual({
      type: "deleteStuck",
      id: lost,
      reason: notConfigured,
    });
    expect(fake.calls.length).toBe(before);
  });

  test("an unknown row looked up without credentials stays unknown, NOT_CONFIGURED", async () => {
    const { fake, created, row, t, fleet, until, settle } = setup();
    fake.loseResponse("servers.create");
    const id = await created();
    const lost = await row(id);
    expect(lost).toMatchObject({ status: "unknown" });
    script.respond = () => null;
    await until(lost?.nextCheckAt as number);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    const after = await row(id);
    expect(after).toMatchObject({
      status: "unknown",
      failure: expect.stringMatching(/^NOT_CONFIGURED: /),
    });
    // Still looked up again.
    expect(after?.nextCheckAt).toBeGreaterThan(lost?.nextCheckAt as number);
    expect(
      fake.calls.filter((c) => c.method === "servers.findByToken"),
    ).toEqual([]);
  });

  test("killed create action leaves the row unknown", async () => {
    const { create, row, inComponent, settle, fake } = setup();
    const id = await create();
    const configHash = (await row(id))?.configHash;
    // The action moved the row to `creating`, then was killed: no catch ran.
    await inComponent((ctx) => ctx.db.patch(id, { status: "creating" }));
    await inComponent((ctx) =>
      ctx.runMutation(internal.resources.createDone, {
        workId: "work-1",
        context: { rowId: id, configHash },
        result: { kind: "failed", error: "action timed out" },
      }),
    );
    const r = await row(id);
    expect(r).toMatchObject({ status: "unknown" });
    expect(r?.nextCheckAt).toBeGreaterThan(NOW);
    // The queued create finds the row no longer `requested`: no call.
    await settle();
    expect(fake.calls).toEqual([]);

    // A canceled job whose row never left `requested` is unknown too.
    const other = await create({ name: "web-2" });
    await inComponent((ctx) =>
      ctx.runMutation(internal.resources.createDone, {
        workId: "work-2",
        context: { rowId: other, configHash },
        result: { kind: "canceled" },
      }),
    );
    expect(await row(other)).toMatchObject({ status: "unknown" });
  });

  test("per-account lease caps concurrent provider calls at 4", async () => {
    const { fake, create, settle, rows, row } = setup();
    let active = 0;
    let peak = 0;
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    fake.onCall = async (call) => {
      if (call.method !== "servers.create") return;
      active++;
      peak = Math.max(peak, active);
      await gate;
      active--;
    };
    const ids: string[] = [];
    try {
      for (let i = 0; i < 6; i++) ids.push(await create({ name: `web-${i}` }));
      // Let the pool start every job, and the two over the cap requeue a few times.
      for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(500);
      expect(active).toBe(4);
      expect(await rows("leases")).toHaveLength(4);
    } finally {
      // Never leave actions blocked, even when an assertion failed.
      open();
    }
    await settle(5 * MINUTE);
    expect(peak).toBe(4);
    expect(callsOf(fake, "servers.create")).toHaveLength(6);
    for (const id of ids) {
      expect(await row(id)).toMatchObject({ status: "created" });
    }
    expect(await rows("leases")).toEqual([]);
  });

  test("boot script, token and URL in no args or table", async () => {
    const { created, row, rows, scheduled, fake, t } = setup();
    const id = await created({ bootParams: { role: "web" } });
    expect(await row(id)).toMatchObject({
      status: "created",
      bootParams: { role: "web" },
      boot: { tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect(script.bootCalls).toHaveLength(1);
    const call = script.bootCalls[0] as BootCall;
    expect(call).toMatchObject({ id, tenant: null, params: { role: "web" } });
    expect(call.bootedUrl).toBe(BOOT_URL_BASE);
    const token = call.bootToken;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const rendered = script.render(call) as string;
    // The provider got the script, encoded.
    expect(fake.resources("server")[0]?.userData).toBe(btoa(rendered));

    const dump: unknown[] = [
      await t.run((ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      ),
    ];
    for (const table of Object.keys(schema.tables)) {
      dump.push(await rows(table));
    }
    for (const pool of POOLS) {
      for (const table of WORKPOOL_TABLES) {
        dump.push(await rows(table, `fleet/${pool}`));
      }
      for (const table of BATCH_WORKER_TABLES) {
        dump.push(await rows(table, `fleet/${pool}/batchWorker`));
      }
    }
    for (const path of COMPONENT_PATHS) dump.push(await scheduled(path));
    const all = JSON.stringify(dump, (_k, x) =>
      typeof x === "bigint" ? x.toString() : x,
    );
    // The scan read the create's job.
    expect(all).toContain("calls:createServer");
    for (const secret of [
      SCRIPT_MARKER,
      rendered,
      btoa(rendered),
      token,
      TEST_TOKEN,
    ]) {
      expect(all).not.toContain(secret);
    }
  });

  test("scrubbed in failure, event, error and log", async () => {
    const logs = captureLogs();
    const { fake, created, row, t, fleet, advance } = setup();
    // The provider echoes the credentials and the rendered boot script.
    fake.onCall = (call) => {
      if (call.method !== "servers.create") return;
      const { bootScript } = call.args[0] as { bootScript: string };
      throw new ProviderCallError({
        status: 422,
        code: "invalid_input",
        message: `bad request from ${TEST_TOKEN} with ${bootScript}`,
      });
    };
    const failed = await created();
    const failure = (await row(failed))?.failure as string;
    expect(failure).toMatch(/^validation: bad request from \[redacted\]/);
    fake.onCall = undefined;

    // A delete the provider keeps refusing, echoing the token each time.
    const id = await created({ name: "web-2" });
    fake.fail("servers.delete", 8, {
      ...FAKE_ERRORS.busy,
      message: `locked; token ${TEST_TOKEN}`,
    });
    await t.run((ctx) => fleet.delete(ctx, id));
    await advance(10 * MINUTE);
    const stuck = await row(id);
    expect(stuck?.status).toBe("deleting");
    expect(stuck?.failure).toMatch(/\[redacted\]/);
    const event = script.events.find((e) => e.type === "deleteStuck");
    expect(event).toMatchObject({
      id,
      reason: expect.stringMatching(/\[redacted\]/),
    });

    const bootTokens = script.bootCalls.map((c) => c.bootToken);
    const everything = JSON.stringify([
      failure,
      stuck?.failure,
      script.events,
      logs,
    ]);
    // The workpool logged the thrown, retried errors.
    expect(logs.join("\n")).toMatch(/locked; token \[redacted\]/);
    for (const secret of [TEST_TOKEN, SCRIPT_MARKER, ...bootTokens]) {
      expect(everything).not.toContain(secret);
    }
  });
});

describe("delete", () => {
  test("delete refuses a resource carrying another fleet id", async () => {
    const { makeFleet, created, t, fake, row, settle } = setup({
      options: { fleetId: "prod" },
    });
    // Prod's rows, imported into dev: dev's fleet id differs.
    const dev = makeFleet({ fleetId: "dev" });
    const id = await created();
    await t.run((ctx) => dev.delete(ctx, id));
    expect(await row(id)).toMatchObject({
      status: "deleting",
      statusBeforeDelete: "created",
      desired: { present: false },
    });
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ status: "created", desired: { present: true } });
    expect(r?.statusBeforeDelete).toBeUndefined();
    expect(r?.nextCheckAt).toBeUndefined();
    expect(fake.resources("server")).toHaveLength(1);
    expect(callsOf(fake, "servers.delete")).toEqual([]);
    expect(script.events).toContainEqual({
      type: "deleteRefused",
      id,
      reason: expect.stringMatching(/^FOREIGN: /),
    });
  });

  test("carrier-none delete needs the stored fleet id", async () => {
    const { fleet, makeFleet, created, t, fake, row, settle } = setup({
      capabilities: { carriers: { server: "none" } },
      options: { fleetId: "prod" },
    });
    const dev = makeFleet({ fleetId: "dev" });
    const id = await created();
    expect(await row(id)).toMatchObject({ status: "created", fleetId: "prod" });

    await t.run((ctx) => dev.delete(ctx, id));
    await settle();
    expect(await row(id)).toMatchObject({ status: "created" });
    expect(fake.resources("server")).toHaveLength(1);
    expect(script.events).toContainEqual({
      type: "deleteRefused",
      id,
      reason: expect.stringMatching(/^FOREIGN: /),
    });

    await t.run((ctx) => fleet.delete(ctx, id));
    await settle();
    expect(await row(id)).toMatchObject({
      status: "deleted",
      deletedAt: expect.any(Number),
    });
    expect(fake.resources("server")).toEqual([]);
  });

  test("vultr locked delete retries until gone", async () => {
    const { fake, created, t, fleet, row, advance } = setup({
      provider: "vultr",
    });
    const id = await created();
    fake.fail("servers.delete", 3, FAKE_ERRORS.busy);
    await t.run((ctx) => fleet.delete(ctx, id));
    await advance(5 * MINUTE);
    const r = await row(id);
    expect(r).toMatchObject({ status: "deleted" });
    expect(r?.nextCheckAt).toBeUndefined();
    expect(callsOf(fake, "servers.delete")).toHaveLength(4);
    expect(fake.resources("server")).toEqual([]);
    expect(script.events.filter((e) => e.type === "deleteStuck")).toEqual([]);
  });

  test("delete stuck after retries raises deleteStuck and rechecks", async () => {
    captureLogs();
    const { fake, created, t, fleet, row, advance, until, settle } = setup();
    const id = await created();
    fake.fail("servers.delete", 8, FAKE_ERRORS.busy);
    await t.run((ctx) => fleet.delete(ctx, id));
    await advance(10 * MINUTE);
    const stuck = await row(id);
    expect(stuck).toMatchObject({ status: "deleting" });
    expect(callsOf(fake, "servers.delete")).toHaveLength(8);
    expect(script.events).toContainEqual({
      type: "deleteStuck",
      id,
      reason: expect.any(String),
    });
    const due = stuck?.nextCheckAt as number;
    expect(due).toBeGreaterThan(Date.now());

    // Not due yet: the tick leaves it.
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    expect(callsOf(fake, "servers.delete")).toHaveLength(8);

    await until(due);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.resources("server")).toEqual([]);
  });

  test("protected row refuses delete", async () => {
    const { created, t, fleet, row, fake } = setup();
    const id = await created({ protected: true });
    await expect(t.run((ctx) => fleet.delete(ctx, id))).rejects.toMatchObject({
      data: { code: "PROTECTED" },
    });
    expect(await row(id)).toMatchObject({
      status: "created",
      desired: { present: true },
    });
    expect(fake.resources("server")).toHaveLength(1);
  });

  test("a delete of a requested row deletes it at once, with no call", async () => {
    const { create, t, fleet, row, settle, fake } = setup();
    const id = await create();
    await t.run((ctx) => fleet.delete(ctx, id));
    // Nothing was called yet, so nothing is left to delete.
    expect(await row(id)).toMatchObject({ status: "deleted" });
    await settle();
    expect(fake.calls).toEqual([]);
  });

  test("a resource missing just after its create is retried, not taken as deleted", async () => {
    const { fake, created, t, fleet, row, settle, advance } = setup();
    const id = await created();
    // An eventually consistent provider doesn't list it yet.
    const get = fake.servers.get;
    let misses = 1;
    fake.servers.get = async (...args) => (misses-- > 0 ? null : get(...args));
    await t.run((ctx) => fleet.delete(ctx, id));
    await settle(10 * SECOND);
    expect(await row(id)).toMatchObject({ status: "deleting" });
    expect(callsOf(fake, "servers.delete")).toEqual([]);
    expect(fake.resources("server")).toHaveLength(1);
    await advance(MINUTE);
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(callsOf(fake, "servers.delete")).toHaveLength(1);
    expect(fake.resources("server")).toEqual([]);
  });

  test("a delete asked for while the create is unknown runs once it is created", async () => {
    const { fake, created, t, fleet, row, until, settle } = setup();
    fake.loseResponse("servers.create");
    const id = await created();
    expect(await row(id)).toMatchObject({ status: "unknown" });
    await t.run((ctx) => fleet.delete(ctx, id));
    expect(await row(id)).toMatchObject({
      status: "unknown",
      desired: { present: false },
    });
    await until((await row(id))?.nextCheckAt as number);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.resources("server")).toEqual([]);
    expect(script.events).toContainEqual({
      type: "status",
      id,
      status: "deleting",
      previous: "created",
    });
  });

  test("a long Retry-After requeues the delete for then, and tick starts no second chain", async () => {
    const { fake, created, t, fleet, row, advance, settle } = setup();
    const id = await created();
    fake.fail("servers.delete", 1, {
      ...FAKE_ERRORS.rateLimited,
      retryAfter: 40 * 60,
    });
    await t.run((ctx) => fleet.delete(ctx, id));
    await settle();
    expect(callsOf(fake, "servers.delete")).toHaveLength(1);
    const r = await row(id);
    expect(r).toMatchObject({ status: "deleting" });
    // Past the 30-minute in-flight guard, but the requeue moved it on.
    expect(r?.nextCheckAt).toBeGreaterThan(Date.now() + 40 * MINUTE);
    await advance(35 * MINUTE);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    expect(callsOf(fake, "servers.delete")).toHaveLength(1);
    await advance(6 * MINUTE);
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(callsOf(fake, "servers.delete")).toHaveLength(2);
  });

  test("Retry-After requeues past the delete's attempts raise deleteStuck", async () => {
    captureLogs();
    const { fake, created, t, fleet, row, advance } = setup();
    const id = await created();
    fake.fail("servers.delete", 20, {
      ...FAKE_ERRORS.rateLimited,
      retryAfter: 5,
    });
    await t.run((ctx) => fleet.delete(ctx, id));
    await advance(5 * MINUTE);
    const r = await row(id);
    expect(r).toMatchObject({ status: "deleting" });
    expect(callsOf(fake, "servers.delete")).toHaveLength(8);
    expect(r?.failure).toMatch(/^rateLimited: /);
    expect(r?.nextCheckAt).toBeGreaterThan(Date.now() + 10 * MINUTE);
    expect(script.events).toContainEqual({
      type: "deleteStuck",
      id,
      reason: expect.stringMatching(/^rateLimited: /),
    });
  });

  test("tick refuses an empty fleet id", async () => {
    const { makeFleet, t } = setup();
    const unset = makeFleet({ fleetId: "" });
    await expect(t.run((ctx) => unset.tick(ctx))).rejects.toMatchObject({
      data: { code: "NO_FLEET_ID" },
    });
  });
});

describe("power", () => {
  test("power off reaches the provider and is observed", async () => {
    const { created, t, fleet, row, settle, fake } = setup();
    const id = await created();
    await t.run((ctx) => fleet.power(ctx, id, "off"));
    await settle();
    expect(await row(id)).toMatchObject({
      desired: { power: "off" },
      observed: { state: "off" },
    });
    expect(fake.resources("server")[0]?.state).toBe("off");
  });

  test("power on a provider without it throws CAPABILITY", async () => {
    const { created, t, fleet } = setup({ capabilities: { power: false } });
    const id = await created();
    await expect(
      t.run((ctx) => fleet.power(ctx, id, "reboot")),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "power" },
    });
  });

  test("power waits out a Retry-After, then runs", async () => {
    const { fake, created, t, fleet, row, advance } = setup();
    const id = await created();
    fake.fail("servers.power", 1, {
      ...FAKE_ERRORS.rateLimited,
      retryAfter: 30,
    });
    await t.run((ctx) => fleet.power(ctx, id, "off"));
    await advance(MINUTE);
    expect(callsOf(fake, "servers.power")).toHaveLength(2);
    expect(await row(id)).toMatchObject({ observed: { state: "off" } });
  });

  test("power that runs out of retries records why on the row", async () => {
    captureLogs();
    const { fake, created, t, fleet, row, advance } = setup();
    const id = await created();
    fake.fail("servers.power", 8, FAKE_ERRORS.busy);
    await t.run((ctx) => fleet.power(ctx, id, "off"));
    await advance(10 * MINUTE);
    expect(callsOf(fake, "servers.power")).toHaveLength(8);
    const r = await row(id);
    expect(r?.failure).toMatch(/^the power call ran out of retries: /);
    expect(r).toMatchObject({
      status: "created",
      observed: { state: "running" },
    });
  });
});

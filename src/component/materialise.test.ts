/// <reference types="vite/client" />
import { setImmediate as realImmediate } from "node:timers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { HOUR, MINUTE, NOW, SECOND, setup } from "../../test/harness.js";
import type { Fleet } from "../client/index.js";
import { FAKE_ERRORS, type FakeCall } from "../providers/fake.js";
import { GCP_CAPABILITIES } from "../providers/gcp/capabilities.js";
import { resetAdapters } from "../providers/registry.js";
import type {
  FirewallDecl,
  FleetConfig,
  FleetOptions,
} from "../shared/types.js";
import { internal } from "./_generated/api.js";
import { LEASE_MS } from "./leases.js";
import {
  busyWait,
  EXPIRED_LEASE_BATCH,
  firewallHash,
  UPDATE_BACKOFF_MAX_MS,
  UPDATE_BUSY_WAIT_MS,
  UPDATE_FAILURES_STALE_MS,
  UPDATE_GUARD_MS,
} from "./materialise.js";

// Each test drives whole pools through fake time.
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

const callsOf = (fake: { calls: FakeCall[] }, method: string) =>
  fake.calls.filter((c) => c.method === method);

const argOf = <T>(call: { args: unknown[] } | undefined, i = 0) =>
  call?.args[i] as T;

type Setup = ReturnType<typeof setup>;

/** Registers a reserved IP (account `main`, `loc-a`) and runs its create. */
async function reservedIp(
  s: Setup,
  input: { account?: string; location?: string } = {},
) {
  const id = await s.t.run((ctx) =>
    s.fleet.createReservedIp(ctx, {
      account: "main",
      location: "loc-a",
      ...input,
    }),
  );
  await s.settle();
  return id;
}

const TWO_ACCOUNTS: FleetOptions["accounts"] = [
  { id: "main", provider: "hetzner" },
  { id: "other", provider: "hetzner" },
];

const WEB: FirewallDecl = {
  name: "web",
  inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
};

/** Other rules under WEB's name. */
const SSH_AS_WEB: FirewallDecl = {
  name: "web",
  inbound: [{ protocol: "tcp", ports: "22", sources: ["10.0.0.0/8"] }],
};

const SSH: FirewallDecl = {
  name: "ssh",
  inbound: [{ protocol: "tcp", ports: "22", sources: ["10.0.0.0/8"] }],
};

type Scheduling = {
  scheduler: {
    runAfter(ms: number, ref: unknown, args: unknown): Promise<unknown>;
  };
};

/** Records a fleet's config as a create or tick would, without its firewall check; returns its hash. */
async function recordWithoutTick(s: Setup, fleet: Fleet): Promise<string> {
  // Function handles need a live function context.
  const config = await s.t.run(() =>
    (fleet as unknown as { config(): Promise<FleetConfig> }).config(),
  );
  await s.inComponent((ctx) =>
    ctx.db.insert("config", {
      hash: config.hash,
      config,
      updatedAt: Date.now(),
    }),
  );
  return config.hash;
}

/** Queues a firewall row's rules update under a config, as `enqueueUpdate` does. */
function queueUpdate(ctx: unknown, rowId: string, configHash: string) {
  return (ctx as Scheduling).scheduler.runAfter(
    0,
    internal.materialise.update,
    { rowId, configHash },
  );
}

/** Hetzner's firewalls: outbound rules, but no deny-all. */
const HETZNER_FIREWALLS = {
  firewalls: {
    attach: "atCreate" as const,
    outbound: true,
    denyAllOutbound: false,
  },
};

type FirewallUpdate = NonNullable<Setup["fake"]["firewalls"]>["update"];
type UpdateArgs = Parameters<FirewallUpdate>;

/**
 * Wraps the fake's `firewalls.update` for one test: `before` runs as the
 * call reaches the fake, `after` once it has taken effect, before it
 * returns. Both are awaited, so a test can hold one update in flight
 * while another runs.
 */
function holdUpdates(
  s: Setup,
  hooks: {
    before?: (...args: UpdateArgs) => Promise<void>;
    after?: (...args: UpdateArgs) => Promise<void>;
  },
) {
  const group = s.fake.firewalls;
  if (!group) throw new Error("the fake has no firewalls");
  const update = group.update;
  group.update = async (...args) => {
    await hooks.before?.(...args);
    await update(...args);
    await hooks.after?.(...args);
  };
}

/**
 * Waits for `done`, giving the other jobs in flight a turn between checks
 * (a real macrotask: the fake timers would not let them run), up to
 * `turns` times; then goes on whether it is done or not, as another job
 * may never get there (it queued itself again instead).
 */
async function waitUntil(done: () => boolean | Promise<boolean>, turns = 100) {
  for (let i = 0; i < turns && !(await done()); i++) {
    await new Promise((r) => realImmediate(r));
  }
}

const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIkeyA ops@a";
const KEY_B = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIkeyB ops@b";

describe("reserved IPs", () => {
  test("afterReady IP attaches after created", async () => {
    const s = setup();
    const ipId = await reservedIp(s);
    expect(await s.row(ipId)).toMatchObject({
      kind: "reservedIp",
      status: "created",
      account: "main",
      location: "loc-a",
      observed: { state: "unattached" },
    });
    const id = await s.created({ reservedIp: ipId });
    const server = s.fake.resources("server")[0];
    expect(await s.row(id)).toMatchObject({
      status: "created",
      reservedIp: ipId,
    });
    // Not in the create call: a separate step after it.
    const create = argOf<{ reservedIp?: unknown }>(
      callsOf(s.fake, "servers.create")[0],
    );
    expect(create.reservedIp).toBeUndefined();
    const methods = s.fake.calls.map((c) => c.method);
    expect(methods.indexOf("reservedIps.attach")).toBeGreaterThan(
      methods.indexOf("servers.create"),
    );
    expect(callsOf(s.fake, "reservedIps.attach")[0]?.args).toEqual([
      s.fake.resources("reservedIp")[0]?.providerId,
      server?.providerId,
      "loc-a",
    ]);
    expect(s.fake.resources("reservedIp")[0]?.serverId).toBe(
      server?.providerId,
    );
    expect(await s.row(ipId)).toMatchObject({
      observed: { state: "attached" },
    });
  });

  test("a failed afterReady attach leaves the server created and raises attachFailed", async () => {
    const s = setup();
    const ipId = await reservedIp(s);
    s.fake.fail("reservedIps.attach", 1, FAKE_ERRORS.invalid);
    const id = await s.created({ reservedIp: ipId });
    const r = await s.row(id);
    expect(r).toMatchObject({ status: "created" });
    expect(r?.failure).toMatch(/^attach: validation: /);
    expect(script.events).toContainEqual({
      type: "attachFailed",
      id,
      reservedIp: ipId,
      reason: expect.stringMatching(/validation/),
    });
    expect(s.fake.resources("reservedIp")[0]?.serverId).toBeUndefined();
  });

  test("attach whose reply was lost is recognised as attached on retry", async () => {
    // The first attach takes effect, then its reply is lost. A real
    // provider refuses attaching the IP again to the server that already
    // holds it (Vultr busy, AWS `Resource.AlreadyAssociated`): the fake
    // does the same to any second attach call.
    // Workpool logs the retried error.
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation(() => {});
    }
    const s = setup();
    const ipId = await reservedIp(s);
    s.fake.loseResponse("reservedIps.attach");
    let attaches = 0;
    s.fake.onCall = (call) => {
      if (call.method === "reservedIps.attach" && ++attaches > 1) {
        s.fake.fail("reservedIps.attach", 1, FAKE_ERRORS.invalid);
      }
    };
    const id = await s.created({ reservedIp: ipId });
    await s.advance(10 * MINUTE);
    const server = s.fake.resources("server")[0];
    expect(callsOf(s.fake, "reservedIps.attach")).toHaveLength(1);
    expect(s.fake.resources("reservedIp")[0]?.serverId).toBe(
      server?.providerId,
    );
    const r = await s.row(id);
    expect(r).toMatchObject({ status: "created" });
    expect(r?.failure).toBeUndefined();
    expect(await s.row(ipId)).toMatchObject({
      observed: { state: "attached" },
    });
    expect(script.events.filter((e) => e.type === "attachFailed")).toEqual([]);
  });

  test("an IP the provider shows on another server is still sent to attach, so its refusal surfaces", async () => {
    const s = setup();
    const ipId = await reservedIp(s);
    // The IP is held elsewhere at the provider: only `serverId` equal to
    // this server's id is "attached already"; any other holder is not.
    const other = s.fake.seed("server", { location: "loc-a" });
    const ipPid = (await s.row(ipId))?.providerId as string;
    await s.fake.reservedIps?.attach?.(
      {} as never,
      ipPid,
      other.providerId,
      "loc-a",
    );
    s.fake.calls.length = 0;
    // The provider refuses moving an IP another server holds.
    s.fake.fail("reservedIps.attach", 1, FAKE_ERRORS.invalid);
    const id = await s.created({ reservedIp: ipId });
    expect(callsOf(s.fake, "reservedIps.attach")).toHaveLength(1);
    const r = await s.row(id);
    expect(r).toMatchObject({ status: "created" });
    expect(r?.failure).toMatch(/^attach: validation: /);
    expect(script.events).toContainEqual(
      expect.objectContaining({ type: "attachFailed", id, reservedIp: ipId }),
    );
    expect(s.fake.resources("reservedIp")[0]?.serverId).toBe(other.providerId);
    expect((await s.row(ipId))?.observed).not.toMatchObject({
      state: "attached",
    });
  });

  test("atCreate IP goes in the create call", async () => {
    const s = setup({
      capabilities: {
        reservedIps: { attach: "atCreate", pinsLocation: true },
      },
    });
    const ipId = await reservedIp(s);
    const ip = s.fake.resources("reservedIp")[0];
    const id = await s.created({ reservedIp: ipId });
    expect(await s.row(id)).toMatchObject({ status: "created" });
    const create = argOf<{ reservedIp?: { providerId: string; ip: string } }>(
      callsOf(s.fake, "servers.create")[0],
    );
    expect(create.reservedIp).toMatchObject({
      providerId: ip?.providerId,
      ip: ip?.ip,
    });
    expect(callsOf(s.fake, "reservedIps.attach")).toEqual([]);
    expect(s.fake.resources("reservedIp")[0]?.serverId).toBe(
      s.fake.resources("server")[0]?.providerId,
    );
    expect(await s.row(ipId)).toMatchObject({
      observed: { state: "attached" },
    });
  });

  test("server delete keeps its IP row live", async () => {
    const s = setup();
    const ipId = await reservedIp(s);
    const id = await s.created({ reservedIp: ipId });
    await s.t.run((ctx) => s.fleet.delete(ctx, id));
    await s.settle();
    expect(await s.row(id)).toMatchObject({ status: "deleted" });
    expect(await s.row(ipId)).toMatchObject({
      status: "created",
      observed: { state: "unattached" },
    });
    expect(callsOf(s.fake, "reservedIps.delete")).toEqual([]);
    expect(s.fake.resources("reservedIp")).toHaveLength(1);
    expect(s.fake.resources("reservedIp")[0]?.serverId).toBeUndefined();
    // Sleep, then wake: a new server takes the same IP.
    const again = await s.created({ reservedIp: ipId, name: "web-2" });
    expect(await s.row(again)).toMatchObject({ status: "created" });
    expect(s.fake.resources("reservedIp")[0]?.serverId).toBe(
      s.fake.resources("server")[0]?.providerId,
    );
  });

  test("an IP a live server holds is refused to a second create", async () => {
    const s = setup();
    const ipId = await reservedIp(s);
    await s.created({ reservedIp: ipId });
    await expect(
      s.create({ reservedIp: ipId, name: "web-2" }),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
  });

  test("an IP is deleted directly, after its fleet id is checked", async () => {
    const s = setup();
    const ipId = await reservedIp(s);
    await s.t.run((ctx) => s.fleet.delete(ctx, ipId));
    await s.settle();
    expect(await s.row(ipId)).toMatchObject({ status: "deleted" });
    expect(callsOf(s.fake, "reservedIps.get")).toHaveLength(1);
    expect(s.fake.resources("reservedIp")).toEqual([]);
  });

  test("an imported IP row of another fleet is not attached", async () => {
    // Dev holds prod's IP row: attaching it would move prod's address.
    const s = setup({ options: { fleetId: "prod" } });
    const ipId = await reservedIp(s);
    const dev = s.makeFleet({ fleetId: "dev" });
    const id = await s.created({ reservedIp: ipId }, dev);
    expect(await s.row(id)).toMatchObject({ status: "created" });
    expect(callsOf(s.fake, "reservedIps.attach")).toEqual([]);
    expect(script.events).toContainEqual(
      expect.objectContaining({ type: "attachFailed", id, reservedIp: ipId }),
    );
  });
  test("an IP a live server holds is not deleted", async () => {
    const s = setup();
    const ipId = await reservedIp(s);
    const id = await s.created({ reservedIp: ipId });
    await expect(
      s.t.run((ctx) => s.fleet.delete(ctx, ipId)),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
    expect(await s.row(ipId)).toMatchObject({ status: "created" });
    await s.t.run((ctx) => s.fleet.delete(ctx, id));
    await s.settle();
    await s.t.run((ctx) => s.fleet.delete(ctx, ipId));
    await s.settle();
    expect(await s.row(ipId)).toMatchObject({ status: "deleted" });
  });

  test("an attach that lands after its server was deleted leaves the IP unattached", async () => {
    const s = setup();
    const ipId = await reservedIp(s);
    const id = await s.created({ reservedIp: ipId });
    await s.t.run((ctx) => s.fleet.delete(ctx, id));
    await s.settle();
    const configHash = (await s.row(id))?.configHash;
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.resources.markAttached, {
        rowId: id,
        configHash,
        reservedIp: ipId,
      }),
    );
    expect(await s.row(ipId)).toMatchObject({
      observed: { state: "unattached" },
    });
  });

  test("an IP attach whose retries run out raises attachFailed; a firewall's raises firewallAttachFailed", async () => {
    // Workpool logs each retried error.
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation(() => {});
    }
    const s = setup({
      capabilities: { firewalls: { attach: "afterCreate", outbound: true } },
      options: { firewalls: [WEB] },
    });
    const ipId = await reservedIp(s);
    s.fake.fail("firewalls.attach", 50, FAKE_ERRORS.busy);
    const id = await s.created({ firewalls: ["web"], reservedIp: ipId });
    await s.advance(10 * MINUTE);
    expect((await s.row(id))?.failure).toMatch(/^attach: /);
    expect(script.events.filter((e) => e.type === "attachFailed")).toEqual([]);
    const fwEvents = script.events.filter(
      (e) => e.type === "firewallAttachFailed",
    );
    expect(fwEvents).toEqual([
      {
        type: "firewallAttachFailed",
        id,
        reason: expect.stringMatching(/^the attach ran out of retries: /),
      },
    ]);
    // The IP step still ran once, after the firewall step gave up.
    expect(callsOf(s.fake, "reservedIps.attach")).toHaveLength(1);
    expect(s.fake.resources("reservedIp")[0]?.serverId).toBe(
      s.fake.resources("server")[0]?.providerId,
    );

    const t = setup({ options: { firewalls: [WEB] } });
    const ip2 = await reservedIp(t);
    t.fake.fail("reservedIps.attach", 50, FAKE_ERRORS.busy);
    const id2 = await t.created({ reservedIp: ip2 });
    await t.advance(10 * MINUTE);
    expect(script.events).toContainEqual(
      expect.objectContaining({
        type: "attachFailed",
        id: id2,
        reservedIp: ip2,
      }),
    );
    expect(
      script.events.filter((e) => e.type === "firewallAttachFailed"),
    ).toHaveLength(1);
  });

  test("a refused afterCreate firewall step still queues the reserved IP step, once, and keeps its failure", async () => {
    const s = setup({
      capabilities: { firewalls: { attach: "afterCreate", outbound: true } },
      options: { firewalls: [WEB] },
    });
    const ipId = await reservedIp(s);
    s.fake.fail("firewalls.attach", 1, FAKE_ERRORS.invalid);
    const gets = callsOf(s.fake, "reservedIps.get").length;
    const id = await s.created({ firewalls: ["web"], reservedIp: ipId });
    await s.advance(10 * MINUTE);
    // One IP step: one read of the IP, one attach.
    expect(callsOf(s.fake, "reservedIps.get")).toHaveLength(gets + 1);
    expect(callsOf(s.fake, "reservedIps.attach")).toHaveLength(1);
    expect(s.fake.resources("reservedIp")[0]?.serverId).toBe(
      s.fake.resources("server")[0]?.providerId,
    );
    expect(await s.row(ipId)).toMatchObject({
      observed: { state: "attached" },
    });
    // The firewall's failure stays on the server, and only its event.
    const row = await s.row(id);
    expect(row?.status).toBe("created");
    expect(row?.failure).toMatch(/^attach: validation: /);
    expect(
      script.events
        .filter(
          (e) => e.type === "firewallAttachFailed" || e.type === "attachFailed",
        )
        .map((e) => e.type),
    ).toEqual(["firewallAttachFailed"]);
  });

  test("an IP step queued after a failed firewall step that fails raises attachFailed", async () => {
    const s = setup({
      capabilities: { firewalls: { attach: "afterCreate", outbound: true } },
      options: { firewalls: [WEB] },
    });
    const ipId = await reservedIp(s);
    s.fake.fail("firewalls.attach", 1, FAKE_ERRORS.invalid);
    s.fake.fail("reservedIps.attach", 1, FAKE_ERRORS.invalid);
    const id = await s.created({ firewalls: ["web"], reservedIp: ipId });
    await s.advance(MINUTE);
    expect(
      script.events
        .filter(
          (e) => e.type === "firewallAttachFailed" || e.type === "attachFailed",
        )
        .map((e) => e.type),
    ).toEqual(["firewallAttachFailed", "attachFailed"]);
    expect(script.events).toContainEqual(
      expect.objectContaining({ type: "attachFailed", id, reservedIp: ipId }),
    );
  });

  test("a canceled afterCreate firewall step still queues the reserved IP step", async () => {
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation(() => {});
    }
    const s = setup({
      capabilities: { firewalls: { attach: "afterCreate", outbound: true } },
      options: { firewalls: [WEB] },
    });
    const ipId = await reservedIp(s);
    // The firewall step is still being retried: no IP step yet.
    s.fake.fail("firewalls.attach", 50, FAKE_ERRORS.busy);
    const id = await s.created({ firewalls: ["web"], reservedIp: ipId });
    expect(callsOf(s.fake, "reservedIps.attach")).toEqual([]);
    const configHash = (await s.row(id))?.configHash as string;
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.resources.attachDone, {
        workId: "w" as never,
        context: { rowId: id, configHash, step: "firewalls" },
        result: { kind: "canceled" },
      }),
    );
    await s.settle();
    expect(callsOf(s.fake, "reservedIps.attach")).toHaveLength(1);
    expect(await s.row(ipId)).toMatchObject({
      observed: { state: "attached" },
    });
  });

  test("only a live server's failed firewalls step queues the IP step; a re-made firewall's step never does", async () => {
    const s = setup({
      capabilities: { firewalls: { attach: "afterCreate", outbound: true } },
      options: { firewalls: [WEB] },
    });
    const ipId = await reservedIp(s);
    // The server's own IP step is refused, so its IP stays unattached.
    s.fake.fail("reservedIps.attach", 1, FAKE_ERRORS.invalid);
    const id = await s.created({ firewalls: ["web"], reservedIp: ipId });
    await s.advance(MINUTE);
    expect(callsOf(s.fake, "reservedIps.attach")).toHaveLength(1);
    const configHash = (await s.row(id))?.configHash as string;
    const failed = (step: "firewall" | "firewalls") =>
      s.inComponent((ctx) =>
        ctx.runMutation(internal.resources.attachFailed, {
          rowId: id,
          configHash,
          reason: "refused",
          step,
        }),
      );
    // The re-make's step: nothing queued.
    await failed("firewall");
    await s.settle();
    expect(callsOf(s.fake, "reservedIps.attach")).toHaveLength(1);
    // The server no longer live: nothing queued (it is made live again
    // before the queue runs, so a step queued would attach).
    await s.inComponent((ctx) => ctx.db.patch(id, { status: "deleting" }));
    await failed("firewalls");
    await s.inComponent((ctx) => ctx.db.patch(id, { status: "created" }));
    await s.settle();
    expect(callsOf(s.fake, "reservedIps.attach")).toHaveLength(1);
    // Live: the firewalls step's failure queues it.
    await failed("firewalls");
    await s.settle();
    expect(callsOf(s.fake, "reservedIps.attach")).toHaveLength(2);
  });

  test("a firewall attach the provider refuses raises firewallAttachFailed once, and no attachFailed", async () => {
    const s = setup({
      capabilities: { firewalls: { attach: "afterCreate", outbound: true } },
      options: { firewalls: [WEB] },
    });
    s.fake.fail("firewalls.attach", 1, FAKE_ERRORS.invalid);
    const id = await s.created({ firewalls: ["web"] });
    await s.advance(MINUTE);
    const row = await s.row(id);
    expect(row?.status).toBe("created");
    expect(row?.failure).toMatch(/^attach: /);
    const events = script.events.filter(
      (e) => e.type === "firewallAttachFailed" || e.type === "attachFailed",
    );
    expect(events).toEqual([
      {
        type: "firewallAttachFailed",
        id,
        reason: String(row?.failure).slice("attach: ".length),
      },
    ]);
  });

  test("a firewall attach canceled raises firewallAttachFailed", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    const id = await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.resources.attachDone, {
        workId: "w" as never,
        context: {
          rowId: id,
          configHash: fw?.configHash as string,
          step: "firewalls",
        },
        result: { kind: "canceled" },
      }),
    );
    await s.settle();
    expect(script.events).toContainEqual({
      type: "firewallAttachFailed",
      id,
      reason: "the attach was canceled",
    });
  });
});

describe("declared firewalls and key sets", () => {
  test("firewall materialises once per account and per AWS region", async () => {
    // Account scope: one firewall per account, wherever its servers are.
    const s = setup({
      options: { accounts: TWO_ACCOUNTS, firewalls: [WEB] },
    });
    await s.create({ firewalls: ["web"] });
    await s.create({ firewalls: ["web"], name: "web-2", location: "loc-b" });
    await s.create({ firewalls: ["web"], name: "web-3", account: "other" });
    await s.settle();
    const servers = await s.rows("resources");
    expect(
      servers.filter((r) => r.kind === "server").map((r) => r.status),
    ).toEqual(["created", "created", "created"]);
    expect(callsOf(s.fake, "firewalls.create")).toHaveLength(2);
    const rows = servers.filter((r) => r.kind === "firewall");
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r).toMatchObject({ group: "web", status: "created" });
      expect(r.location).toBeUndefined();
      expect(r.declHash).toEqual(expect.any(String));
    }
    expect(rows.map((r) => r.account).sort()).toEqual(["main", "other"]);
    const byAccount = new Map(rows.map((r) => [r.account, r.providerId]));
    for (const server of servers.filter((r) => r.kind === "server")) {
      expect(server.firewalls).toEqual([
        rows.find((r) => r.account === server.account)?._id,
      ]);
    }
    // By server name: the two accounts' creates may run in either order.
    const creates = callsOf(s.fake, "servers.create").map((c) =>
      argOf<{ firewallIds: string[]; name: string }>(c),
    );
    expect(
      Object.fromEntries(creates.map((c) => [c.name, c.firewallIds])),
    ).toEqual({
      "web-1": [byAccount.get("main")],
      "web-2": [byAccount.get("main")],
      "web-3": [byAccount.get("other")],
    });
    resetAdapters();

    // Location scope (AWS: a security group per region).
    const aws = setup({
      provider: "aws",
      capabilities: { scope: { firewall: "location", sshKey: "location" } },
      options: { firewalls: [WEB] },
    });
    await aws.create({ firewalls: ["web"] });
    await aws.create({ firewalls: ["web"], name: "web-2", location: "loc-b" });
    await aws.settle();
    await aws.create({ firewalls: ["web"], name: "web-3" });
    await aws.settle();
    const fwCreates = callsOf(aws.fake, "firewalls.create").map((c) =>
      argOf<{ location?: string }>(c),
    );
    expect(fwCreates.map((c) => c.location).sort()).toEqual(["loc-a", "loc-b"]);
    const awsRows = (await aws.rows("resources")).filter(
      (r) => r.kind === "firewall",
    );
    expect(awsRows.map((r) => r.location).sort()).toEqual(["loc-a", "loc-b"]);
    expect(
      (await aws.rows("resources"))
        .filter((r) => r.kind === "server")
        .map((r) => r.status),
    ).toEqual(["created", "created", "created"]);
  });

  test("changed firewall rules update every materialised copy", async () => {
    const s = setup({
      provider: "aws",
      capabilities: { scope: { firewall: "location", sshKey: "location" } },
      options: { firewalls: [WEB] },
    });
    await s.create({ firewalls: ["web"] });
    await s.create({ firewalls: ["web"], name: "web-2", location: "loc-b" });
    await s.settle();
    const before = (await s.rows("resources")).filter(
      (r) => r.kind === "firewall",
    );
    expect(before).toHaveLength(2);
    expect(callsOf(s.fake, "firewalls.update")).toEqual([]);

    const changed: FirewallDecl = {
      name: "web",
      inbound: [
        { protocol: "tcp", ports: "22", sources: ["10.0.0.0/8"] },
        { protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] },
      ],
    };
    const next = s.makeFleet({ firewalls: [changed] });
    await s.t.run((ctx) => next.tick(ctx));
    await s.settle();
    const updates = callsOf(s.fake, "firewalls.update");
    expect(updates).toHaveLength(2);
    expect(updates.map((u) => u.args[0]).sort()).toEqual(
      before.map((r) => r.providerId).sort(),
    );
    for (const u of updates) {
      expect(u.args[1]).toEqual({ inbound: changed.inbound });
    }
    for (const fw of s.fake.resources("firewall")) {
      expect(fw.inbound).toEqual(changed.inbound);
    }
    const after = (await s.rows("resources")).filter(
      (r) => r.kind === "firewall",
    );
    for (const r of after) {
      expect(r.declHash).not.toEqual(before[0]?.declHash);
    }
    // The same config again changes nothing.
    await s.t.run((ctx) => next.tick(ctx));
    await s.settle();
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(2);
  });

  test("rules redeclared while an update is in flight are sent by the next call after it lands", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    await s.created({ firewalls: ["web"] });
    const rulesFor = (port: string): FirewallDecl => ({
      name: "web",
      inbound: [{ protocol: "tcp", ports: port, sources: ["0.0.0.0/0"] }],
    });
    const second = s.makeFleet({ firewalls: [rulesFor("443")] });
    const third = s.makeFleet({ firewalls: [rulesFor("8443")] });
    // The second rules' update is queued; the third are declared before it
    // runs, so their call queues nothing.
    await s.t.run((ctx) => second.tick(ctx));
    await s.t.run((ctx) => third.tick(ctx));
    await s.settle();
    const sent = () =>
      callsOf(s.fake, "firewalls.update").map(
        (c) => argOf<{ inbound: { ports: string }[] }>(c, 1).inbound[0]?.ports,
      );
    expect(sent()).toEqual(["443"]);
    await s.t.run((ctx) => third.tick(ctx));
    await s.settle();
    expect(sent()).toEqual(["443", "8443"]);
  });

  test("two updates in flight at once never leave the row claiming rules the provider doesn't hold", async () => {
    // The first refusal of outbound [] drops the egress update's guard
    // while that update is still queued, so the next rules pushed queue a
    // second update beside it.
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const id = fw?._id as string;
    const egress: FirewallDecl = {
      ...WEB,
      outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    };
    const latest: FirewallDecl = {
      name: "web",
      inbound: [{ protocol: "tcp", ports: "8443", sources: ["0.0.0.0/0"] }],
    };
    const latestFleet = s.makeFleet({ firewalls: [latest] });
    await s.t.run((ctx) => s.makeFleet({ firewalls: [egress] }).tick(ctx));
    await s.t.run((ctx) =>
      s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] }).tick(ctx),
    );
    await s.t.run((ctx) => latestFleet.tick(ctx));
    const egressHash = await firewallHash(egress);
    // The worst order: the latest rules land at the provider, then the
    // egress rules land over them and are recorded, then the latest
    // rules are recorded.
    let latestLanded = false;
    const isEgress = (rules: UpdateArgs[2]) => rules.outbound !== undefined;
    holdUpdates(s, {
      before: async (_ctx, _id, rules) => {
        if (isEgress(rules)) await waitUntil(() => latestLanded);
      },
      after: async (_ctx, _id, rules) => {
        if (isEgress(rules)) return;
        latestLanded = true;
        await waitUntil(async () => (await s.row(id))?.declHash === egressHash);
      },
    });
    await s.settle();
    const held = () => s.fake.resources("firewall")[0];
    const rulesOfRow = async () => {
      const declHash = (await s.row(id))?.declHash;
      return declHash === egressHash ? egress.inbound : latest.inbound;
    };
    // Whatever order they ran in, the row names the rules the provider
    // holds.
    expect(held()?.inbound).toEqual(await rulesOfRow());
    // And the rules the app goes on pushing end up at the provider.
    for (let i = 0; i < 3; i++) {
      await s.advance(MINUTE);
      await s.t.run((ctx) => latestFleet.tick(ctx));
      await s.settle();
    }
    expect(held()?.inbound).toEqual(latest.inbound);
    expect(held()?.outbound).toBeUndefined();
    const after = await s.row(id);
    expect(after?.declHash).toEqual(await firewallHash(latest));
  });

  test("an update waits while another holds the firewall, and takes it over once that one's lease is past", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const id = fw?._id as string;
    // An update whose action died mid-call still holds the row, for ten
    // more seconds.
    await s.inComponent((ctx) =>
      ctx.db.patch(id, {
        updateLease: { holder: "dead", until: Date.now() + 10 * SECOND },
      }),
    );
    const next = s.makeFleet({ firewalls: [SSH_AS_WEB] });
    await s.t.run((ctx) => next.tick(ctx));
    await s.settle(5 * SECOND);
    expect(callsOf(s.fake, "firewalls.update")).toEqual([]);
    expect((await s.row(id))?.declHash).toEqual(fw?.declHash);
    await s.advance(10 * SECOND);
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(1);
    expect(s.fake.resources("firewall")[0]?.inbound).toEqual(
      SSH_AS_WEB.inbound,
    );
    const after = await s.row(id);
    expect(after?.declHash).toEqual(await firewallHash(SSH_AS_WEB));
    expect(after?.updateLease).toBeUndefined();
  });

  test("an update waiting on a dead action's hold calls the provider nothing, and lands once the hold is past", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const id = fw?._id as string;
    await s.inComponent((ctx) =>
      ctx.db.patch(id, {
        updateLease: { holder: "dead", until: Date.now() + LEASE_MS },
      }),
    );
    const gets = callsOf(s.fake, "firewalls.get").length;
    await s.t.run((ctx) => s.makeFleet({ firewalls: [SSH_AS_WEB] }).tick(ctx));
    // Each look (one run of the update job) asks for credentials once:
    // about one look in 30 s, neither a spin nor a sleep through the whole
    // hold.
    script.calls = [];
    await s.advance(30 * SECOND);
    expect(script.calls.length).toBeLessThanOrEqual(3);
    await s.advance(90 * SECOND);
    expect(script.calls.length).toBeGreaterThanOrEqual(3);
    expect(script.calls.length).toBeLessThanOrEqual(8);
    await s.advance(3 * MINUTE);
    expect(callsOf(s.fake, "firewalls.get")).toHaveLength(gets);
    expect(callsOf(s.fake, "firewalls.update")).toEqual([]);
    await s.advance(LEASE_MS);
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(1);
    expect((await s.row(id))?.declHash).toEqual(await firewallHash(SSH_AS_WEB));
  });

  test("a busy update waits what is left of the hold, at most UPDATE_BUSY_WAIT_MS", () => {
    const now = Date.now();
    expect(busyWait(now + LEASE_MS)).toBe(UPDATE_BUSY_WAIT_MS);
    expect(busyWait(now + 10 * SECOND)).toBe(10 * SECOND);
    // A hold just ending: still the short requeue, never zero.
    expect(busyWait(now)).toBeGreaterThanOrEqual(SECOND);
  });

  test("an update whose read throws or misses gives the firewall back", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    await s.created({ firewalls: ["web"] });
    await s.advance(2 * MINUTE);
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const id = fw?._id as string;
    // The read refused.
    s.fake.fail("firewalls.get", 1, FAKE_ERRORS.credentials);
    await s.t.run((ctx) => s.makeFleet({ firewalls: [SSH_AS_WEB] }).tick(ctx));
    await s.settle();
    let row = await s.row(id);
    expect(row?.updateFailures).toBe(1);
    expect(row?.updateLease).toBeUndefined();
    // The read misses: the firewall is gone at the provider.
    await s.fake.firewalls?.delete({} as never, fw?.providerId as string);
    await s.advance(UPDATE_GUARD_MS);
    await s.t.run((ctx) => s.makeFleet({ firewalls: [SSH_AS_WEB] }).tick(ctx));
    await s.settle();
    row = await s.row(id);
    expect(row?.updateFailures).toBe(2);
    expect(row?.failure).toContain("gone at the provider");
    expect(row?.updateLease).toBeUndefined();
  });

  test("an update whose hold was taken over records nothing; one refused gives the firewall back", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const id = fw?._id as string;
    const job = { rowId: id, configHash: fw?.configHash as string };
    await s.inComponent((ctx) =>
      ctx.db.patch(id, {
        updateLease: { holder: "later", until: Date.now() + LEASE_MS },
      }),
    );
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.materialise.setDeclHash, {
        ...job,
        declHash: "outlived",
        holder: "earlier",
      }),
    );
    expect(await s.row(id)).toMatchObject({
      declHash: fw?.declHash,
      updateLease: { holder: "later" },
    });
    await s.inComponent((ctx) => ctx.db.patch(id, { updateLease: undefined }));
    // A refused call gives the row back: the next update goes out as
    // soon as its backoff is over, not once the lease runs out.
    s.fake.fail("firewalls.update", 1, FAKE_ERRORS.credentials);
    const next = s.makeFleet({ firewalls: [SSH_AS_WEB] });
    await s.t.run((ctx) => next.tick(ctx));
    await s.settle();
    const refused = await s.row(id);
    expect(refused?.updateFailures).toBe(1);
    expect(refused?.updateLease).toBeUndefined();
    await s.advance(UPDATE_GUARD_MS);
    await s.t.run((ctx) => next.tick(ctx));
    await s.settle();
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(2);
    expect((await s.row(id))?.declHash).toEqual(await firewallHash(SSH_AS_WEB));
  });

  test("a firewall resolved from unknown gets the declared rules", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    s.fake.loseResponse("firewalls.create");
    const id = await s.create({ firewalls: ["web"] });
    await s.settle();
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    expect(fw).toMatchObject({ status: "unknown" });
    // The server waits for it; it is not created without its firewall.
    expect(await s.row(id)).toMatchObject({ status: "requested" });
    expect(callsOf(s.fake, "servers.create")).toEqual([]);
    await s.advance(MINUTE);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect(await s.row(fw?._id as string)).toMatchObject({
      status: "created",
    });
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(1);
    expect(callsOf(s.fake, "firewalls.update")[0]?.args[1]).toEqual({
      inbound: WEB.inbound,
    });
    expect(callsOf(s.fake, "firewalls.create")).toHaveLength(1);
    expect(await s.row(id)).toMatchObject({ status: "created" });
  });

  test("an ambiguous firewall create the provider never made is retried within minutes", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    // The request failed with no reply; the provider made nothing.
    s.fake.fail("firewalls.create", 1, FAKE_ERRORS.transient);
    const id = await s.create({ firewalls: ["web"] });
    await s.settle();
    const first = (await s.rows("resources")).find(
      (r) => r.kind === "firewall",
    );
    expect(first).toMatchObject({ status: "unknown" });
    // The app's cron: a tick a minute.
    for (let i = 0; i < 4; i++) {
      await s.advance(MINUTE);
      await s.t.run((ctx) => s.fleet.tick(ctx));
      await s.settle();
    }
    expect(Date.now() - NOW).toBeLessThan(10 * MINUTE);
    expect(await s.row(first?._id as string)).toMatchObject({
      status: "failed",
    });
    expect(callsOf(s.fake, "firewalls.create")).toHaveLength(2);
    expect(await s.row(id)).toMatchObject({ status: "created" });
    expect(s.fake.resources("firewall")).toHaveLength(1);
  }, 120_000);

  test("a firewall update the provider refuses backs off, recording why", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    await s.created({ firewalls: ["web"] });
    const changed: FirewallDecl = {
      name: "web",
      inbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    };
    const next = s.makeFleet({ firewalls: [changed] });
    s.fake.fail("firewalls.update", 100, FAKE_ERRORS.invalid);
    const gaps: number[] = [];
    let last = 0;
    for (let i = 0; i < 3 * 60; i++) {
      await s.t.run((ctx) => next.tick(ctx));
      await s.settle();
      const n = callsOf(s.fake, "firewalls.update").length;
      if (n > last) {
        gaps.push(Date.now());
        last = n;
      }
      await s.advance(MINUTE);
    }
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    expect(fw?.failure).toMatch(/^validation: /);
    const deltas = gaps.slice(1).map((t, i) => t - (gaps[i] as number));
    // Each wait at least doubles, up to an hour.
    for (let i = 1; i < deltas.length; i++) {
      expect(deltas[i]).toBeGreaterThanOrEqual(
        Math.min(HOUR, (deltas[i - 1] as number) * 2) - 2 * MINUTE,
      );
    }
    expect(Math.max(...deltas)).toBeLessThanOrEqual(HOUR + 2 * MINUTE);
    expect(Math.max(...deltas)).toBeGreaterThanOrEqual(HOUR - 2 * MINUTE);
    // A refusal that can clear on its own is not reported as one for good.
    expect(script.events.filter((e) => e.type === "updateRefused")).toEqual([]);
  }, 180_000);

  test("a firewall redeclared outbound [] where the provider can't deny all is refused once, never sent", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    // The app's cron: a tick a minute, for three hours. Each tick pushes the
    // same config.
    for (let i = 0; i < 3 * 60; i++) {
      await s.t.run((ctx) => denyAll.tick(ctx));
      await s.settle();
      await s.advance(MINUTE);
    }
    expect(callsOf(s.fake, "firewalls.update")).toEqual([]);
    const after = await s.row(fw?._id as string);
    expect(after).toMatchObject({ status: "created", declHash: fw?.declHash });
    expect(after?.failure).toMatch(/^CAPABILITY: /);
    expect(after?.failure).toContain("can't deny all outbound");
    expect(after?.failure).not.toContain("lacks");
    // `tick` no longer rechecks it.
    expect(after?.nextCheckAt).toBeUndefined();
    const refused = script.events.filter((e) => e.type === "updateRefused");
    expect(refused).toEqual([
      { type: "updateRefused", id: fw?._id, reason: after?.failure },
    ]);
    // A create pushes the config too, here one naming another firewall
    // (one naming "web" is refused before it records anything).
    const withSsh = s.makeFleet({
      firewalls: [{ ...WEB, outbound: [] }, SSH],
    });
    const other = await s.created(
      { firewalls: ["ssh"], name: "web-2" },
      withSsh,
    );
    expect(await s.row(other)).toMatchObject({ status: "created" });
    await s.t.run((ctx) => withSsh.tick(ctx));
    await s.settle();
    expect(
      script.events.filter((e) => e.type === "updateRefused"),
    ).toHaveLength(1);
    expect(callsOf(s.fake, "firewalls.update")).toEqual([]);
  }, 180_000);

  test.each([
    ["its current rules", WEB],
    [
      "other rules it can take",
      {
        ...WEB,
        outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
      } satisfies FirewallDecl,
    ],
  ])(
    "a rollout alternating outbound [] with %s reports the refusal once",
    async (_, valid) => {
      const s = setup({
        capabilities: HETZNER_FIREWALLS,
        options: { firewalls: [WEB] },
      });
      await s.created({ firewalls: ["web"] });
      const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
      const other = s.makeFleet({ firewalls: [valid] });
      // Two deployed versions of the app, each ticking.
      for (let i = 0; i < 10; i++) {
        for (const fleet of [denyAll, other]) {
          await s.t.run((ctx) => fleet.tick(ctx));
          await s.settle();
          await s.advance(MINUTE);
        }
      }
      expect(
        script.events.filter((e) => e.type === "updateRefused"),
      ).toHaveLength(1);
    },
  );

  test("a refused firewall is updated once its declaration changes to one the provider can take", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    expect((await s.row(fw?._id as string))?.failure).toContain(
      "can't deny all outbound",
    );
    const egress: FirewallDecl = {
      ...WEB,
      outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    };
    const fixed = s.makeFleet({ firewalls: [egress] });
    await s.t.run((ctx) => fixed.tick(ctx));
    await s.settle();
    const updates = callsOf(s.fake, "firewalls.update");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.args[1]).toEqual({
      inbound: egress.inbound,
      outbound: egress.outbound,
    });
    const after = await s.row(fw?._id as string);
    expect(after?.failure).toBeUndefined();
    expect(after?.declHash).not.toEqual(fw?.declHash);
    expect(after?.nextCheckAt).toBeUndefined();
    // Declaring outbound [] again is refused again, but was reported already.
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(1);
    expect((await s.row(fw?._id as string))?.failure).toContain(
      "can't deny all outbound",
    );
    expect(
      script.events.filter((e) => e.type === "updateRefused"),
    ).toHaveLength(1);
  });

  test("a firewall redeclared with outbound rules where the provider takes none is refused once", async () => {
    const s = setup({
      provider: "vultr",
      capabilities: { firewalls: { attach: "atCreate", outbound: false } },
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const egress = s.makeFleet({
      firewalls: [
        {
          ...WEB,
          outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
        },
      ],
    });
    for (let i = 0; i < 3; i++) {
      await s.t.run((ctx) => egress.tick(ctx));
      await s.settle();
      await s.advance(HOUR);
    }
    expect(callsOf(s.fake, "firewalls.update")).toEqual([]);
    const reason =
      'CAPABILITY: this provider lacks firewalls.outbound, so firewall "web" keeps its rules until its declaration changes';
    expect(await s.row(fw?._id as string)).toMatchObject({ failure: reason });
    expect(script.events.filter((e) => e.type === "updateRefused")).toEqual([
      { type: "updateRefused", id: fw?._id, reason },
    ]);
  });

  test("a refused firewall declared back to its rules is no longer failing", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    expect((await s.row(fw?._id as string))?.failure).toBeDefined();
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect((await s.row(fw?._id as string))?.failure).toBeUndefined();
    expect(callsOf(s.fake, "firewalls.update")).toEqual([]);
  });

  test("an update in flight that lands after a refusal leaves the refusal in place", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const egress: FirewallDecl = {
      ...WEB,
      outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    };
    // Queued, not yet run...
    await s.t.run((ctx) => s.makeFleet({ firewalls: [egress] }).tick(ctx));
    // ...when outbound [] is declared.
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(1);
    const after = await s.row(fw?._id as string);
    expect(after?.failure).toContain("can't deny all outbound");
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(1);
    expect(
      script.events.filter((e) => e.type === "updateRefused"),
    ).toHaveLength(1);
  });

  test("an update whose job is lost after the first refusal of outbound [] dropped its guard is sent on its rules' next push", async () => {
    // The guard (`nextCheckAt`) only holds back pushes of the same rules
    // while their update is in flight; `tick` rechecks under the config it
    // is given, so it could never send these rules under outbound [].
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const egress: FirewallDecl = {
      ...WEB,
      outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    };
    const withEgress = s.makeFleet({ firewalls: [egress] });
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    // The rules' update was queued (its guard set), and its job was lost:
    // it never lands and is never refused.
    await s.inComponent((ctx) =>
      ctx.db.patch(fw?._id as string, {
        nextCheckAt: Date.now() + UPDATE_GUARD_MS,
      }),
    );
    // The first refusal of outbound [] drops the guard.
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    expect((await s.row(fw?._id as string))?.nextCheckAt).toBeUndefined();
    // While only outbound [] is declared, nothing is due: those rules are
    // no longer the declaration.
    for (let i = 0; i < 30; i++) {
      await s.advance(MINUTE);
      await s.t.run((ctx) => denyAll.tick(ctx));
      await s.settle();
    }
    expect(callsOf(s.fake, "firewalls.update")).toEqual([]);
    // Pushed again (the app goes back, or the other version of a rollout
    // ticks), the rules are sent and land.
    await s.t.run((ctx) => withEgress.tick(ctx));
    await s.settle();
    const updates = callsOf(s.fake, "firewalls.update");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.args[1]).toEqual({
      inbound: egress.inbound,
      outbound: egress.outbound,
    });
    const after = await s.row(fw?._id as string);
    expect(after?.declHash).not.toEqual(fw?.declHash);
    expect(after?.failure).toBeUndefined();
    expect(after?.nextCheckAt).toBeUndefined();
    expect(
      script.events.filter((e) => e.type === "updateRefused"),
    ).toHaveLength(1);
  });

  test("an update in flight the provider refuses after the first refusal of outbound [] backs off, then the refusal is shown again", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const egress: FirewallDecl = {
      ...WEB,
      outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    };
    const withEgress = s.makeFleet({ firewalls: [egress] });
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    s.fake.fail("firewalls.update", 1, FAKE_ERRORS.credentials);
    // Queued, not yet run, when outbound [] is first refused.
    await s.t.run((ctx) => withEgress.tick(ctx));
    await s.t.run((ctx) => denyAll.tick(ctx));
    expect((await s.row(fw?._id as string))?.nextCheckAt).toBeUndefined();
    await s.settle();
    // The job ran and was refused: its own backoff, not lost.
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(1);
    const refused = await s.row(fw?._id as string);
    expect(refused?.updateFailures).toBe(1);
    expect(refused?.nextCheckAt).toBe(
      (refused?.updateFailedAt as number) + UPDATE_GUARD_MS,
    );
    expect(refused?.failure).not.toMatch(/^CAPABILITY: /);
    // A rollout: the rules wait out the backoff, then are sent and land.
    await s.advance(MINUTE);
    await s.t.run((ctx) => withEgress.tick(ctx));
    await s.settle();
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(1);
    await s.advance(UPDATE_GUARD_MS);
    await s.t.run((ctx) => withEgress.tick(ctx));
    await s.settle();
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(2);
    const landed = await s.row(fw?._id as string);
    expect(landed?.declHash).not.toEqual(fw?.declHash);
    expect(landed?.failure).toBeUndefined();
    // Ending on outbound []: refused again, not reported again, and the
    // rules that landed stay.
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    const after = await s.row(fw?._id as string);
    expect(after?.declHash).toEqual(landed?.declHash);
    expect(after?.failure).toContain("can't deny all outbound");
    expect(after?.nextCheckAt).toBeUndefined();
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(2);
    expect(
      script.events.filter((e) => e.type === "updateRefused"),
    ).toHaveLength(1);
  });

  test("an update in flight the provider refuses, when the app ends on outbound [], shows the refusal once its backoff is over", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const egress: FirewallDecl = {
      ...WEB,
      outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    };
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    s.fake.fail("firewalls.update", 1, FAKE_ERRORS.credentials);
    await s.t.run((ctx) => s.makeFleet({ firewalls: [egress] }).tick(ctx));
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    expect((await s.row(fw?._id as string))?.updateFailures).toBe(1);
    for (let i = 0; i < 10; i++) {
      await s.advance(MINUTE);
      await s.t.run((ctx) => denyAll.tick(ctx));
      await s.settle();
    }
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(1);
    const after = await s.row(fw?._id as string);
    expect(after?.declHash).toEqual(fw?.declHash);
    expect(after?.failure).toContain("can't deny all outbound");
    expect(after?.nextCheckAt).toBeUndefined();
    expect(
      script.events.filter((e) => e.type === "updateRefused"),
    ).toHaveLength(1);
  });

  test("an update already queued for a declaration the provider can't take is not sent, and tick reports it once", async () => {
    // As 0.1.2 left it: the config recorded, the update queued and backing
    // off, the adapter refusing it each time.
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    const configHash = await recordWithoutTick(s, denyAll);
    await s.inComponent(async (ctx) => {
      await ctx.db.patch(fw?._id as string, {
        failure:
          "CAPABILITY: Hetzner firewalls can't deny all outbound traffic",
        updateFailures: 3,
        nextCheckAt: Date.now() + HOUR,
      });
      await queueUpdate(ctx, fw?._id as string, configHash);
    });
    await s.settle();
    expect(callsOf(s.fake, "firewalls.update")).toEqual([]);
    // The job only stands down; the next config push reports it.
    expect(script.events.filter((e) => e.type === "updateRefused")).toEqual([]);
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    expect(callsOf(s.fake, "firewalls.update")).toEqual([]);
    const after = await s.row(fw?._id as string);
    expect(after?.failure).toContain("can't deny all outbound");
    expect(after?.nextCheckAt).toBeUndefined();
    expect(after?.updateFailures).toBeUndefined();
    expect(
      script.events.filter((e) => e.type === "updateRefused"),
    ).toHaveLength(1);
  });

  test("rules the provider can take are sent at once on a row 0.1.2 left backing off a capability refusal", async () => {
    // As 0.1.2 left a row declared outbound [] on Hetzner: refused by the
    // adapter, backing off an hour. The same deploy declares rules it can
    // take.
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    await s.inComponent((ctx) =>
      ctx.db.patch(fw?._id as string, {
        failure:
          "CAPABILITY: Hetzner firewalls can't deny all outbound traffic: with no outbound rules, all outbound is allowed",
        updateFailures: 5,
        nextCheckAt: Date.now() + HOUR,
      }),
    );
    const egress: FirewallDecl = {
      ...WEB,
      outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    };
    const fixed = s.makeFleet({ firewalls: [egress] });
    await s.t.run((ctx) => fixed.tick(ctx));
    await s.settle();
    const updates = callsOf(s.fake, "firewalls.update");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.args[1]).toEqual({
      inbound: egress.inbound,
      outbound: egress.outbound,
    });
    const after = await s.row(fw?._id as string);
    expect(after?.failure).toBeUndefined();
    expect(after?.updateFailures).toBeUndefined();
    expect(after?.nextCheckAt).toBeUndefined();
    expect(script.events.filter((e) => e.type === "updateRefused")).toEqual([]);
  });

  test("a row 0.1.2 left backing off a capability refusal is cleared when declared back to the rules it has", async () => {
    // Under 0.1.2 the rules landed, then outbound [] was declared and
    // refused, backing off. After the upgrade the app declares the rules
    // the row already has.
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    await s.inComponent((ctx) =>
      ctx.db.patch(fw?._id as string, {
        failure:
          "CAPABILITY: Hetzner firewalls can't deny all outbound traffic: with no outbound rules, all outbound is allowed",
        updateFailures: 5,
        nextCheckAt: Date.now() + HOUR,
      }),
    );
    for (let i = 0; i < 3; i++) {
      await s.t.run((ctx) => s.fleet.tick(ctx));
      await s.settle();
      await s.advance(HOUR);
    }
    expect(callsOf(s.fake, "firewalls.update")).toEqual([]);
    const after = await s.row(fw?._id as string);
    expect(after?.declHash).toEqual(fw?.declHash);
    expect(after?.failure).toBeUndefined();
    expect(after?.updateFailures).toBeUndefined();
    expect(after?.nextCheckAt).toBeUndefined();
    expect(script.events.filter((e) => e.type === "updateRefused")).toEqual([]);
  });

  test("a capability backoff is passed over once: a refusal after it backs off", async () => {
    // Should the provider refuse rules its capabilities say it takes, that
    // refusal backs off like any other, not one send per config push.
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const capability = () => ({
      failure: "CAPABILITY: the provider refused these rules",
      updateFailures: 1,
      nextCheckAt: Date.now() + HOUR,
    });
    await s.inComponent((ctx) => ctx.db.patch(fw?._id as string, capability()));
    const egress = s.makeFleet({
      firewalls: [
        {
          ...WEB,
          outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
        },
      ],
    });
    s.fake.fail("firewalls.update", 1, FAKE_ERRORS.invalid);
    await s.t.run((ctx) => egress.tick(ctx));
    await s.settle();
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(1);
    // Refused again, for capability, as `updateFailed` would note it.
    await s.inComponent((ctx) => ctx.db.patch(fw?._id as string, capability()));
    for (let i = 0; i < 10; i++) {
      await s.t.run((ctx) => egress.tick(ctx));
      await s.settle();
      await s.advance(MINUTE);
    }
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(1);
  });

  test("a job queued for a declaration since replaced reports nothing, and the new one is applied", async () => {
    // A resolve queues an update under the config it carried (force), with
    // the in-flight guard set; the app then declares rules it can take.
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    const stale = await recordWithoutTick(s, denyAll);
    await s.inComponent(async (ctx) => {
      await ctx.db.patch(fw?._id as string, {
        nextCheckAt: Date.now() + UPDATE_GUARD_MS,
      });
      await queueUpdate(ctx, fw?._id as string, stale);
    });
    const egress: FirewallDecl = {
      ...WEB,
      outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    };
    const fixed = s.makeFleet({ firewalls: [egress] });
    // The push is guarded by the queued job, so it queues nothing itself.
    await s.t.run((ctx) => fixed.tick(ctx));
    await s.settle();
    expect(script.events.filter((e) => e.type === "updateRefused")).toEqual([]);
    expect((await s.row(fw?._id as string))?.failure).toBeUndefined();
    // Once the guard it set has passed, the next push applies it.
    await s.advance(UPDATE_GUARD_MS);
    await s.t.run((ctx) => fixed.tick(ctx));
    await s.settle();
    const updates = callsOf(s.fake, "firewalls.update");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.args[1]).toEqual({
      inbound: egress.inbound,
      outbound: egress.outbound,
    });
    expect((await s.row(fw?._id as string))?.failure).toBeUndefined();
    expect(script.events.filter((e) => e.type === "updateRefused")).toEqual([]);
  });

  test("a stale job for a declaration the provider can't take leaves another update's backoff alone", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    const stale = await recordWithoutTick(s, denyAll);
    // A valid update was sent and refused: backing off.
    const backoff = {
      failure: "unauthorized: the token is invalid",
      updateFailures: 2,
      nextCheckAt: Date.now() + 10 * MINUTE,
    };
    await s.inComponent(async (ctx) => {
      await ctx.db.patch(fw?._id as string, backoff);
      await queueUpdate(ctx, fw?._id as string, stale);
    });
    await s.settle();
    expect(callsOf(s.fake, "firewalls.update")).toEqual([]);
    expect(await s.row(fw?._id as string)).toMatchObject(backoff);
    expect(script.events.filter((e) => e.type === "updateRefused")).toEqual([]);
  });

  test("a rollout alternating outbound [] with rules the provider refuses for now keeps their backoff", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    const egress = s.makeFleet({
      firewalls: [
        {
          ...WEB,
          outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
        },
      ],
    });
    // The deny-all version is reported first.
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    s.fake.fail("firewalls.update", 1000, FAKE_ERRORS.credentials);
    // Then both versions tick, a minute apart, for an hour.
    for (let i = 0; i < 30; i++) {
      for (const fleet of [egress, denyAll]) {
        await s.t.run((ctx) => fleet.tick(ctx));
        await s.settle();
        await s.advance(MINUTE);
      }
    }
    // 5, 10, 20 and 40 minutes apart: at most five sends in the hour, not
    // one each time the version that can take them ticks.
    expect(callsOf(s.fake, "firewalls.update").length).toBeLessThanOrEqual(5);
    expect(
      script.events.filter((e) => e.type === "updateRefused"),
    ).toHaveLength(1);
  }, 120_000);

  test("in a rollout, the failure of rules backing off is not hidden by the refusal of outbound []", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    const egress = s.makeFleet({
      firewalls: [
        {
          ...WEB,
          outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
        },
      ],
    });
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    s.fake.fail("firewalls.update", 1000, FAKE_ERRORS.credentials);
    await s.t.run((ctx) => egress.tick(ctx));
    await s.settle();
    const refused = (await s.row(fw?._id as string))?.failure;
    expect(refused).toBeDefined();
    expect(refused).not.toMatch(/^CAPABILITY: /);
    // Both versions tick while the refused rules back off.
    for (let i = 0; i < 2; i++) {
      for (const fleet of [denyAll, egress]) {
        await s.advance(MINUTE);
        await s.t.run((ctx) => fleet.tick(ctx));
        await s.settle();
        expect((await s.row(fw?._id as string))?.failure).toEqual(refused);
      }
    }
    // The rollout ends on outbound []: once the backoff is over, the row
    // shows the refusal, and `tick` no longer rechecks it.
    for (let i = 0; i < 20; i++) {
      await s.advance(MINUTE);
      await s.t.run((ctx) => denyAll.tick(ctx));
      await s.settle();
    }
    const after = await s.row(fw?._id as string);
    expect(after?.failure).toContain("can't deny all outbound");
    expect(after?.nextCheckAt).toBeUndefined();
    expect(
      script.events.filter((e) => e.type === "updateRefused"),
    ).toHaveLength(1);
  });

  test("in a rollout, rules that land after a refused send leave no stale failure", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    const egress = s.makeFleet({
      firewalls: [
        {
          ...WEB,
          outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
        },
      ],
    });
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    s.fake.fail("firewalls.update", 1, FAKE_ERRORS.credentials);
    await s.t.run((ctx) => egress.tick(ctx));
    await s.settle();
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    // The backoff runs out: the rules are queued again, the other version
    // ticks before they are sent, and then they are taken.
    await s.advance(UPDATE_GUARD_MS);
    await s.t.run((ctx) => egress.tick(ctx));
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(2);
    const after = await s.row(fw?._id as string);
    expect(after?.failure).toBeUndefined();
    expect(after?.refusedDeclHash).toBeUndefined();
  });

  test("in a rollout, the first refusal of outbound [] once another update's backoff is due keeps its count", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    const egress = s.makeFleet({
      firewalls: [
        {
          ...WEB,
          outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
        },
      ],
    });
    s.fake.fail("firewalls.update", 1000, FAKE_ERRORS.credentials);
    await s.t.run((ctx) => egress.tick(ctx));
    await s.settle();
    const backoff = await s.row(fw?._id as string);
    expect(backoff?.updateFailures).toBe(1);
    // The backoff falls due; the deny-all version's tick is the first to
    // see the row, well within the two hours a count lives.
    await s.advance(UPDATE_GUARD_MS + MINUTE);
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    const refused = await s.row(fw?._id as string);
    expect(refused).toMatchObject({
      updateFailures: 1,
      updateFailedAt: backoff?.updateFailedAt,
    });
    expect(refused?.refusedDeclHash).toBeDefined();
    expect(refused?.failure).toContain("can't deny all outbound");
    expect(refused?.nextCheckAt).toBeUndefined();
    expect(
      script.events.filter((e) => e.type === "updateRefused"),
    ).toHaveLength(1);
    // The other version's rules are refused again: one more in a row, so
    // the wait doubles.
    await s.t.run((ctx) => egress.tick(ctx));
    await s.settle();
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(2);
    const again = await s.row(fw?._id as string);
    expect(again?.updateFailures).toBe(2);
    expect(again?.nextCheckAt).toBe(
      (again?.updateFailedAt as number) + 2 * UPDATE_GUARD_MS,
    );
  });

  test("the first refusal of outbound [] drops another update's count once it is stale", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    const egress = s.makeFleet({
      firewalls: [
        {
          ...WEB,
          outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
        },
      ],
    });
    s.fake.fail("firewalls.update", 1000, FAKE_ERRORS.credentials);
    await s.t.run((ctx) => egress.tick(ctx));
    await s.settle();
    expect((await s.row(fw?._id as string))?.updateFailures).toBe(1);
    // No refusal for the two hours a count lives.
    await s.advance(UPDATE_FAILURES_STALE_MS + MINUTE);
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    const refused = await s.row(fw?._id as string);
    expect(refused?.refusedDeclHash).toBeDefined();
    expect(refused?.updateFailures).toBeUndefined();
    expect(refused?.updateFailedAt).toBeUndefined();
    // The other version's next refusal starts the count over.
    await s.t.run((ctx) => egress.tick(ctx));
    await s.settle();
    const again = await s.row(fw?._id as string);
    expect(again?.updateFailures).toBe(1);
    expect(again?.nextCheckAt).toBe(
      (again?.updateFailedAt as number) + UPDATE_GUARD_MS,
    );
  });

  test("in a rollout, the first refusal of outbound [] keeps another update's live backoff and count", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    const egress = s.makeFleet({
      firewalls: [
        {
          ...WEB,
          outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
        },
      ],
    });
    // The version that can take its rules ticks first, and is refused.
    s.fake.fail("firewalls.update", 1000, FAKE_ERRORS.credentials);
    await s.t.run((ctx) => egress.tick(ctx));
    await s.settle();
    const backoff = await s.row(fw?._id as string);
    expect(backoff?.updateFailures).toBe(1);
    expect(backoff?.nextCheckAt).toBeGreaterThan(Date.now());
    // Then the deny-all version ticks for the first time, mid-backoff.
    await s.advance(MINUTE);
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    // Reported once; the backoff, its count and its reason stay.
    const refused = await s.row(fw?._id as string);
    expect(refused).toMatchObject({
      nextCheckAt: backoff?.nextCheckAt,
      updateFailures: 1,
      updateFailedAt: backoff?.updateFailedAt,
      failure: backoff?.failure,
    });
    expect(refused?.reportedDeclHashes).toHaveLength(1);
    const events = script.events.filter((e) => e.type === "updateRefused");
    expect(events).toEqual([
      {
        type: "updateRefused",
        id: fw?._id,
        reason: expect.stringContaining("can't deny all outbound"),
      },
    ]);
    // Once that backoff is over, the other version's rules are sent and
    // refused again: one more in a row, not the first.
    await s.advance(UPDATE_GUARD_MS);
    await s.t.run((ctx) => egress.tick(ctx));
    await s.settle();
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(2);
    expect((await s.row(fw?._id as string))?.updateFailures).toBe(2);
    // The rollout ends on outbound []: once that backoff is over too, the
    // row is marked refused with the reason reported, and not rechecked.
    await s.advance(2 * UPDATE_GUARD_MS);
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    const after = await s.row(fw?._id as string);
    const reportedHashes = after?.reportedDeclHashes as string[] | undefined;
    expect(after?.refusedDeclHash).toEqual(reportedHashes?.[0]);
    expect(after?.failure).toEqual(events[0]?.reason);
    expect(after?.nextCheckAt).toBeUndefined();
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(2);
    expect(
      script.events.filter((e) => e.type === "updateRefused"),
    ).toHaveLength(1);
  });

  test("a declared name too long for a name carrier is refused before any write", async () => {
    const s = setup({
      capabilities: { carriers: { firewall: "name", sshKey: "name" } },
      options: {
        firewalls: [{ ...WEB, name: "a-very-long-firewall-name-x" }],
        keySets: [{ name: "a-long-key-set-name-xyzw", publicKeys: [KEY_A] }],
      },
    });
    await expect(
      s.create({ firewalls: ["a-very-long-firewall-name-x"] }),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
    // The key's provider name adds `-<hash8>`.
    await expect(
      s.create({ keySets: ["a-long-key-set-name-xyzw"] }),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
    expect(await s.rows("resources")).toEqual([]);
    expect(s.fake.calls).toEqual([]);
  });

  test("a firewall with outbound rules on a provider without them throws CAPABILITY", async () => {
    const s = setup({
      provider: "vultr",
      capabilities: { firewalls: { attach: "atCreate", outbound: false } },
      options: {
        firewalls: [
          {
            ...WEB,
            outbound: [
              { protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] },
            ],
          },
        ],
      },
    });
    await expect(s.create({ firewalls: ["web"] })).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "firewalls.outbound" },
    });
    expect(await s.rows("resources")).toEqual([]);
    expect(s.fake.calls).toEqual([]);
  });

  test("outbound [] (deny all) on a provider without outbound rules throws CAPABILITY", async () => {
    const s = setup({
      provider: "vultr",
      capabilities: { firewalls: { attach: "atCreate", outbound: false } },
      options: { firewalls: [{ ...WEB, outbound: [] }] },
    });
    await expect(s.create({ firewalls: ["web"] })).rejects.toMatchObject({
      data: {
        code: "CAPABILITY",
        capability: "firewalls.outbound",
        message:
          "this provider can't serve this create: it lacks firewalls.outbound",
      },
    });
    expect(await s.rows("resources")).toEqual([]);
    expect(s.fake.calls).toEqual([]);
  });

  test("outbound [] (deny all) on a provider that can't deny all throws CAPABILITY at the call", async () => {
    const s = setup({
      provider: "hetzner",
      capabilities: {
        firewalls: {
          attach: "atCreate",
          outbound: true,
          denyAllOutbound: false,
        },
      },
      options: { firewalls: [{ ...WEB, outbound: [] }] },
    });
    await expect(s.create({ firewalls: ["web"] })).rejects.toMatchObject({
      data: {
        code: "CAPABILITY",
        capability: "firewalls.outbound",
        // It has outbound rules: what it lacks is deny-all.
        message:
          "this provider can't serve this create: it can't deny all outbound",
      },
    });
    expect(await s.rows("resources")).toEqual([]);
    expect(s.fake.calls).toEqual([]);
    // Outbound rules are fine there.
    const t = setup({
      provider: "hetzner",
      capabilities: {
        firewalls: {
          attach: "atCreate",
          outbound: true,
          denyAllOutbound: false,
        },
      },
      options: {
        firewalls: [
          {
            ...WEB,
            outbound: [
              { protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] },
            ],
          },
        ],
      },
    });
    const id = await t.created({ firewalls: ["web"] });
    expect(await t.row(id)).toMatchObject({ status: "created" });
  });

  test("outbound [] reaches the provider as deny all, not as omitted", async () => {
    const s = setup({ options: { firewalls: [{ ...WEB, outbound: [] }] } });
    await s.created({ firewalls: ["web"] });
    const made = s.fake.calls.filter((c) => c.method === "firewalls.create");
    expect(made).toHaveLength(1);
    expect(made[0]?.args[0]).toMatchObject({ outbound: [] });
  });

  test("an undeclared firewall or key set is refused", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    await expect(s.create({ firewalls: ["db"] })).rejects.toMatchObject({
      data: { code: "VALIDATION" },
    });
    await expect(s.create({ keySets: ["ops"] })).rejects.toMatchObject({
      data: { code: "VALIDATION" },
    });
    expect(await s.rows("resources")).toEqual([]);
  });

  test("a key set materialises one row per key, once per account", async () => {
    const s = setup({
      options: { keySets: [{ name: "ops", publicKeys: [KEY_A, KEY_B] }] },
    });
    await s.create({ keySets: ["ops"] });
    await s.create({ keySets: ["ops"], name: "web-2", location: "loc-b" });
    await s.settle();
    const keys = (await s.rows("resources")).filter((r) => r.kind === "sshKey");
    expect(keys).toHaveLength(2);
    for (const k of keys) {
      expect(k).toMatchObject({ group: "ops", status: "created" });
    }
    expect(callsOf(s.fake, "sshKeys.create")).toHaveLength(2);
    expect(
      callsOf(s.fake, "sshKeys.create")
        .map((c) => argOf<{ publicKey: string }>(c).publicKey)
        .sort(),
    ).toEqual([KEY_A, KEY_B].sort());
    for (const c of callsOf(s.fake, "servers.create")) {
      expect(
        argOf<{ sshKeys: { providerIds: string[] } }>(c).sshKeys.providerIds,
      ).toEqual(keys.map((k) => k.providerId));
    }
  });

  test("linode key set makes no rows", async () => {
    const s = setup({
      provider: "linode",
      capabilities: { sshKeys: "inline", carriers: { sshKey: "none" } },
      options: { keySets: [{ name: "ops", publicKeys: [KEY_A, KEY_B] }] },
    });
    const id = await s.created({ keySets: ["ops"] });
    expect(await s.row(id)).toMatchObject({ status: "created" });
    expect(
      (await s.rows("resources")).filter((r) => r.kind !== "server"),
    ).toEqual([]);
    expect(callsOf(s.fake, "sshKeys.create")).toEqual([]);
    const create = argOf<{
      sshKeys: { providerIds: string[]; inline: string[] };
    }>(callsOf(s.fake, "servers.create")[0]);
    expect(create.sshKeys).toEqual({ providerIds: [], inline: [KEY_A, KEY_B] });
  });

  test("a selectorTag firewall is named in the create call", async () => {
    const s = setup({
      provider: "digitalocean",
      capabilities: { firewalls: { attach: "selectorTag", outbound: true } },
      options: { firewalls: [WEB] },
    });
    const id = await s.created({ firewalls: ["web"] });
    expect(await s.row(id)).toMatchObject({ status: "created" });
    const create = argOf<{ firewallIds: string[] }>(
      callsOf(s.fake, "servers.create")[0],
    );
    expect(create.firewallIds).toEqual([
      s.fake.resources("firewall")[0]?.providerId,
    ]);
    expect(callsOf(s.fake, "firewalls.attach")).toEqual([]);
  });

  test("a GCP-shaped account names its firewalls' selectors in the create, outbound [] included", async () => {
    const s = setup({
      provider: "gcp",
      capabilities: { firewalls: GCP_CAPABILITIES.firewalls },
      options: { firewalls: [WEB, { ...WEB, name: "closed", outbound: [] }] },
    });
    const id = await s.created({ firewalls: ["web", "closed"] });
    expect(await s.row(id)).toMatchObject({ status: "created" });
    const create = argOf<{ firewallIds: string[] }>(
      callsOf(s.fake, "servers.create")[0],
    );
    expect(create.firewallIds).toEqual(
      s.fake.resources("firewall").map((f) => f.providerId),
    );
    expect(create.firewallIds).toHaveLength(2);
    expect(
      argOf<{ outbound?: unknown[] }>(
        callsOf(s.fake, "firewalls.create").find(
          (c) => (c.args[0] as { name: string }).name === "closed",
        ),
      ).outbound,
    ).toEqual([]);
    expect(callsOf(s.fake, "firewalls.attach")).toEqual([]);
  });

  test("an afterCreate firewall attaches after the create", async () => {
    const s = setup({
      capabilities: { firewalls: { attach: "afterCreate", outbound: true } },
      options: { firewalls: [WEB] },
    });
    const id = await s.created({ firewalls: ["web"] });
    expect(await s.row(id)).toMatchObject({ status: "created" });
    const create = argOf<{ firewallIds: string[] }>(
      callsOf(s.fake, "servers.create")[0],
    );
    expect(create.firewallIds).toEqual([]);
    const fw = s.fake.resources("firewall")[0];
    expect(callsOf(s.fake, "firewalls.attach")[0]?.args.slice(0, 2)).toEqual([
      fw?.providerId,
      s.fake.resources("server")[0]?.providerId,
    ]);
  });
});

describe("a firewall declared back to the rules it has", () => {
  /** `WEB` with other rules. */
  const WEB_443: FirewallDecl = {
    name: "web",
    inbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
  };

  /** A firewall made with `WEB`, whose update to `WEB_443` was refused once. */
  async function refusedOnce(s: Setup) {
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const changed = s.makeFleet({ firewalls: [WEB_443] });
    s.fake.fail("firewalls.update", 1, FAKE_ERRORS.credentials);
    await s.t.run((ctx) => changed.tick(ctx));
    await s.settle();
    const refused = await s.row(fw?._id as string);
    expect(refused?.failure).toMatch(/^credentials: /);
    expect(refused?.updateFailures).toBe(1);
    return { id: fw?._id as string, declHash: fw?.declHash, refused };
  }

  test("a refused update's failure clears once its backoff is over, and its count once no refusal follows", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    const { id, declHash, refused } = await refusedOnce(s);
    // The app declares the rules the row has. While the refused update
    // backs off, its reason stays (a rollout may still push it).
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect((await s.row(id))?.failure).toEqual(refused?.failure);
    // Once it is due, the reason goes.
    await s.advance(UPDATE_GUARD_MS);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    const due = await s.row(id);
    expect(due?.declHash).toEqual(declHash);
    expect(due?.failure).toBeUndefined();
    expect(due?.nextCheckAt).toBeUndefined();
    // No refusal follows for longer than the longest backoff: the count of
    // refusals in a row goes too.
    await s.advance(3 * HOUR);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    const clean = await s.row(id);
    expect(clean?.failure).toBeUndefined();
    expect(clean?.updateFailures).toBeUndefined();
    expect(callsOf(s.fake, "firewalls.update")).toHaveLength(1);
  });

  test("a refusal long after the last one backs off from the start", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    const { id } = await refusedOnce(s);
    // Hours later, with no call between, the app declares other rules,
    // refused too: not the second refusal in a row.
    await s.advance(3 * HOUR);
    const later = s.makeFleet({
      firewalls: [
        {
          name: "web",
          inbound: [{ protocol: "tcp", ports: "80", sources: ["0.0.0.0/0"] }],
        },
      ],
    });
    s.fake.fail("firewalls.update", 1, FAKE_ERRORS.credentials);
    await s.t.run((ctx) => later.tick(ctx));
    await s.settle();
    const row = await s.row(id);
    expect(row?.updateFailures).toBe(1);
    expect((row?.nextCheckAt as number) - (row?.updateFailedAt as number)).toBe(
      UPDATE_GUARD_MS,
    );
  });

  test("a failure another path wrote stays", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    const { id } = await refusedOnce(s);
    // A refused delete (another fleet's firewall, say) writes its own.
    const foreign = "FOREIGN: this firewall does not carry this fleet's id";
    await s.inComponent((ctx) => ctx.db.patch(id, { failure: foreign }));
    await s.advance(3 * HOUR);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect((await s.row(id))?.failure).toBe(foreign);
  });

  test("a failure backing off keeps its reason under a refusal mark another version left", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const id = fw?._id as string;
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    // Reported once, then declared away for a while.
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    const egress = s.makeFleet({
      firewalls: [
        {
          ...WEB,
          outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
        },
      ],
    });
    s.fake.fail("firewalls.update", 1000, FAKE_ERRORS.credentials);
    // A second version queues its rules; before the update runs, the first
    // pushes outbound [] again (marked, not reported).
    await s.t.run((ctx) => egress.tick(ctx));
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    const refused = await s.row(id);
    expect(refused?.failure).toMatch(/^credentials: /);
    expect(refused?.updateFailures).toBe(1);
    // A third declares the row's own rules while the update backs off.
    await s.advance(MINUTE);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect((await s.row(id))?.failure).toEqual(refused?.failure);
  });

  test("a 0.3.0 refusal mark's own reason clears once the rules declared are the row's own", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const id = fw?._id as string;
    // As 0.3.0's `refuseForGood` left it: marked, its reason with no
    // `updateFailure`, nothing backing off.
    await s.inComponent((ctx) =>
      ctx.db.patch(id, {
        refusedDeclHash: "another",
        failure:
          'CAPABILITY: this provider can\'t deny all outbound (firewalls.outbound), so firewall "web" keeps its rules until its declaration changes',
        reportedDeclHashes: ["another"],
      }),
    );
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    const row = await s.row(id);
    expect(row?.failure).toBeUndefined();
    expect(row?.refusedDeclHash).toBeUndefined();
  });

  test("a 0.3.0 refusal mark over a reason still backing off keeps the reason", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const id = fw?._id as string;
    // As 0.3.0 could leave it: another declaration's mark, and an update
    // refused at run time with a CAPABILITY reason, backing off.
    const reason = "CAPABILITY: the adapter refused it at run time";
    await s.inComponent((ctx) =>
      ctx.db.patch(id, {
        refusedDeclHash: "another",
        failure: reason,
        updateFailures: 1,
        nextCheckAt: Date.now() + UPDATE_GUARD_MS,
        reportedDeclHashes: ["another"],
      }),
    );
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect((await s.row(id))?.failure).toBe(reason);
  });

  test("an update's own ownership refusal stays", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const id = fw?._id as string;
    // As `updateFailed` writes it when the firewall isn't this fleet's.
    const foreign =
      "FOREIGN: this firewall does not carry this fleet's id; not updated";
    await s.inComponent((ctx) =>
      ctx.db.patch(id, {
        failure: foreign,
        updateFailure: foreign,
        updateFailures: 1,
        updateFailedAt: Date.now(),
      }),
    );
    await s.advance(3 * HOUR);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect((await s.row(id))?.failure).toBe(foreign);
  });

  test("a count of refusals 0.3.0 left goes once no refusal follows", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const id = fw?._id as string;
    // As 0.3.0's `updateFailed` left it: no time of the refusal.
    await s.inComponent((ctx) =>
      ctx.db.patch(id, {
        failure: "credentials: the token is invalid",
        updateFailures: 3,
      }),
    );
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect((await s.row(id))?.updateFailures).toBe(3);
    await s.advance(3 * HOUR);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect((await s.row(id))?.updateFailures).toBeUndefined();
  });

  test("in a rollout, rules the provider refuses for now keep backing off while the other version declares the row's own", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    await s.created({ firewalls: ["web"] });
    const changed = s.makeFleet({ firewalls: [WEB_443] });
    const sends: number[] = [];
    s.fake.onCall = (call) => {
      if (call.method === "firewalls.update") sends.push(Date.now());
    };
    s.fake.fail("firewalls.update", 1000, FAKE_ERRORS.credentials);
    // Both versions tick, five minutes apart, for four hours.
    for (let i = 0; i < 24; i++) {
      for (const fleet of [changed, s.fleet]) {
        await s.t.run((ctx) => fleet.tick(ctx));
        await s.settle();
        await s.advance(5 * MINUTE);
      }
    }
    const gaps = sends.slice(1).map((at, i) => at - (sends[i] as number));
    // 5, 10, 20, 40 minutes apart, then the hour: never sent again sooner
    // than the backoff before it.
    expect(sends.length).toBeLessThanOrEqual(8);
    for (let i = 1; i < gaps.length; i++) {
      expect(gaps[i]).toBeGreaterThanOrEqual(gaps[i - 1] as number);
    }
    expect(gaps.at(-1)).toBeGreaterThanOrEqual(UPDATE_BACKOFF_MAX_MS);
    expect(script.events.filter((e) => e.type === "updateRefused")).toEqual([]);
  }, 120_000);
});

describe("tick on created rows", () => {
  test("a created row of a kind with nothing due is warned about, then cleared", async () => {
    // No boot script, so the server has no boot deadline to watch.
    const s = setup({ options: { bootScript: undefined } });
    const warns: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warns.push(args.join(" "));
    });
    const id = await s.created();
    await s.inComponent((ctx) => ctx.db.patch(id, { nextCheckAt: NOW }));
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect((await s.row(id))?.nextCheckAt).toBeUndefined();
    expect(warns.some((w) => w.includes(id) && w.includes("server"))).toBe(
      true,
    );
  });
});

describe("tick on expired firewall update leases", () => {
  /** A `created` firewall `web` (rules already as declared) and its row id. */
  async function firewallRow(s: Setup) {
    await s.created({ firewalls: ["web"] });
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    return fw?._id as string;
  }

  test("an expired lease no update reaches is cleared by the next tick", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    const id = await firewallRow(s);
    // An update whose action died left its lease; the rules already
    // match, so no later update of this firewall ever comes.
    await s.inComponent((ctx) =>
      ctx.db.patch(id, {
        updateLease: { holder: "dead", until: Date.now() - SECOND },
      }),
    );
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect((await s.row(id))?.updateLease).toBeUndefined();
    expect(callsOf(s.fake, "firewalls.update")).toEqual([]);
  });

  test("an expired lease on a row no longer created, or no longer declared, is cleared", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    const id = await firewallRow(s);
    await s.inComponent((ctx) =>
      ctx.db.patch(id, {
        status: "deleted",
        updateLease: { holder: "dead", until: Date.now() - SECOND },
      }),
    );
    await s.t.run((ctx) => s.makeFleet({ firewalls: [] }).tick(ctx));
    await s.settle();
    expect((await s.row(id))?.updateLease).toBeUndefined();
  });

  test("a live lease is left to the update that holds it", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    const id = await firewallRow(s);
    const until = Date.now() + 10 * SECOND;
    await s.inComponent((ctx) =>
      ctx.db.patch(id, { updateLease: { holder: "live", until } }),
    );
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle(5 * SECOND);
    expect((await s.row(id))?.updateLease).toEqual({ holder: "live", until });
    // Its own update still records its rules and gives it back.
    const configHash = (await s.row(id))?.configHash as string;
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.materialise.setDeclHash, {
        rowId: id,
        configHash,
        declHash: "its-own",
        holder: "live",
      }),
    );
    expect(await s.row(id)).toMatchObject({ declHash: "its-own" });
    expect((await s.row(id))?.updateLease).toBeUndefined();
  });

  test("one tick clears at most EXPIRED_LEASE_BATCH leases; the next tick the rest", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    const id = await firewallRow(s);
    const fw = await s.row(id);
    const { _id, _creationTime, ...fields } = fw as Record<string, unknown>;
    void _id;
    void _creationTime;
    const until = Date.now() - SECOND;
    await s.inComponent(async (ctx) => {
      await ctx.db.patch(id, { updateLease: { holder: "dead", until } });
      for (let i = 0; i < EXPIRED_LEASE_BATCH; i++) {
        await ctx.db.insert("resources", {
          ...fields,
          token: `copy-${i}`,
          status: "deleted",
          updateLease: { holder: `dead-${i}`, until },
        });
      }
    });
    const leased = async () =>
      (await s.rows("resources")).filter((r) => r.updateLease !== undefined)
        .length;
    expect(await leased()).toBe(EXPIRED_LEASE_BATCH + 1);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect(await leased()).toBe(1);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect(await leased()).toBe(0);
  });
});

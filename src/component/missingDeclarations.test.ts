/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { MINUTE, NOW, setup } from "../../test/harness.js";
import { FAKE_ERRORS, type FakeCall } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import type { AdapterContext, ProviderFirewall } from "../providers/types.js";
import type { FirewallDecl } from "../shared/types.js";
import { MAX_BATCH } from "../shared/types.js";
import { internal } from "./_generated/api.js";
import { missingBatch } from "./sweep.js";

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

type Setup = ReturnType<typeof setup>;

const WEB: FirewallDecl = {
  name: "web",
  inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
};
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIkeyA ops@a";
const DECLARED = {
  firewalls: [WEB],
  keySets: [{ name: "ops", publicKeys: [KEY] }],
};
const NOTHING = {} as AdapterContext;
const MISSING = "missing: the provider no longer lists it";

const callsOf = (s: Setup, method: string): FakeCall[] =>
  s.fake.calls.filter((c) => c.method === method);

/** A server made with the `web` firewall and the `ops` key set, past the consistency window. */
async function made(s: Setup, name = "web-1") {
  const server = await s.created({
    name,
    firewalls: ["web"],
    keySets: ["ops"],
  });
  await s.advance(5 * MINUTE);
  const rows = await s.rows("resources");
  const firewall = rows.find(
    (r) => r.kind === "firewall" && r.status === "created",
  );
  const key = rows.find((r) => r.kind === "sshKey" && r.status === "created");
  return {
    server,
    firewall: firewall?._id as string,
    firewallId: firewall?.providerId as string,
    key: key?._id as string,
    keyId: key?.providerId as string,
  };
}

/** Runs a sweep to the end. */
async function sweep(s: Setup) {
  await s.t.run((ctx) => s.fleet.sweep(ctx));
  await s.settle();
}

const statusEvents = (id: string) =>
  script.events.filter((e) => e.type === "status" && e.id === id);

describe("a declared firewall or key set the sweep finds missing", () => {
  test("its rows go deleted, and the next create makes both afresh", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    await s.fake.sshKeys?.delete(NOTHING, m.keyId);
    await sweep(s);
    for (const id of [m.firewall, m.key]) {
      const row = await s.row(id);
      expect(row).toMatchObject({
        status: "deleted",
        deletedAt: expect.any(Number),
        desired: { present: false },
        failure: MISSING,
        observed: { missing: true },
      });
      expect(statusEvents(id)).toContainEqual({
        type: "status",
        id,
        status: "deleted",
        previous: "created",
      });
      // The finding and its event stay as before.
      const findings = (await s.rows("sweepFindings")).filter(
        (f) => f.id === id,
      );
      expect(findings).toEqual([
        expect.objectContaining({ action: "reported", reason: MISSING }),
      ]);
      expect(script.events).toContainEqual(
        expect.objectContaining({ type: "sweepReported", id, reason: MISSING }),
      );
    }
    // The server is untouched.
    expect((await s.row(m.server))?.status).toBe("created");

    const next = await s.created({
      name: "web-2",
      firewalls: ["web"],
      keySets: ["ops"],
    });
    expect((await s.row(next))?.status).toBe("created");
    const firewalls = s.fake.resources("firewall");
    const keys = s.fake.resources("sshKey");
    expect(firewalls).toHaveLength(1);
    expect(keys).toHaveLength(1);
    expect(firewalls[0]?.providerId).not.toBe(m.firewallId);
    expect(keys[0]?.providerId).not.toBe(m.keyId);
    const create = callsOf(s, "servers.create").at(-1)?.args[0] as {
      firewallIds: string[];
      sshKeys: { providerIds: string[] };
    };
    expect(create.firewallIds).toEqual([firewalls[0]?.providerId]);
  });

  test("a page of declared rows stays within a mutation's writes", () => {
    // A patch, a finding, the sweepReported enqueue and the confirming
    // read's enqueue: 2 + 3 + 3 a row, with room for the run's own writes.
    expect(missingBatch("firewall") * 8).toBeLessThanOrEqual(MAX_BATCH - 100);
    expect(missingBatch("sshKey") * 8).toBeLessThanOrEqual(MAX_BATCH - 100);
    expect(missingBatch("server") * 5).toBeLessThanOrEqual(MAX_BATCH - 100);
  });

  test("a protected row goes deleted too", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.inComponent((ctx) => ctx.db.patch(m.firewall, { protected: true }));
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    await sweep(s);
    expect((await s.row(m.firewall))?.status).toBe("deleted");
  });

  test("a firewall the listing left out but a read still finds stays", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    const group = s.fake.firewalls;
    if (!group) throw new Error("no firewalls");
    const list = group.list;
    group.list = async (ctx, f) => {
      const page = await list(ctx, f);
      return {
        ...page,
        items: page.items.filter(
          (i: ProviderFirewall) => i.providerId !== m.firewallId,
        ),
      };
    };
    await sweep(s);
    const row = await s.row(m.firewall);
    expect(row).toMatchObject({
      status: "created",
      observed: { missing: true },
    });
    expect(row?.failure).toBeUndefined();
    expect(
      callsOf(s, "firewalls.get").filter((c) => c.args[0] === m.firewallId),
    ).toHaveLength(1);
  });

  test("a read that is refused confirms nothing", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    s.fake.fail("firewalls.get", 10, FAKE_ERRORS.credentials);
    await sweep(s);
    expect((await s.row(m.firewall))?.status).toBe("created");
  });

  test("a dry run moves nothing and reads nothing", async () => {
    const s = setup({ options: { ...DECLARED, sweep: { dryRun: true } } });
    const m = await made(s);
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    await s.fake.sshKeys?.delete(NOTHING, m.keyId);
    await sweep(s);
    expect((await s.row(m.firewall))?.status).toBe("created");
    expect((await s.row(m.key))?.status).toBe("created");
    expect(callsOf(s, "firewalls.get")).toEqual([]);
    expect(callsOf(s, "sshKeys.get")).toEqual([]);
  });

  test("an adopted row, another fleet's row and a server are only reported", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.inComponent((ctx) => ctx.db.patch(m.firewall, { adopted: true }));
    await s.inComponent((ctx) => ctx.db.patch(m.key, { fleetId: "prod" }));
    const serverId = (await s.row(m.server))?.providerId as string;
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    await s.fake.sshKeys?.delete(NOTHING, m.keyId);
    await s.fake.servers.delete(NOTHING, serverId);
    await sweep(s);
    for (const id of [m.firewall, m.key, m.server]) {
      expect(await s.row(id)).toMatchObject({
        status: "created",
        observed: { missing: true },
      });
    }
    expect(callsOf(s, "firewalls.get")).toEqual([]);
    expect(callsOf(s, "sshKeys.get")).toEqual([]);
  });
});

describe("forgetting a declared row", () => {
  test("only a created declared row of this fleet, for the id read, past the window", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    const fw = await s.row(m.firewall);
    const forget = (providerId = m.firewallId) =>
      s.inComponent((ctx) =>
        ctx.runMutation(internal.resources.forgetMissing, {
          rowId: m.firewall,
          configHash: fw?.configHash as string,
          providerId,
          reason: "notFound: gone",
        }),
      );
    const cases: [string, Record<string, unknown>][] = [
      ["adopted", { adopted: true }],
      ["another fleet's", { fleetId: "prod" }],
      ["not created", { status: "deleting" }],
      ["no group", { group: undefined }],
      ["just made", { madeAt: Date.now() - 1000 }],
    ];
    for (const [, patch] of cases) {
      await s.inComponent((ctx) => ctx.db.patch(m.firewall, patch));
      expect(await forget()).toBe(false);
      await s.inComponent((ctx) =>
        ctx.db.patch(m.firewall, {
          adopted: fw?.adopted,
          fleetId: fw?.fleetId,
          status: fw?.status,
          group: fw?.group,
          madeAt: fw?.madeAt,
        }),
      );
    }
    expect(await forget("fw-other")).toBe(false);
    expect((await s.row(m.firewall))?.status).toBe("created");
    // A server row is never forgotten.
    const server = await s.row(m.server);
    expect(
      await s.inComponent((ctx) =>
        ctx.runMutation(internal.resources.forgetMissing, {
          rowId: m.server,
          configHash: server?.configHash as string,
          providerId: server?.providerId as string,
          reason: "notFound: gone",
        }),
      ),
    ).toBe(false);
    expect(await forget()).toBe(true);
    expect(await s.row(m.firewall)).toMatchObject({
      status: "deleted",
      failure: "notFound: gone",
    });
    // Twice: the second does nothing.
    expect(await forget()).toBe(false);
    expect(statusEvents(m.firewall)).toHaveLength(1);
  });
});

describe("a create refused because a declared firewall or key is gone", () => {
  test("the dead rows go deleted; the create fails; the next one makes them afresh", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    await s.fake.sshKeys?.delete(NOTHING, m.keyId);
    const refused = await s.created({
      name: "web-2",
      firewalls: ["web"],
      keySets: ["ops"],
    });
    const failed = await s.row(refused);
    expect(failed?.status).toBe("failed");
    expect(failed?.failure).toMatch(/^notFound: /);
    for (const id of [m.firewall, m.key]) {
      expect(await s.row(id)).toMatchObject({
        status: "deleted",
        failure: failed?.failure,
        observed: { missing: true },
      });
      expect(statusEvents(id)).toContainEqual({
        type: "status",
        id,
        status: "deleted",
        previous: "created",
      });
    }
    const next = await s.created({
      name: "web-3",
      firewalls: ["web"],
      keySets: ["ops"],
    });
    expect((await s.row(next))?.status).toBe("created");
    expect(s.fake.resources("firewall")).toHaveLength(1);
    expect(s.fake.resources("sshKey")).toHaveLength(1);
  });

  test("the create is failed before anything is looked up", async () => {
    // So a lookup or a forget that throws (or the action's time limit)
    // can't leave a refused create to be taken as ambiguous.
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.fake.sshKeys?.delete(NOTHING, m.keyId);
    const seen: unknown[] = [];
    s.fake.onCall = async (call) => {
      if (call.method === "sshKeys.get") {
        const rows = await s.rows("resources");
        seen.push(rows.find((r) => r.name === "web-2")?.status);
      }
    };
    await s.created({ name: "web-2", firewalls: ["web"], keySets: ["ops"] });
    expect(seen).toEqual(["failed"]);
    expect((await s.row(m.key))?.status).toBe("deleted");
  });

  test("only the row the provider no longer has goes", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.fake.sshKeys?.delete(NOTHING, m.keyId);
    await s.created({ name: "web-2", firewalls: ["web"], keySets: ["ops"] });
    expect((await s.row(m.key))?.status).toBe("deleted");
    expect((await s.row(m.firewall))?.status).toBe("created");
  });

  test("a row made within the consistency window is not looked up", async () => {
    const s = setup({ options: DECLARED });
    const server = await s.created({ firewalls: ["web"], keySets: ["ops"] });
    expect((await s.row(server))?.status).toBe("created");
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    await s.fake.firewalls?.delete(NOTHING, fw?.providerId as string);
    const gets = callsOf(s, "firewalls.get").length;
    await s.created({ name: "web-2", firewalls: ["web"], keySets: ["ops"] });
    expect(callsOf(s, "firewalls.get")).toHaveLength(gets);
    expect((await s.row(fw?._id as string))?.status).toBe("created");
  });

  test("a lookup that is refused, or finds the object, moves nothing", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    // Refused for not found with both objects still there.
    s.fake.fail("servers.create", 1, FAKE_ERRORS.notFound);
    await s.created({ name: "web-2", firewalls: ["web"], keySets: ["ops"] });
    expect(
      callsOf(s, "firewalls.get").filter((c) => c.args[0] === m.firewallId),
    ).toHaveLength(1);
    expect((await s.row(m.firewall))?.status).toBe("created");
    expect((await s.row(m.key))?.status).toBe("created");
    // Gone, but the lookup is refused.
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    s.fake.fail("firewalls.get", 1, FAKE_ERRORS.credentials);
    const refused = await s.created({
      name: "web-3",
      firewalls: ["web"],
      keySets: ["ops"],
    });
    expect((await s.row(refused))?.status).toBe("failed");
    expect((await s.row(m.firewall))?.status).toBe("created");
  });

  test("a refusal of another class looks nothing up", async () => {
    const s = setup({ options: DECLARED });
    await made(s);
    const gets = callsOf(s, "firewalls.get").length;
    s.fake.fail("servers.create", 1, FAKE_ERRORS.invalid);
    await s.created({ name: "web-2", firewalls: ["web"], keySets: ["ops"] });
    expect(callsOf(s, "firewalls.get")).toHaveLength(gets);
    expect(callsOf(s, "sshKeys.get")).toEqual([]);
  });

  test("a region create refused so fails without failing over", async () => {
    const s = setup({
      options: {
        ...DECLARED,
        regions: [
          {
            name: "eu",
            candidates: [
              { account: "main", location: "loc-a", serverType: "small" },
              { account: "main", location: "loc-b", serverType: "small" },
            ],
          },
        ],
      },
    });
    const m = await made(s);
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    const creates = callsOf(s, "servers.create").length;
    const id = await s.t.run((ctx) =>
      s.fleet.createServer(ctx, {
        region: "eu",
        image: { base: "debian" },
        name: "web-2",
        firewalls: ["web"],
      }),
    );
    await s.settle();
    expect(callsOf(s, "servers.create")).toHaveLength(creates + 1);
    expect((await s.row(id))?.status).toBe("failed");
    expect(
      (await s.rows("resources")).filter((r) => r.attemptOf === id),
    ).toEqual([]);
    expect((await s.row(m.firewall))?.status).toBe("deleted");
  });

  test("an afterCreate firewall is not looked up", async () => {
    const s = setup({
      capabilities: { firewalls: { attach: "afterCreate", outbound: true } },
      options: DECLARED,
    });
    const m = await made(s);
    await s.fake.sshKeys?.delete(NOTHING, m.keyId);
    const gets = callsOf(s, "firewalls.get").length;
    await s.created({ name: "web-2", firewalls: ["web"], keySets: ["ops"] });
    expect(callsOf(s, "firewalls.get")).toHaveLength(gets);
    expect((await s.row(m.key))?.status).toBe("deleted");
    expect((await s.row(m.firewall))?.status).toBe("created");
  });
});

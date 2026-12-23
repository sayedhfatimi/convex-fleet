/// <reference types="vite/client" />
import { setImmediate as realImmediate } from "node:timers";
import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { MINUTE, NOW, setup } from "../../test/harness.js";
import { FAKE_ERRORS, type FakeCall } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import type { AdapterContext, ProviderFirewall } from "../providers/types.js";
import type { FirewallDecl } from "../shared/types.js";
import { MAX_BATCH } from "../shared/types.js";
import { internal } from "./_generated/api.js";
import { listingServers } from "./calls.js";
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
const KEY_B = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIkeyB ops@b";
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

  test("a firewall or key no longer declared is only reported, never moved or made again", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    // The app drops `web`, and moves `ops` to another key.
    const now = s.makeFleet({
      firewalls: [],
      keySets: [{ name: "ops", publicKeys: [KEY_B] }],
    });
    await s.t.run((ctx) => now.tick(ctx));
    await s.settle();
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    await s.fake.sshKeys?.delete(NOTHING, m.keyId);
    await s.t.run((ctx) => now.sweep(ctx));
    await s.settle();
    for (const id of [m.firewall, m.key]) {
      const row = await s.row(id);
      expect(row).toMatchObject({
        status: "created",
        observed: { missing: true },
      });
      expect(row?.failure).toBeUndefined();
    }
    expect(callsOf(s, "firewalls.create")).toHaveLength(1);
    expect(
      script.events.filter((e) => e.type === "firewallAttachFailed"),
    ).toEqual([]);
    expect((await s.row(m.server))?.failure).toBeUndefined();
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
    // Under a config that no longer declares it.
    const dropped = s.makeFleet({ firewalls: [] });
    await s.t.run((ctx) => dropped.tick(ctx));
    const droppedHash = (await s.rows("config")).find(
      (c) => (c.config as { firewalls?: unknown[] }).firewalls?.length === 0,
    )?.hash as string;
    expect(
      await s.inComponent((ctx) =>
        ctx.runMutation(internal.resources.forgetMissing, {
          rowId: m.firewall,
          configHash: droppedHash,
          providerId: m.firewallId,
          reason: "notFound: gone",
        }),
      ),
    ).toBe(false);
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

describe("servers re-attached to a firewall made again", () => {
  const attachedTo = (s: Setup, firewallId: unknown) =>
    s.fake.resources("firewall").find((f) => f.providerId === firewallId)
      ?.serverIds ?? [];
  const fwEvents = () =>
    script.events.filter((e) => e.type === "firewallAttachFailed");
  /** The firewall rows now live (created) in the register. */
  const liveFirewalls = async (s: Setup) =>
    (await s.rows("resources")).filter(
      (r) => r.kind === "firewall" && r.status === "created",
    );

  test("every live server listing it gets the new firewall, and lists the new row", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    const second = await s.created({ name: "web-2", firewalls: ["web"] });
    await s.inComponent((ctx) => ctx.db.patch(second, { status: "booted" }));
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    await sweep(s);
    const fresh = await liveFirewalls(s);
    expect(fresh).toHaveLength(1);
    const newRow = fresh[0];
    expect(newRow?._id).not.toBe(m.firewall);
    for (const id of [m.server, second]) {
      const server = await s.row(id);
      expect(server?.firewalls).toEqual([newRow?._id]);
      expect(attachedTo(s, newRow?.providerId)).toContain(server?.providerId);
    }
    expect(fwEvents()).toEqual([]);
    // Nothing more to do on the next sweep.
    const creates = callsOf(s, "firewalls.create").length;
    await sweep(s);
    expect(callsOf(s, "firewalls.create")).toHaveLength(creates);
  });

  test("a create refused for it also re-attaches the servers that list it", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    await s.created({ name: "web-2", firewalls: ["web"] });
    await s.settle();
    const newRow = (await liveFirewalls(s))[0];
    expect((await s.row(m.server))?.firewalls).toEqual([newRow?._id]);
  });

  test("nothing is made again when no live server lists it", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.t.run((ctx) => s.fleet.delete(ctx, m.server));
    await s.settle();
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    const creates = callsOf(s, "firewalls.create").length;
    await sweep(s);
    expect((await s.row(m.firewall))?.status).toBe("deleted");
    expect(callsOf(s, "firewalls.create")).toHaveLength(creates);
  });

  test("a refused attach raises firewallAttachFailed, and the server keeps the old row", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    s.fake.fail("firewalls.attach", 1, FAKE_ERRORS.invalid);
    await sweep(s);
    const server = await s.row(m.server);
    expect(server?.firewalls).toEqual([m.firewall]);
    expect(server?.failure).toMatch(/^attach: validation: /);
    expect(fwEvents()).toEqual([
      {
        type: "firewallAttachFailed",
        id: m.server,
        reason: String(server?.failure).slice("attach: ".length),
      },
    ]);
  });

  test("a re-make that fails raises firewallAttachFailed on each server", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    s.fake.fail("firewalls.create", 1, FAKE_ERRORS.invalid);
    await sweep(s);
    const server = await s.row(m.server);
    expect(server?.firewalls).toEqual([m.firewall]);
    expect(server?.failure).toMatch(
      /^attach: the firewall could not be made again: /,
    );
    expect(fwEvents()).toEqual([
      {
        type: "firewallAttachFailed",
        id: m.server,
        reason: expect.stringMatching(
          /^the firewall could not be made again: /,
        ),
      },
    ]);
    // The app's next create makes it afresh.
    const next = await s.created({ name: "web-2", firewalls: ["web"] });
    expect((await s.row(next))?.status).toBe("created");
  });

  test("a re-make waits for a create making the same firewall, then attaches it", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    // Another create is making the firewall when the re-make runs.
    const old = await s.row(m.firewall);
    const token = "remake0000000001";
    const making = await s.inComponent((ctx) =>
      ctx.db.insert("resources", {
        ...(stripped(old) as object),
        status: "creating",
        token,
        providerId: undefined,
        observed: undefined,
        createdAt: Date.now(),
        madeAt: Date.now(),
      }),
    );
    await sweep(s);
    expect((await s.row(m.firewall))?.status).toBe("deleted");
    expect((await s.row(m.server))?.firewalls).toEqual([m.firewall]);
    // That create lands.
    const made2 = s.fake.seed("firewall", {
      name: "web",
      carrier: { fleetId: "dev", token },
    });
    await s.inComponent((ctx) =>
      ctx.db.patch(making, {
        status: "created",
        providerId: made2.providerId,
      }),
    );
    await s.advance(MINUTE);
    expect((await s.row(m.server))?.firewalls).toEqual([making]);
    expect(attachedTo(s, made2.providerId)).toContain(
      (await s.row(m.server))?.providerId,
    );
    expect(fwEvents()).toEqual([]);
  });

  test("a server deleted before its attach lands is left alone", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    s.fake.onCall = async (call) => {
      if (call.method === "firewalls.create") {
        await s.inComponent((ctx) =>
          ctx.db.patch(m.server, { status: "deleting" }),
        );
      }
    };
    await sweep(s);
    expect((await s.row(m.server))?.firewalls).toEqual([m.firewall]);
    expect(callsOf(s, "firewalls.attach")).toEqual([]);
    expect(fwEvents()).toEqual([]);
  });

  test("an attach retried after its reply was lost lands once, with no event", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    s.fake.loseResponse("firewalls.attach");
    await sweep(s);
    const newRow = (await liveFirewalls(s))[0];
    expect((await s.row(m.server))?.firewalls).toEqual([newRow?._id]);
    expect(callsOf(s, "firewalls.attach")).toHaveLength(2);
    expect(fwEvents()).toEqual([]);
  });

  test("a successful re-attach clears the attach failure an earlier try left", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.inComponent((ctx) =>
      ctx.db.patch(m.server, {
        failure: "attach: the firewall could not be made again: earlier",
      }),
    );
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    await sweep(s);
    const server = await s.row(m.server);
    expect(server?.firewalls).not.toEqual([m.firewall]);
    expect(server?.failure).toBeUndefined();
  });

  test("a re-make that fails passes over a server no longer live", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    const second = await s.created({ name: "web-2", firewalls: ["web"] });
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    s.fake.fail("firewalls.create", 1, FAKE_ERRORS.invalid);
    s.fake.onCall = async (call) => {
      if (call.method === "firewalls.create") {
        await s.inComponent((ctx) =>
          ctx.db.patch(second, { status: "deleting" }),
        );
      }
    };
    await sweep(s);
    expect(fwEvents().map((e) => e.id)).toEqual([m.server]);
    expect((await s.row(second))?.failure).toBeUndefined();
  });

  test("a re-make whose retries run out raises firewallAttachFailed on each server", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    const fw = await s.row(m.firewall);
    await s.inComponent((ctx) =>
      ctx.db.patch(m.firewall, {
        status: "deleted",
        observed: { state: "missing", at: Date.now(), missing: true },
      }),
    );
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.calls.remakeDone, {
        workId: "w" as never,
        context: { rowId: m.firewall, configHash: fw?.configHash as string },
        result: { kind: "failed", error: "boom" },
      }),
    );
    await s.settle();
    expect(fwEvents()).toEqual([
      {
        type: "firewallAttachFailed",
        id: m.server,
        reason:
          "the firewall could not be made again: the job ran out of retries: boom",
      },
    ]);
    expect((await s.row(m.server))?.failure).toBe(
      "attach: the firewall could not be made again: the job ran out of retries: boom",
    );
  });

  test("a refusal of an attach another job already landed is no failure", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    const server = await s.row(m.server);
    // Another job swapped the server to the new row already.
    const old = await s.row(m.firewall);
    const fresh = await s.inComponent((ctx) =>
      ctx.db.insert("resources", {
        ...(stripped(old) as object),
        token: "remake0000000002",
      } as never),
    );
    await s.inComponent((ctx) =>
      ctx.db.patch(m.server, { firewalls: [fresh] }),
    );
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.resources.attachFailed, {
        rowId: m.server,
        configHash: server?.configHash as string,
        reason: "validation: already attached",
        step: "firewall",
        firewall: fresh,
      }),
    );
    await s.settle();
    expect((await s.row(m.server))?.failure).toBeUndefined();
    expect(fwEvents()).toEqual([]);
  });

  test("a server that becomes created re-attaches only itself", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    const first = await s.row(m.server);
    // The firewall went missing (no re-make ran yet), and a second server
    // listing it is being created.
    await s.inComponent((ctx) =>
      ctx.db.patch(m.firewall, {
        status: "deleted",
        observed: { state: "missing", at: Date.now(), missing: true },
      }),
    );
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    const second = await s.inComponent((ctx) =>
      ctx.db.insert("resources", {
        ...(stripped(first) as object),
        name: "web-2",
        token: "second0000000001",
        status: "creating",
        providerId: undefined,
      } as never),
    );
    const seeded = s.fake.seed("server", {
      name: "web-2",
      carrier: { fleetId: "dev", token: "second0000000001" },
    });
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.resources.markCreated, {
        rowId: second,
        configHash: first?.configHash as string,
        providerId: seeded.providerId,
        state: "running",
      }),
    );
    await s.settle();
    expect(callsOf(s, "firewalls.attach").map((c) => c.args[1])).toEqual([
      seeded.providerId,
    ]);
    expect((await s.row(m.server))?.firewalls).toEqual([m.firewall]);
    expect((await s.row(second))?.firewalls).not.toEqual([m.firewall]);
  });

  test("a re-attach clears only a failed re-make's failure, not another attach's", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.inComponent((ctx) =>
      ctx.db.patch(m.server, { failure: "attach: validation: the IP" }),
    );
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    await sweep(s);
    const server = await s.row(m.server);
    expect(server?.firewalls).not.toEqual([m.firewall]);
    expect(server?.failure).toBe("attach: validation: the IP");
  });

  test("a failed re-make passes over a server another job already re-attached", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    const server = await s.row(m.server);
    await s.inComponent((ctx) =>
      ctx.db.patch(m.server, { firewalls: [m.key as never] }),
    );
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.resources.attachFailed, {
        rowId: m.server,
        configHash: server?.configHash as string,
        reason: "the firewall could not be made again: gave up waiting",
        step: "firewall",
        replaces: m.firewall as never,
      }),
    );
    await s.settle();
    expect((await s.row(m.server))?.failure).toBeUndefined();
    expect(fwEvents()).toEqual([]);
  });

  test("an afterCreate firewalls step passes over a row forgotten as missing", async () => {
    const s = setup({
      capabilities: { firewalls: { attach: "afterCreate", outbound: true } },
      options: DECLARED,
    });
    const m = await made(s);
    const fwRow = await s.row(m.firewall);
    const group = s.fake.servers;
    const create = group.create;
    let held = false;
    group.create = async (ctx, input) => {
      const out = await create(ctx, input);
      if (!held) {
        held = true;
        await s.fake.firewalls?.delete(NOTHING, m.firewallId);
        await s.inComponent((c) =>
          c.runMutation(internal.resources.forgetMissing, {
            rowId: m.firewall,
            configHash: fwRow?.configHash as string,
            providerId: m.firewallId,
            reason: MISSING,
          }),
        );
      }
      return out;
    };
    const second = await s.created({ name: "web-2", firewalls: ["web"] });
    await s.settle();
    const row = await s.row(second);
    expect(row?.firewalls).not.toEqual([m.firewall]);
    expect(row?.failure).toBeUndefined();
    expect(fwEvents()).toEqual([]);
  });

  test("a re-make under a config that no longer declares the firewall makes nothing and raises nothing", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    await s.inComponent((ctx) =>
      ctx.db.patch(m.firewall, {
        status: "deleted",
        observed: { state: "missing", at: Date.now(), missing: true },
      }),
    );
    await s.fake.firewalls?.delete(NOTHING, m.firewallId);
    await s.t.run((ctx) => s.makeFleet({ firewalls: [] }).tick(ctx));
    const dropped = (await s.rows("config")).find(
      (c) => (c.config as { firewalls?: unknown[] }).firewalls?.length === 0,
    )?.hash as string;
    await s.inComponent((ctx) =>
      (
        ctx as unknown as {
          scheduler: {
            runAfter(ms: number, ref: unknown, args: unknown): Promise<unknown>;
          };
        }
      ).scheduler.runAfter(0, internal.calls.remakeFirewall, {
        rowId: m.firewall,
        configHash: dropped,
      }),
    );
    await s.settle();
    expect(callsOf(s, "firewalls.create")).toHaveLength(1);
    expect(fwEvents()).toEqual([]);
    expect((await s.row(m.server))?.failure).toBeUndefined();
  });

  test("a server whose create was in flight when the row went is re-attached once created", async () => {
    // As on GCP, where a create names the firewall by tag and isn't refused.
    const s = setup({ options: DECLARED });
    const m = await made(s);
    const fwRow = await s.row(m.firewall);
    const group = s.fake.servers;
    const create = group.create;
    let held = false;
    group.create = async (ctx, input) => {
      const out = await create(ctx, input);
      if (!held) {
        held = true;
        // After the create took the old firewall, it goes, and the sweep
        // forgets it, before the create is recorded.
        await s.fake.firewalls?.delete(NOTHING, m.firewallId);
        await s.inComponent((c) =>
          c.runMutation(internal.resources.forgetMissing, {
            rowId: m.firewall,
            configHash: fwRow?.configHash as string,
            providerId: m.firewallId,
            reason: MISSING,
          }),
        );
        // The re-make runs, and re-attaches the first server, before this
        // create is recorded: it can't see this server yet.
        for (let i = 0; i < 400; i++) {
          const first = await s.row(m.server);
          if ((first?.firewalls as string[] | undefined)?.[0] !== m.firewall) {
            break;
          }
          vi.advanceTimersByTime(100);
          await new Promise((r) => realImmediate(r));
        }
        expect((await s.row(m.server))?.firewalls).not.toEqual([m.firewall]);
      }
      return out;
    };
    const second = await s.created({ name: "web-2", firewalls: ["web"] });
    await s.settle();
    const newRow = (await liveFirewalls(s))[0];
    for (const id of [m.server, second]) {
      const server = await s.row(id);
      expect(server?.status).toBe("created");
      expect(server?.firewalls).toEqual([newRow?._id]);
      expect(attachedTo(s, newRow?.providerId)).toContain(server?.providerId);
    }
  });
});

/** A row without its system fields, to copy it. */
function stripped(row: Record<string, unknown> | null) {
  const { _id, _creationTime, ...rest } = row ?? {};
  return rest as Record<string, unknown>;
}

describe("the servers a re-make looks at", () => {
  test("a named server is read on its own, not found by paging the account", async () => {
    const s = setup({ options: DECLARED });
    const m = await made(s);
    const old = (await s.row(m.firewall)) as never;
    const server = (await s.row(m.server)) as Record<string, unknown>;
    const asked: string[] = [];
    const ctx = {
      runQuery: async (ref: unknown, args: Record<string, unknown>) => {
        asked.push(getFunctionName(ref as never));
        if ("id" in args) return server;
        return { ids: [m.server], isDone: true, continueCursor: "" };
      },
    } as never;
    expect(await listingServers(ctx, old, m.server as never)).toEqual([
      m.server,
    ]);
    expect(asked).toEqual(["resources:loadRow"]);
    // One that no longer lists the row, or isn't live, is not taken.
    server.status = "deleting";
    expect(await listingServers(ctx, old, m.server as never)).toEqual([]);
    server.status = "created";
    server.firewalls = [];
    expect(await listingServers(ctx, old, m.server as never)).toEqual([]);
  });
});

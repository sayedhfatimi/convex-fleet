/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { MINUTE, NOW, SECOND, setup } from "../../test/harness.js";
import { createFakeAdapter, FAKE_ERRORS } from "../providers/fake.js";
import { registerAdapter, resetAdapters } from "../providers/registry.js";
import { internal } from "./_generated/api.js";
import { REFRESH_STALE_MS } from "./resources.js";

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

const gets = (s: Setup, method = "servers.get") =>
  s.fake.calls.filter((c) => c.method === method).length;

const refresh = (s: Setup, id: string) =>
  s.t.run((ctx) => s.fleet.refresh(ctx, id));

const info = (s: Setup, id: string) => s.t.run((ctx) => s.fleet.get(ctx, id));

/** A created server, past the consistency window. */
async function settled(
  s: Setup,
  name = "web-1",
  input: Record<string, unknown> = {},
) {
  const id = await s.created({ name, ...input });
  await s.advance(2 * MINUTE);
  const providerId = (await s.row(id))?.providerId as string;
  return { id, providerId };
}

/**
 * The `web` firewall's rules redeclared and their update refused (expired
 * credentials): backing off, the refusal on the row (`updateFailed`).
 */
async function refuseUpdate(s: Setup, fwId: string): Promise<string> {
  const changed = s.makeFleet({
    firewalls: [
      {
        name: "web",
        inbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
      },
    ],
  });
  s.fake.fail("firewalls.update", 1, FAKE_ERRORS.credentials);
  await s.t.run((ctx) => changed.tick(ctx));
  await s.settle(10 * SECOND);
  const row = await s.row(fwId);
  expect(row?.updateFailure).toBe(row?.failure);
  expect(row?.nextCheckAt).toBeGreaterThan(Date.now());
  return row?.failure as string;
}

describe("refresh", () => {
  test("a created server's IP and state follow the provider", async () => {
    const s = setup();
    const { id, providerId } = await settled(s);
    s.fake.update("server", providerId, { state: "off", ipv4: "198.51.100.9" });
    await refresh(s, id);
    await s.settle();
    expect(gets(s)).toBe(1);
    const after = await info(s, id);
    expect(after).toMatchObject({
      status: "created",
      ip: "198.51.100.9",
      observed: { state: "off", at: expect.any(Number) },
    });
    // An instance stopped with no public IPv4: the row's ip goes too.
    s.fake.update("server", providerId, { ipv4: undefined });
    await refresh(s, id);
    await s.settle();
    expect(await info(s, id)).not.toHaveProperty("ip");
  });

  test("a read that lands after a newer observation writes nothing", async () => {
    const s = setup();
    const { id } = await settled(s);
    // While the read is out, a power call lands and records `off`.
    s.fake.onCall = async (call) => {
      if (call.method !== "servers.get") return;
      vi.advanceTimersByTime(SECOND);
      await s.inComponent((ctx) =>
        ctx.db.patch(id, {
          observed: { state: "off", at: Date.now() },
          failure: "busy: the power call was refused",
        }),
      );
    };
    await refresh(s, id);
    await s.settle();
    expect(gets(s)).toBe(1);
    const after = await s.row(id);
    expect(after?.observed).toMatchObject({ state: "off" });
    expect(after?.failure).toBe("busy: the power call was refused");
    expect(after?.refreshQueuedAt).toBeUndefined();
  });

  test("a found resource clears observed.missing and a failure an earlier read wrote", async () => {
    const s = setup();
    const { id } = await settled(s);
    await s.inComponent((ctx) =>
      ctx.db.patch(id, {
        observed: {
          state: "missing",
          at: NOW,
          missing: true,
          missingSince: NOW,
        },
      }),
    );
    // An earlier refresh's read is refused.
    s.fake.fail("servers.get", 1, FAKE_ERRORS.credentials);
    await refresh(s, id);
    await s.settle();
    expect((await s.row(id))?.failure).toMatch(/^credentials: /);
    await s.advance(MINUTE);
    await refresh(s, id);
    await s.settle();
    const after = await info(s, id);
    expect(after?.observed).toEqual({
      state: "running",
      at: expect.any(Number),
    });
    expect(after?.failure).toBeUndefined();
  });

  test("a miss marks observed.missing, with no status change and no event", async () => {
    const s = setup();
    const { id, providerId } = await settled(s);
    const events = script.events.length;
    await s.fake.servers.delete({} as never, providerId);
    await refresh(s, id);
    await s.settle();
    const after = await info(s, id);
    expect(after?.status).toBe("created");
    expect(after?.observed).toMatchObject({ state: "missing", missing: true });
    expect(script.events.length).toBe(events);
  });

  test("a miss just after the create writes nothing", async () => {
    const s = setup();
    const id = await s.created();
    const before = await s.row(id);
    expect(Date.now() - (before?.madeAt as number)).toBeLessThan(MINUTE);
    await s.fake.servers.delete({} as never, before?.providerId as string);
    await refresh(s, id);
    await s.settle(10 * SECOND);
    expect(gets(s)).toBe(1);
    expect((await s.row(id))?.observed).toEqual(before?.observed);
  });

  test("a resource carrying another fleet's id notes FOREIGN and writes nothing else", async () => {
    const s = setup();
    const { id } = await settled(s);
    const other = s.fake.seed("server", {
      state: "off",
      ipv4: "203.0.113.50",
      carrier: { fleetId: "prod", token: "prodtoken0000001" },
    });
    await s.inComponent((ctx) =>
      ctx.db.patch(id, { providerId: other.providerId }),
    );
    const before = await s.row(id);
    await refresh(s, id);
    await s.settle();
    const after = await s.row(id);
    expect(after?.failure).toMatch(/^FOREIGN: /);
    expect(after?.ip).toEqual(before?.ip);
    expect(after?.observed).toEqual(before?.observed);
  });

  test("a resource with no fleet id on a row that should carry one notes FOREIGN and writes nothing else", async () => {
    const s = setup();
    const { id } = await settled(s);
    // Its labels stripped, or the id now names someone else's server.
    const bare = s.fake.seed("server", {
      state: "off",
      ipv4: "203.0.113.51",
      carrier: null,
    });
    await s.inComponent((ctx) =>
      ctx.db.patch(id, { providerId: bare.providerId }),
    );
    const before = await s.row(id);
    await refresh(s, id);
    await s.settle();
    const after = await s.row(id);
    expect(after?.failure).toMatch(/^FOREIGN: /);
    expect(after?.ip).toEqual(before?.ip);
    expect(after?.observed).toEqual(before?.observed);
  });

  test("a resource of a kind that carries no fleet id is read on its row's own fleet id", async () => {
    const s = setup({
      capabilities: {
        carriers: { reservedIp: "none" },
      },
    });
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    await s.advance(2 * MINUTE);
    await refresh(s, ipId);
    await s.settle();
    const after = await s.row(ipId);
    expect(after?.failure).toBeUndefined();
    expect(after?.observed).toMatchObject({ state: "unattached" });
  });

  test("a found read keeps a firewall update's refusal, and clears a read's", async () => {
    const s = setup({
      options: {
        firewalls: [
          {
            name: "web",
            inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
          },
        ],
      },
    });
    await s.created({ firewalls: ["web"] });
    await s.advance(2 * MINUTE);
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const fwId = fw?._id as string;
    const refused = await refuseUpdate(s, fwId);
    await refresh(s, fwId);
    await s.settle();
    expect(await s.row(fwId)).toMatchObject({
      failure: refused,
      observed: { state: "present" },
    });
  });

  test("a found read keeps a failure another path wrote", async () => {
    const s = setup();
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    // The server's reserved IP attach is refused: not a read's failure.
    s.fake.fail("reservedIps.attach", 1, FAKE_ERRORS.invalid);
    const { id } = await settled(s, "web-1", { reservedIp: ipId });
    const refused = (await s.row(id))?.failure;
    expect(refused).toMatch(/^attach: /);
    await refresh(s, id);
    await s.settle();
    expect(await s.row(id)).toMatchObject({
      failure: refused,
      observed: { state: "running" },
    });
  });

  test("a power refusal noted while the read is out stays", async () => {
    const s = setup();
    const { id } = await settled(s);
    const refused = "busy: the power call was refused";
    s.fake.onCall = async (call) => {
      if (call.method !== "servers.get") return;
      vi.advanceTimersByTime(SECOND);
      // `noteFailure`'s write: the reason only, no observation.
      await s.inComponent((ctx) => ctx.db.patch(id, { failure: refused }));
    };
    await refresh(s, id);
    await s.settle();
    expect((await s.row(id))?.failure).toBe(refused);
  });

  test("a power refusal noted while the read is out isn't overwritten by FOREIGN", async () => {
    const s = setup();
    const { id } = await settled(s);
    const other = s.fake.seed("server", {
      carrier: { fleetId: "prod", token: "prodtoken0000002" },
    });
    await s.inComponent((ctx) =>
      ctx.db.patch(id, { providerId: other.providerId }),
    );
    const refused = "busy: the power call was refused";
    s.fake.onCall = async (call) => {
      if (call.method !== "servers.get") return;
      await s.inComponent((ctx) => ctx.db.patch(id, { failure: refused }));
    };
    await refresh(s, id);
    await s.settle();
    expect((await s.row(id))?.failure).toBe(refused);
  });

  test("a refused read doesn't replace a firewall update's refusal", async () => {
    const s = setup({
      options: {
        firewalls: [
          {
            name: "web",
            inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
          },
        ],
      },
    });
    await s.created({ firewalls: ["web"] });
    await s.advance(2 * MINUTE);
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    const fwId = fw?._id as string;
    const refused = await refuseUpdate(s, fwId);
    s.fake.fail("firewalls.get", 1, FAKE_ERRORS.invalid);
    await refresh(s, fwId);
    await s.settle();
    expect((await s.row(fwId))?.failure).toBe(refused);
    // Nor does a later found read clear it.
    await refresh(s, fwId);
    await s.settle();
    expect((await s.row(fwId))?.failure).toBe(refused);
  });

  test("a read refused after a power refusal was noted keeps the power refusal", async () => {
    const s = setup();
    const { id } = await settled(s);
    const refused = "busy: the power call was refused";
    s.fake.onCall = async (call) => {
      if (call.method !== "servers.get") return;
      await s.inComponent((ctx) => ctx.db.patch(id, { failure: refused }));
    };
    s.fake.fail("servers.get", 1, FAKE_ERRORS.invalid);
    await refresh(s, id);
    await s.settle();
    expect((await s.row(id))?.failure).toBe(refused);
  });

  test("another path's failure with a read's old text isn't taken for the read's", async () => {
    const s = setup();
    const { id } = await settled(s);
    s.fake.fail("servers.get", 1, FAKE_ERRORS.credentials);
    await refresh(s, id);
    await s.settle();
    const reason = (await s.row(id))?.failure as string;
    expect(reason).toMatch(/^credentials: /);
    // A power call is refused the same way, through `noteFailure`.
    const row = await s.row(id);
    await s.inComponent((ctx) =>
      ctx.runMutation(internal.resources.noteFailure, {
        rowId: id,
        configHash: row?.configHash as string,
        reason,
      }),
    );
    await refresh(s, id);
    await s.settle();
    expect((await s.row(id))?.failure).toBe(reason);
  });

  test("FOREIGN doesn't replace a failure another path wrote", async () => {
    const s = setup();
    const { id } = await settled(s);
    const other = s.fake.seed("server", {
      carrier: { fleetId: "prod", token: "prodtoken0000003" },
    });
    const attach = "unauthorized: the reserved IP's attach was refused";
    await s.inComponent((ctx) =>
      ctx.db.patch(id, { providerId: other.providerId, failure: attach }),
    );
    await refresh(s, id);
    await s.settle();
    expect((await s.row(id))?.failure).toBe(attach);
  });

  test("a found read drops a read's stale mark once another path cleared its failure", async () => {
    const s = setup();
    const { id } = await settled(s);
    s.fake.fail("servers.get", 1, FAKE_ERRORS.credentials);
    await refresh(s, id);
    await s.settle();
    expect((await s.row(id))?.readFailure).toMatch(/^credentials: /);
    // Another path cleared the failure (an update landing, say).
    await s.inComponent((ctx) => ctx.db.patch(id, { failure: undefined }));
    await s.advance(MINUTE);
    await refresh(s, id);
    await s.settle();
    expect((await s.row(id))?.readFailure).toBeUndefined();
  });

  test("a read a newer refresh replaced writes nothing", async () => {
    const s = setup();
    const { id } = await settled(s);
    const newer = "credentials: the newer read was refused";
    s.fake.onCall = async (call) => {
      if (call.method !== "servers.get") return;
      // Taken for lost, it was replaced by a newer refresh, whose read
      // was refused before this one lands.
      vi.advanceTimersByTime(SECOND);
      await s.inComponent((ctx) =>
        ctx.db.patch(id, {
          refreshQueuedAt: Date.now(),
          failure: newer,
          readFailure: newer,
        }),
      );
    };
    s.fake.update("server", (await s.row(id))?.providerId as string, {
      state: "off",
    });
    await refresh(s, id);
    await s.settle(10 * SECOND);
    const after = await s.row(id);
    expect(after?.failure).toBe(newer);
    expect(after?.observed).toMatchObject({ state: "running" });
  });

  test("a refusal of a read a newer refresh replaced writes nothing", async () => {
    const s = setup();
    const { id } = await settled(s);
    const newer = "credentials: the newer read was refused";
    s.fake.onCall = async (call) => {
      if (call.method !== "servers.get") return;
      vi.advanceTimersByTime(SECOND);
      await s.inComponent((ctx) =>
        ctx.db.patch(id, {
          refreshQueuedAt: Date.now(),
          failure: newer,
          readFailure: newer,
        }),
      );
    };
    s.fake.fail("servers.get", 1, FAKE_ERRORS.invalid);
    await refresh(s, id);
    await s.settle(10 * SECOND);
    expect((await s.row(id))?.failure).toBe(newer);
  });

  test("an adopted row whose resource never carried a fleet id notes FOREIGN and writes nothing else", async () => {
    const s = setup();
    const { id } = await settled(s);
    const bare = s.fake.seed("server", {
      state: "off",
      ipv4: "203.0.113.52",
      carrier: null,
    });
    await s.inComponent((ctx) =>
      ctx.db.patch(id, { providerId: bare.providerId, adopted: true }),
    );
    const before = await s.row(id);
    await refresh(s, id);
    await s.settle();
    const after = await s.row(id);
    expect(after?.failure).toMatch(/^FOREIGN: /);
    expect(after?.ip).toEqual(before?.ip);
    expect(after?.observed).toEqual(before?.observed);
  });

  test("an unknown row reaches created as tick would", async () => {
    const s = setup();
    s.fake.loseResponse("servers.create");
    const id = await s.created();
    expect((await s.row(id))?.status).toBe("unknown");
    await refresh(s, id);
    await s.settle(10 * SECOND);
    const server = s.fake.resources("server")[0];
    expect(await info(s, id)).toMatchObject({
      status: "created",
      providerId: server?.providerId,
    });
    expect(
      s.fake.calls.filter((c) => c.method === "servers.findByToken"),
    ).toHaveLength(1);
  });

  test("a row with nothing to read, or another fleet's, queues nothing", async () => {
    const s = setup();
    const requested = await s.create({ name: "web-1" });
    await refresh(s, requested);
    expect((await s.row(requested))?.refreshQueuedAt).toBeUndefined();
    await s.settle();
    const { id: deleted } = await settled(s, "web-2");
    await s.t.run((ctx) => s.fleet.delete(ctx, deleted));
    await s.settle();
    expect((await s.row(deleted))?.status).toBe("deleted");
    const { id: imported } = await settled(s, "web-3");
    await s.inComponent((ctx) => ctx.db.patch(imported, { fleetId: "prod" }));
    const before = gets(s);
    await refresh(s, deleted);
    await refresh(s, imported);
    await s.settle();
    expect(gets(s)).toBe(before);
    expect((await s.row(deleted))?.refreshQueuedAt).toBeUndefined();
    expect((await s.row(imported))?.refreshQueuedAt).toBeUndefined();
  });

  test("an id that is no row refuses NOT_FOUND", async () => {
    const s = setup();
    await expect(refresh(s, "nope")).rejects.toThrow(/NOT_FOUND|no resource/);
  });

  test("a region create's id refreshes its latest attempt", async () => {
    const s = setup({
      options: {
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
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    const id = await s.t.run((ctx) =>
      s.fleet.createServer(ctx, {
        region: "eu",
        image: { base: "debian" },
        name: "web-1",
      }),
    );
    await s.settle();
    await s.advance(2 * MINUTE);
    const latest = await info(s, id);
    expect(latest?.id).not.toBe(id);
    s.fake.update("server", latest?.providerId as string, { state: "off" });
    await refresh(s, id);
    await s.settle();
    const get = s.fake.calls.find((c) => c.method === "servers.get");
    expect(get?.args[0]).toBe(latest?.providerId);
    expect((await info(s, latest?.id as string))?.observed?.state).toBe("off");
  });

  test("a second refresh while one is queued queues nothing; one after it ends does", async () => {
    const s = setup();
    const { id } = await settled(s);
    await refresh(s, id);
    await refresh(s, id);
    await s.settle();
    expect(gets(s)).toBe(1);
    expect((await s.row(id))?.refreshQueuedAt).toBeUndefined();
    await refresh(s, id);
    await s.settle();
    expect(gets(s)).toBe(2);
  });

  test("a read queued again for a Retry-After keeps holding off repeats", async () => {
    const s = setup();
    const { id } = await settled(s);
    s.fake.fail("servers.get", 1, {
      ...FAKE_ERRORS.rateLimited,
      retryAfter: 120,
    });
    await refresh(s, id);
    // The first read is refused and queued again for two minutes on.
    await s.settle(10 * SECOND);
    expect(gets(s)).toBe(1);
    await refresh(s, id);
    await s.settle(10 * SECOND);
    expect(gets(s)).toBe(1);
    await s.advance(3 * MINUTE);
    expect(gets(s)).toBe(2);
    await refresh(s, id);
    await s.settle();
    expect(gets(s)).toBe(3);
  });

  test("a read whose retries run out is noted, and lets the next refresh through", async () => {
    const s = setup();
    const { id } = await settled(s);
    s.fake.fail("servers.get", 10, FAKE_ERRORS.transient);
    await refresh(s, id);
    await s.settle();
    const after = await s.row(id);
    expect(after?.failure).toMatch(/^the refresh ran out of retries: /);
    expect(after?.refreshQueuedAt).toBeUndefined();
    const tried = gets(s);
    await refresh(s, id);
    await s.settle();
    expect(gets(s)).toBeGreaterThan(tried);
  });

  test("a read whose stamp was replaced notes nothing when its retries run out", async () => {
    const s = setup();
    const { id } = await settled(s);
    s.fake.fail("servers.get", 10, FAKE_ERRORS.transient);
    await refresh(s, id);
    // A later refresh replaced the stamp (this one taken for lost).
    const later = Date.now() + MINUTE;
    await s.inComponent((ctx) => ctx.db.patch(id, { refreshQueuedAt: later }));
    await s.settle();
    const after = await s.row(id);
    expect(after?.failure).toBeUndefined();
    expect(after?.refreshQueuedAt).toBe(later);
  });

  test("a read whose stamp was replaced isn't queued again", async () => {
    const s = setup();
    const { id } = await settled(s);
    s.fake.fail("servers.get", 1, {
      ...FAKE_ERRORS.rateLimited,
      retryAfter: 120,
    });
    await refresh(s, id);
    // A later refresh's read stands for the row now.
    const later = Date.now() + MINUTE;
    await s.inComponent((ctx) => ctx.db.patch(id, { refreshQueuedAt: later }));
    await s.settle(10 * SECOND);
    await s.advance(3 * MINUTE);
    expect(gets(s)).toBe(1);
    expect((await s.row(id))?.refreshQueuedAt).toBe(later);
  });

  test("a stamp left by a lost job holds off repeats only until it is stale", async () => {
    const s = setup();
    const { id } = await settled(s);
    await s.inComponent((ctx) =>
      ctx.db.patch(id, { refreshQueuedAt: Date.now() - MINUTE }),
    );
    await refresh(s, id);
    await s.settle();
    expect(gets(s)).toBe(0);
    await s.inComponent((ctx) =>
      ctx.db.patch(id, {
        refreshQueuedAt: Date.now() - REFRESH_STALE_MS - SECOND,
      }),
    );
    await refresh(s, id);
    await s.settle();
    expect(gets(s)).toBe(1);
  });

  test("a reserved IP reads attached or unattached, a firewall present", async () => {
    const s = setup({
      options: {
        firewalls: [
          {
            name: "web",
            inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
          },
        ],
      },
    });
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.created({ firewalls: ["web"] });
    await s.advance(2 * MINUTE);
    const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
    await refresh(s, ipId);
    await refresh(s, fw?._id as string);
    await s.settle();
    expect((await info(s, ipId))?.observed?.state).toBe("unattached");
    expect((await s.row(fw?._id as string))?.observed).toEqual({
      state: "present",
      at: expect.any(Number),
    });
    // Bound to a server, it reads attached.
    await s.created({ name: "web-2", reservedIp: ipId });
    await s.advance(2 * MINUTE);
    await refresh(s, ipId);
    await s.settle();
    expect((await info(s, ipId))?.observed?.state).toBe("attached");
  });

  test("a booted server is read by its provider id, and stays booted", async () => {
    const s = setup();
    const { id, providerId } = await settled(s);
    await s.inComponent((ctx) => ctx.db.patch(id, { status: "booted" }));
    s.fake.update("server", providerId, { state: "off" });
    await refresh(s, id);
    await s.settle();
    expect(gets(s)).toBe(1);
    expect(await info(s, id)).toMatchObject({
      status: "booted",
      observed: { state: "off" },
    });
  });

  test("a booted server with no provider id is looked up by its token, and stays booted", async () => {
    const s = setup();
    s.fake.loseResponse("servers.create");
    const id = await s.created();
    await s.inComponent((ctx) => ctx.db.patch(id, { status: "booted" }));
    await refresh(s, id);
    await s.settle(10 * SECOND);
    const server = s.fake.resources("server")[0];
    expect(await info(s, id)).toMatchObject({
      status: "booted",
      providerId: server?.providerId,
    });
    expect(
      s.fake.calls.filter((c) => c.method === "servers.findByToken"),
    ).toHaveLength(1);
  });

  test("a row that starts deleting while its read is queued gets nothing written, and its stamp goes", async () => {
    const s = setup();
    const { id } = await settled(s);
    const before = await s.row(id);
    await refresh(s, id);
    expect((await s.row(id))?.refreshQueuedAt).toBeDefined();
    await s.inComponent((ctx) => ctx.db.patch(id, { status: "deleting" }));
    await s.settle();
    expect(gets(s)).toBe(0);
    const after = await s.row(id);
    expect(after?.observed).toEqual(before?.observed);
    expect(after?.refreshQueuedAt).toBeUndefined();
  });

  test("a created image is read through the image poll", async () => {
    const s = setup();
    const { id: server } = await settled(s);
    const image = await s.t.run((ctx) =>
      s.fleet.snapshot(ctx, { server, name: "golden" }),
    );
    await s.settle();
    await s.advance(2 * MINUTE);
    expect((await s.row(image))?.status).toBe("created");
    const before = gets(s, "images.get");
    await refresh(s, image);
    await s.settle();
    expect(gets(s, "images.get")).toBe(before + 1);
    expect((await s.row(image))?.refreshQueuedAt).toBeUndefined();
  });

  test("a kind its adapter has no group for refuses CAPABILITY, writing nothing", async () => {
    const s = setup();
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    // An adapter registered later that has no reserved IPs.
    registerAdapter(
      "hetzner",
      createFakeAdapter({
        provider: "hetzner",
        capabilities: { reservedIps: false },
      }),
    );
    await expect(refresh(s, ipId)).rejects.toThrow(/reservedIps/);
    expect((await s.row(ipId))?.refreshQueuedAt).toBeUndefined();
  });
});

describe("refresh's outcome", () => {
  test("queued, then alreadyQueued while its read is out, then queued again once it ends", async () => {
    const s = setup();
    const { id } = await settled(s);
    expect(await refresh(s, id)).toBe("queued");
    expect(await refresh(s, id)).toBe("alreadyQueued");
    await s.settle();
    expect(gets(s)).toBe(1);
    expect(await refresh(s, id)).toBe("queued");
  });

  test("queued for an unknown row's lookup and a created image's poll", async () => {
    const s = setup();
    s.fake.loseResponse("servers.create");
    const unknown = await s.created({ name: "web-1" });
    expect((await s.row(unknown))?.status).toBe("unknown");
    expect(await refresh(s, unknown)).toBe("queued");
    await s.settle(10 * SECOND);
    const { id: server } = await settled(s, "web-2");
    const image = await s.t.run((ctx) =>
      s.fleet.snapshot(ctx, { server, name: "golden" }),
    );
    await s.settle();
    await s.advance(2 * MINUTE);
    expect(await refresh(s, image)).toBe("queued");
  });

  test("nothingToRead for every status with nothing to read", async () => {
    const s = setup();
    const { id } = await settled(s);
    for (const status of [
      "requested",
      "creating",
      "deleting",
      "deleted",
      "failed",
    ] as const) {
      await s.inComponent((ctx) => ctx.db.patch(id, { status }));
      expect(await refresh(s, id)).toBe("nothingToRead");
      expect((await s.row(id))?.refreshQueuedAt).toBeUndefined();
    }
  });

  test("a row that ended while its read was out has nothingToRead, not alreadyQueued", async () => {
    const s = setup();
    const { id } = await settled(s);
    expect(await refresh(s, id)).toBe("queued");
    await s.inComponent((ctx) => ctx.db.patch(id, { status: "deleting" }));
    expect((await s.row(id))?.refreshQueuedAt).toBeDefined();
    expect(await refresh(s, id)).toBe("nothingToRead");
  });

  test("otherFleet for another fleet's row, before nothingToRead and alreadyQueued", async () => {
    const s = setup();
    const { id } = await settled(s);
    await s.inComponent((ctx) => ctx.db.patch(id, { fleetId: "prod" }));
    expect(await refresh(s, id)).toBe("otherFleet");
    await s.inComponent((ctx) =>
      ctx.db.patch(id, { refreshQueuedAt: Date.now() }),
    );
    expect(await refresh(s, id)).toBe("otherFleet");
    await s.inComponent((ctx) => ctx.db.patch(id, { status: "deleted" }));
    expect(await refresh(s, id)).toBe("otherFleet");
    await s.settle();
    expect(gets(s)).toBe(0);
  });

  test("an action gets the outcome too", async () => {
    const s = setup();
    const { id } = await settled(s);
    expect(await s.act((ctx) => s.fleet.refresh(ctx, id))).toBe("queued");
  });
});

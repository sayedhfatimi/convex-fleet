/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import {
  BOOT_URL_BASE,
  MINUTE,
  NOW,
  SECOND,
  setup,
} from "../../test/harness.js";
import { FAKE_ERRORS, type FakeMethod } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import type { FirewallDecl } from "../shared/types.js";
import { internal } from "./_generated/api.js";

// The `readFailure` mark: what a refresh's read writes on `failure`, and
// what every other path that writes `failure` does to it. Each mark below
// is made through the real path: a refresh whose read is refused.

vi.setConfig({ testTimeout: 60_000 });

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

const refresh = (s: Setup, id: string) =>
  s.t.run((ctx) => s.fleet.refresh(ctx, id));

/** A refresh of `id` whose read (`method`) is refused: the read's mark. */
async function markRead(
  s: Setup,
  id: string,
  method: FakeMethod = "servers.get",
  window?: number,
): Promise<string> {
  s.fake.fail(method, 1, FAKE_ERRORS.credentials);
  await refresh(s, id);
  await s.settle(window);
  const row = await s.row(id);
  expect(row?.failure).toMatch(/^credentials: /);
  expect(row?.readFailure).toBe(row?.failure);
  return row?.failure as string;
}

/** A created server, past the consistency window. */
async function settled(s: Setup, input: Record<string, unknown> = {}) {
  const id = await s.created({ name: "web-1", ...input });
  await s.advance(2 * MINUTE);
  return id;
}

const WEB: FirewallDecl = {
  name: "web",
  inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
};

/** Hetzner's firewalls: outbound rules, but no deny-all. */
const HETZNER_FIREWALLS = {
  firewalls: {
    attach: "atCreate" as const,
    outbound: true,
    denyAllOutbound: false,
  },
};

async function firewallRow(s: Setup): Promise<string> {
  await settled(s, { firewalls: ["web"] });
  const fw = (await s.rows("resources")).find((r) => r.kind === "firewall");
  return fw?._id as string;
}

describe("a read's failure mark", () => {
  test("a firewall update refused with a read's text keeps its refusal through a found read", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    const fw = await firewallRow(s);
    const mark = await markRead(s, fw, "firewalls.get");
    // The rules change; their update is refused the same way.
    const changed = s.makeFleet({
      firewalls: [
        {
          ...WEB,
          inbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
        },
      ],
    });
    s.fake.fail("firewalls.update", 1, FAKE_ERRORS.credentials);
    await s.t.run((ctx) => changed.tick(ctx));
    await s.settle(10 * SECOND);
    const refused = await s.row(fw);
    expect(refused?.updateFailure).toBe(mark);
    expect(refused?.failure).toBe(mark);
    expect(refused?.readFailure).toBeUndefined();
    // A found read leaves the update's refusal, still backing off.
    await refresh(s, fw);
    await s.settle(10 * SECOND);
    expect((await s.row(fw))?.failure).toBe(mark);
  });

  test("a rules update that lands drops the mark with the failure", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    const fw = await firewallRow(s);
    await markRead(s, fw, "firewalls.get");
    const changed = s.makeFleet({
      firewalls: [
        {
          ...WEB,
          inbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
        },
      ],
    });
    await s.t.run((ctx) => changed.tick(ctx));
    await s.settle();
    const row = await s.row(fw);
    expect(
      s.fake.calls.filter((c) => c.method === "firewalls.update"),
    ).toHaveLength(1);
    expect(row?.failure).toBeUndefined();
    expect(row?.readFailure).toBeUndefined();
  });

  test("a power call's retries running out drop the mark", async () => {
    const s = setup();
    const id = await settled(s);
    await markRead(s, id);
    s.fake.fail("servers.power", 100, FAKE_ERRORS.transient);
    await s.t.run((ctx) => s.fleet.power(ctx, id, "off"));
    await s.advance(15 * MINUTE);
    const row = await s.row(id);
    expect(row?.failure).toMatch(/^the power call ran out of retries: /);
    expect(row?.readFailure).toBeUndefined();
  });

  test("a power call that lands drops the mark with the failure", async () => {
    const s = setup();
    const id = await settled(s);
    await markRead(s, id);
    await s.t.run((ctx) => s.fleet.power(ctx, id, "off"));
    await s.settle();
    const row = await s.row(id);
    expect(row?.failure).toBeUndefined();
    expect(row?.readFailure).toBeUndefined();
  });

  test("a refusal for good of the declared rules drops the mark, the first time and again", async () => {
    const s = setup({
      capabilities: HETZNER_FIREWALLS,
      options: { firewalls: [WEB] },
    });
    const fw = await firewallRow(s);
    await markRead(s, fw, "firewalls.get");
    const denyAll = s.makeFleet({ firewalls: [{ ...WEB, outbound: [] }] });
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    let row = await s.row(fw);
    expect(row?.failure).toMatch(/^CAPABILITY: /);
    expect(row?.readFailure).toBeUndefined();
    // Declared back, the refusal is shed; a read marks the row again; then
    // the refused rules come back (reported already).
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect((await s.row(fw))?.failure).toBeUndefined();
    await markRead(s, fw, "firewalls.get");
    await s.t.run((ctx) => denyAll.tick(ctx));
    await s.settle();
    row = await s.row(fw);
    expect(row?.failure).toMatch(/^CAPABILITY: /);
    expect(row?.readFailure).toBeUndefined();
  });

  test("an attach refused for good drops the mark", async () => {
    const s = setup();
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    // The attach is put off (busy) for half a minute of retries, then
    // refused (invalid).
    s.fake.fail("reservedIps.attach", 4, FAKE_ERRORS.busy);
    s.fake.fail("reservedIps.attach", 1, FAKE_ERRORS.invalid);
    const id = await s.create({ name: "web-1", reservedIp: ipId });
    await s.settle(100);
    expect((await s.row(id))?.status).toBe("created");
    // Between the two, a refresh's read is refused.
    await markRead(s, id, "servers.get", 5 * SECOND);
    await s.advance(MINUTE);
    const row = await s.row(id);
    expect(row?.failure).toMatch(/^attach: /);
    expect(row?.readFailure).toBeUndefined();
  });

  test("an attach whose retries run out drops the mark", async () => {
    const s = setup();
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    s.fake.fail("reservedIps.attach", 100, FAKE_ERRORS.transient);
    const id = await s.create({ name: "web-1", reservedIp: ipId });
    await s.settle(100);
    expect((await s.row(id))?.status).toBe("created");
    await markRead(s, id, "servers.get", 5 * SECOND);
    await s.advance(15 * MINUTE);
    const row = await s.row(id);
    expect(row?.failure).toMatch(/^attach: the attach ran out of retries/);
    expect(row?.readFailure).toBeUndefined();
  });

  test("a delete drops the mark as the row starts deleting", async () => {
    const s = setup();
    const id = await settled(s);
    await markRead(s, id);
    s.fake.fail("servers.delete", 100, FAKE_ERRORS.busy);
    await s.t.run((ctx) => s.fleet.delete(ctx, id));
    const row = await s.row(id);
    expect(row?.status).toBe("deleting");
    expect(row?.readFailure).toBeUndefined();
  });

  test("an image copy refused drops the mark", async () => {
    const s = setup({
      provider: "digitalocean",
      capabilities: {
        images: { regional: true, copy: "sameObject", snapshotReboots: false },
      },
    });
    const server = await settled(s);
    const image = await s.t.run((ctx) =>
      s.fleet.snapshot(ctx, { server, name: "golden" }),
    );
    await s.settle();
    await s.advance(2 * MINUTE);
    await markRead(s, image, "images.get");
    s.fake.fail("images.copy", 1, FAKE_ERRORS.invalid);
    await s.t.run((ctx) => s.fleet.copy(ctx, { image, location: "loc-b" }));
    await s.settle();
    const row = await s.row(image);
    expect(row?.failure).toMatch(/^copy to loc-b: /);
    expect(row?.readFailure).toBeUndefined();
  });

  test("an image copy whose retries run out drops the mark", async () => {
    const s = setup({
      provider: "digitalocean",
      capabilities: {
        images: { regional: true, copy: "sameObject", snapshotReboots: false },
      },
    });
    const server = await settled(s);
    const image = await s.t.run((ctx) =>
      s.fleet.snapshot(ctx, { server, name: "golden" }),
    );
    await s.settle();
    await s.advance(2 * MINUTE);
    await markRead(s, image, "images.get");
    s.fake.fail("images.copy", 100, FAKE_ERRORS.transient);
    await s.t.run((ctx) => s.fleet.copy(ctx, { image, location: "loc-b" }));
    await s.advance(15 * MINUTE);
    const row = await s.row(image);
    expect(row?.failure).toMatch(/^copy to loc-b: the copy ran out of retries/);
    expect(row?.readFailure).toBeUndefined();
  });

  test("a read whose retries run out leaves another path's failure", async () => {
    const s = setup();
    const id = await settled(s);
    // A power call refused for good writes its reason.
    s.fake.fail("servers.power", 1, FAKE_ERRORS.invalid);
    await s.t.run((ctx) => s.fleet.power(ctx, id, "off"));
    await s.settle();
    const refused = (await s.row(id))?.failure;
    expect(refused).toMatch(/^validation: /);
    s.fake.fail("servers.get", 100, FAKE_ERRORS.transient);
    await refresh(s, id);
    await s.settle();
    const row = await s.row(id);
    expect(row?.failure).toBe(refused);
    expect(row?.readFailure).toBeUndefined();
  });
});

describe("a read's refusal against what happened meanwhile", () => {
  test("a refusal lands on no row that started deleting while the read was out", async () => {
    const s = setup();
    const id = await settled(s);
    s.fake.onCall = async (call) => {
      if (call.method !== "servers.get") return;
      // A delete starts meanwhile (what `startDelete` writes; a call can't
      // be made from inside the provider call).
      await s.inComponent((ctx) => ctx.db.patch(id, { status: "deleting" }));
    };
    s.fake.fail("servers.get", 1, FAKE_ERRORS.invalid);
    await refresh(s, id);
    await s.settle(10 * SECOND);
    const row = await s.row(id);
    expect(row?.status).toBe("deleting");
    expect(row?.failure).toBeUndefined();
    expect(row?.readFailure).toBeUndefined();
  });

  test("a refusal lands not over an observation recorded while the read was out", async () => {
    const s = setup();
    const id = await settled(s);
    const configHash = (await s.row(id))?.configHash as string;
    s.fake.onCall = async (call) => {
      if (call.method !== "servers.get") return;
      vi.advanceTimersByTime(SECOND);
      // A power call lands meanwhile.
      await s.inComponent((ctx) =>
        ctx.runMutation(internal.resources.setObserved, {
          rowId: id,
          configHash,
          state: "off",
        }),
      );
    };
    s.fake.fail("servers.get", 1, FAKE_ERRORS.invalid);
    await refresh(s, id);
    await s.settle(10 * SECOND);
    const row = await s.row(id);
    expect(row?.observed).toMatchObject({ state: "off" });
    expect(row?.failure).toBeUndefined();
  });

  test("retries running out land not over an observation recorded meanwhile", async () => {
    const s = setup();
    const id = await settled(s);
    const configHash = (await s.row(id))?.configHash as string;
    let first = true;
    s.fake.onCall = async (call) => {
      if (call.method !== "servers.get" || !first) return;
      first = false;
      vi.advanceTimersByTime(SECOND);
      await s.inComponent((ctx) =>
        ctx.runMutation(internal.resources.setObserved, {
          rowId: id,
          configHash,
          state: "off",
        }),
      );
    };
    s.fake.fail("servers.get", 100, FAKE_ERRORS.transient);
    await refresh(s, id);
    await s.settle();
    const row = await s.row(id);
    expect(row?.observed).toMatchObject({ state: "off" });
    expect(row?.failure).toBeUndefined();
  });
});

/** DigitalOcean-like images: regional, copied by a transfer that keeps the id. */
const SAME_OBJECT = {
  provider: "digitalocean" as const,
  capabilities: {
    images: {
      regional: true,
      copy: "sameObject" as const,
      snapshotReboots: false,
    },
  },
};

describe("image and token-lookup refreshes follow a read's rules", () => {
  async function image(s: Setup) {
    const server = await settled(s);
    const id = await s.t.run((ctx) =>
      s.fleet.snapshot(ctx, { server, name: "golden" }),
    );
    await s.settle();
    await s.advance(2 * MINUTE);
    expect((await s.row(id))?.status).toBe("created");
    return id;
  }

  test("an image refresh whose retries ran out is cleared by a later found one", async () => {
    const s = setup();
    const id = await image(s);
    // A read's five attempts, all failing.
    s.fake.fail("images.get", 5, FAKE_ERRORS.transient);
    await refresh(s, id);
    await s.settle();
    let row = await s.row(id);
    expect(row?.failure).toMatch(/^the refresh ran out of retries: /);
    expect(row?.readFailure).toBe(row?.failure);
    await s.advance(MINUTE);
    await refresh(s, id);
    await s.settle();
    row = await s.row(id);
    expect(row?.failure).toBeUndefined();
    expect(row?.readFailure).toBeUndefined();
  });

  test("an image refresh refused is marked, and cleared when found", async () => {
    const s = setup();
    const id = await image(s);
    await markRead(s, id, "images.get");
    // Found next time: the read's own refusal goes.
    await refresh(s, id);
    await s.settle();
    expect((await s.row(id))?.failure).toBeUndefined();
  });

  test("an image refresh refused leaves a copy's refusal", async () => {
    const s = setup(SAME_OBJECT);
    const id = await image(s);
    // A transfer to another location is refused: the image's failure.
    s.fake.fail("images.copy", 1, FAKE_ERRORS.invalid);
    await s.t.run((ctx) => s.fleet.copy(ctx, { image: id, location: "loc-b" }));
    await s.settle();
    const copy = (await s.row(id))?.failure;
    expect(copy).toMatch(/^copy to loc-b: /);
    s.fake.fail("images.get", 1, FAKE_ERRORS.credentials);
    await refresh(s, id);
    await s.settle();
    expect((await s.row(id))?.failure).toBe(copy);
  });

  test("an unknown row's refused lookup leaves its create's failure", async () => {
    const s = setup();
    s.fake.loseResponse("servers.create");
    const id = await s.created();
    const before = await s.row(id);
    expect(before?.status).toBe("unknown");
    expect(before?.failure).toMatch(/^the create's outcome is unknown/);
    s.fake.fail("servers.findByToken", 1, FAKE_ERRORS.credentials);
    await refresh(s, id);
    await s.settle(10 * SECOND);
    const row = await s.row(id);
    expect(row?.failure).toBe(before?.failure);
    expect(row?.readFailure).toBeUndefined();
  });
});

describe("a refresh's read queued again for a Retry-After", () => {
  /** A booted server with no provider id and no failure: it called before its create's reply was lost. */
  async function bootedUnresolved(s: Setup): Promise<string> {
    let reached = false;
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    s.fake.onCall = async (call) => {
      if (call.method !== "servers.create") return;
      reached = true;
      await gate;
    };
    s.fake.loseResponse("servers.create");
    // The lookup the boot queues is put off for an hour.
    s.fake.fail("servers.findByToken", 1, {
      ...FAKE_ERRORS.rateLimited,
      retryAfter: 3600,
    });
    const id = await s.create({ name: "web-1" });
    for (let i = 0; i < 40 && !reached; i++) {
      await vi.advanceTimersByTimeAsync(500);
    }
    const token = script.bootCalls[0]?.bootToken as string;
    const res = await s.t.fetch(new URL(BOOT_URL_BASE).pathname, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    expect(res.status).toBe(204);
    open();
    s.fake.onCall = undefined;
    await s.settle(10 * SECOND);
    const row = await s.row(id);
    expect(row?.status).toBe("booted");
    expect(row?.providerId).toBeUndefined();
    expect(row?.failure).toBeUndefined();
    return id;
  }

  const lookups = (s: Setup) =>
    s.fake.calls.filter((c) => c.method === "servers.findByToken").length;

  test("a booted row's lookup keeps its stamp, is marked when refused, and cleared when found", async () => {
    const s = setup();
    const id = await bootedUnresolved(s);
    s.fake.fail("servers.findByToken", 1, {
      ...FAKE_ERRORS.rateLimited,
      retryAfter: 120,
    });
    s.fake.fail("servers.findByToken", 1, FAKE_ERRORS.credentials);
    const before = lookups(s);
    await refresh(s, id);
    await s.settle(10 * SECOND);
    // Queued again for two minutes on: the stamp moved with it.
    expect(lookups(s)).toBe(before + 1);
    expect((await s.row(id))?.refreshQueuedAt).toBeGreaterThan(
      Date.now() + MINUTE,
    );
    await refresh(s, id);
    await s.settle(10 * SECOND);
    expect(lookups(s)).toBe(before + 1);
    // The requeued lookup is refused: the read's, marked.
    await s.advance(3 * MINUTE);
    let row = await s.row(id);
    expect(lookups(s)).toBe(before + 2);
    expect(row?.failure).toMatch(/^credentials: /);
    expect(row?.readFailure).toBe(row?.failure);
    expect(row?.refreshQueuedAt).toBeUndefined();
    // A later refresh finds it: the mark goes with the failure.
    await refresh(s, id);
    await s.settle(10 * SECOND);
    row = await s.row(id);
    expect(row?.status).toBe("booted");
    expect(row?.providerId).toBeDefined();
    expect(row?.failure).toBeUndefined();
    expect(row?.readFailure).toBeUndefined();
  });

  test("an image read keeps its stamp, is marked when refused, and cleared when found", async () => {
    const s = setup();
    const server = await settled(s);
    const id = await s.t.run((ctx) =>
      s.fleet.snapshot(ctx, { server, name: "golden" }),
    );
    await s.settle();
    await s.advance(2 * MINUTE);
    const gets = () =>
      s.fake.calls.filter((c) => c.method === "images.get").length;
    s.fake.fail("images.get", 1, {
      ...FAKE_ERRORS.rateLimited,
      retryAfter: 120,
    });
    s.fake.fail("images.get", 1, FAKE_ERRORS.credentials);
    const before = gets();
    await refresh(s, id);
    await s.settle(10 * SECOND);
    expect(gets()).toBe(before + 1);
    expect((await s.row(id))?.refreshQueuedAt).toBeGreaterThan(
      Date.now() + MINUTE,
    );
    await refresh(s, id);
    await s.settle(10 * SECOND);
    expect(gets()).toBe(before + 1);
    await s.advance(3 * MINUTE);
    let row = await s.row(id);
    expect(gets()).toBe(before + 2);
    expect(row?.failure).toMatch(/^credentials: /);
    expect(row?.readFailure).toBe(row?.failure);
    await refresh(s, id);
    await s.settle();
    row = await s.row(id);
    expect(row?.failure).toBeUndefined();
    expect(row?.readFailure).toBeUndefined();
  });
});

describe("the mark against a row's status", () => {
  test("retries running out note nothing on a row that started deleting during the last one", async () => {
    const s = setup();
    const id = await settled(s);
    let attempts = 0;
    s.fake.onCall = async (call) => {
      if (call.method !== "servers.get" || ++attempts < 5) return;
      // A delete starts during the read's last attempt (what `startDelete`
      // writes; a call can't be made from inside the provider call).
      await s.inComponent((ctx) => ctx.db.patch(id, { status: "deleting" }));
    };
    s.fake.fail("servers.get", 5, FAKE_ERRORS.transient);
    await refresh(s, id);
    await s.settle();
    expect(attempts).toBe(5);
    const row = await s.row(id);
    expect(row?.status).toBe("deleting");
    expect(row?.failure).toBeUndefined();
    expect(row?.readFailure).toBeUndefined();
  });

  test("an adopted row a refresh marked FOREIGN drops the mark when its carrier write finds it gone", async () => {
    const s = setup();
    const box = s.fake.seed("server", { name: "legacy", carrier: null });
    // The carrier write's first read is put off (busy).
    s.fake.fail("servers.get", 1, FAKE_ERRORS.busy);
    await s.t.run((ctx) =>
      s.fleet.adopt(ctx, {
        account: "main",
        kind: "server",
        match: { ids: [box.providerId] },
      }),
    );
    await s.settle(SECOND);
    const row0 = (await s.rows("resources")).find(
      (r) => r.providerId === box.providerId,
    );
    const id = row0?._id as string;
    expect(row0?.adopted).toBe(true);
    // Meanwhile a refresh reads it: no carrier yet, so FOREIGN, the read's.
    await refresh(s, id);
    await s.settle(500);
    let row = await s.row(id);
    expect(row?.failure).toMatch(/^FOREIGN: /);
    expect(row?.readFailure).toBe(row?.failure);
    // The server goes before the carrier write's retry reads it.
    await s.fake.servers.delete({} as never, box.providerId);
    await s.settle();
    row = await s.row(id);
    expect(row?.status).toBe("failed");
    expect(row?.failure).toMatch(/^gone: /);
    expect(row?.readFailure).toBeUndefined();
  });
});

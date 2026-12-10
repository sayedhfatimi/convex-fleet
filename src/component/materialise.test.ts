/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { MINUTE, NOW, setup } from "../../test/harness.js";
import { FAKE_ERRORS, type FakeCall } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import type { FirewallDecl, FleetOptions } from "../shared/types.js";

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
    const creates = callsOf(s.fake, "servers.create").map((c) =>
      argOf<{ firewallIds: string[]; location: string }>(c),
    );
    expect(creates.map((c) => c.firewallIds)).toEqual([
      [byAccount.get("main")],
      [byAccount.get("main")],
      [byAccount.get("other")],
    ]);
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

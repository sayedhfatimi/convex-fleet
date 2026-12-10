/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { HOUR, NOW, setup } from "../../test/harness.js";
import type { AdoptInput, Fleet } from "../client/index.js";
import { FAKE_ERRORS } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import { LABEL_FLEET, LABEL_TOKEN } from "../shared/tokens.js";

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

const OLD = NOW - 30 * 24 * HOUR;

/** Adapter methods that change something at the provider. */
const WRITES =
  /\.(create|delete|update|attach|detach|power|snapshot|copy|setCarrier)$/;

const writesOf = (s: Setup) =>
  s.fake.calls.map((c) => c.method).filter((m) => WRITES.test(m));

/** Runs an adoption to the end; returns its report. */
async function adopt(s: Setup, input: AdoptInput, by: Fleet = s.fleet) {
  const runId = await s.t.run((ctx) => by.adopt(ctx, input));
  await s.settle();
  const report = await s.t.run((ctx) => s.fleet.adoptReport(ctx, runId));
  if (report === null) throw new Error(`no adoption run ${runId}`);
  return report;
}

const idOf = (
  report: Awaited<ReturnType<typeof adopt>>,
  providerId: string,
): string => {
  const id = report.findings.find((f) => f.providerId === providerId)?.id;
  if (id === undefined) throw new Error(`no row for ${providerId}`);
  return id;
};

describe("adoption", () => {
  test("adopt by ids writes protected adopted rows", async () => {
    const s = setup();
    const running = s.fake.seed("server", {
      name: "box-1",
      state: "running",
      ipv4: "203.0.113.7",
      createdAt: OLD,
    });
    const off = s.fake.seed("server", { name: "box-2", state: "off" });
    const other = s.fake.seed("server", { name: "box-3" });

    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [running.providerId, off.providerId] },
      tenant: "acme",
    });
    expect(report).toMatchObject({
      account: "main",
      kind: "server",
      adopted: 2,
      noCarrier: 0,
      skipped: 0,
      pending: 0,
    });
    expect(report.finishedAt).toBeGreaterThanOrEqual(NOW);

    const a = await s.t.run((ctx) =>
      s.fleet.get(ctx, idOf(report, running.providerId)),
    );
    expect(a).toMatchObject({
      kind: "server",
      account: "main",
      providerId: running.providerId,
      name: "box-1",
      location: running.location,
      serverType: running.serverType,
      ip: "203.0.113.7",
      tenant: "acme",
      status: "booted",
      adopted: true,
      protected: true,
    });
    const b = await s.t.run((ctx) =>
      s.fleet.get(ctx, idOf(report, off.providerId)),
    );
    expect(b).toMatchObject({
      status: "created",
      adopted: true,
      protected: true,
    });

    // The unmatched server has no row and was not touched.
    const rows = await s.rows("resources");
    expect(rows.map((r) => r.providerId).sort()).toEqual(
      [running.providerId, off.providerId].sort(),
    );
    expect(rows.every((r) => r.fleetId === "dev")).toBe(true);
    const third = s.fake
      .resources("server")
      .find((r) => r.providerId === other.providerId);
    expect(third?.carrier).toBeNull();

    // Each adopted server now carries this fleet's id and its row's token.
    for (const row of rows) {
      const at = s.fake
        .resources("server")
        .find((r) => r.providerId === row.providerId);
      expect(at?.carrier).toEqual({ fleetId: "dev", token: row.token });
    }
  });

  test("adopt sets the carrier in place without other changes", async () => {
    const s = setup();
    const before = s.fake.seed("server", {
      name: "keep-me",
      labels: { app: "voca", tier: "gpu" },
      createdAt: OLD,
    });
    s.fake.calls.length = 0;

    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [before.providerId] },
    });
    expect(report.adopted).toBe(1);

    // The only write is the carrier: no replace, rebuild or power call.
    expect(writesOf(s)).toEqual(["servers.setCarrier"]);
    const after = s.fake.resources("server")[0];
    const row = (await s.rows("resources"))[0];
    expect(after?.carrier).toEqual({ fleetId: "dev", token: row?.token });
    // Everything but the labels and the carrier is as it was.
    const { labels: labelsBefore, carrier: _c1, ...restBefore } = before;
    const { labels: labelsAfter, carrier: _c2, ...restAfter } = after ?? {};
    expect(restAfter).toEqual(restBefore);
    // The app's own labels stay.
    expect(labelsAfter).toMatchObject(labelsBefore ?? {});
  });

  test("adopted cost is unknown unless supplied", async () => {
    const s = setup();
    const plain = s.fake.seed("server", { name: "plain" });
    const priced = s.fake.seed("server", { name: "priced" });

    const unknown = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [plain.providerId] },
    });
    const supplied = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [priced.providerId] },
      cost: { monthly: "4.51", currency: "EUR" },
    });
    const a = await s.t.run((ctx) =>
      s.fleet.get(ctx, idOf(unknown, plain.providerId)),
    );
    expect(a?.costAtCreation).toMatchObject({ source: "unknown" });
    const b = await s.t.run((ctx) =>
      s.fleet.get(ctx, idOf(supplied, priced.providerId)),
    );
    expect(b?.costAtCreation).toEqual({
      monthly: "4.51",
      currency: "EUR",
      source: "app",
    });
  });

  test("adopt skips a resource of another fleet", async () => {
    const s = setup();
    const theirs = s.fake.seed("server", {
      name: "theirs",
      carrier: { fleetId: "prod", token: "prodtoken0000001" },
    });
    s.fake.calls.length = 0;

    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [theirs.providerId] },
    });
    expect(report).toMatchObject({ adopted: 0, skipped: 1 });
    expect(report.findings).toEqual([
      expect.objectContaining({
        providerId: theirs.providerId,
        action: "skipped",
        reason: expect.stringMatching(/^otherFleet: /),
      }),
    ]);
    expect(report.findings[0]?.id).toBeUndefined();
    expect(await s.rows("resources")).toEqual([]);
    // Never written to: its carrier is still prod's.
    expect(writesOf(s)).toEqual([]);
    expect(s.fake.resources("server")[0]?.carrier).toEqual({
      fleetId: "prod",
      token: "prodtoken0000001",
    });
  });

  test("delete of protected throws until unprotected", async () => {
    const s = setup();
    const box = s.fake.seed("server", { name: "box" });
    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [box.providerId] },
    });
    const id = idOf(report, box.providerId);

    await expect(
      s.t.run((ctx) => s.fleet.delete(ctx, id)),
    ).rejects.toMatchObject({ data: { code: "PROTECTED" } });
    expect(await s.row(id)).toMatchObject({ status: "booted" });

    await s.t.run((ctx) => s.fleet.unprotect(ctx, id));
    expect(await s.row(id)).toMatchObject({ protected: false, adopted: true });
    await s.t.run((ctx) => s.fleet.delete(ctx, id));
    await s.settle();
    expect(await s.row(id)).toMatchObject({ status: "deleted" });
    expect(s.fake.resources("server")).toEqual([]);

    // protect puts it back on any row.
    const other = await s.created();
    await s.t.run((ctx) => s.fleet.protect(ctx, other));
    await expect(
      s.t.run((ctx) => s.fleet.delete(ctx, other)),
    ).rejects.toMatchObject({ data: { code: "PROTECTED" } });
  });

  test("sweep never deletes an adopted row's resource", async () => {
    const s = setup();
    // Long past the grace, and carrying this fleet's id once adopted.
    const box = s.fake.seed("server", { name: "box", createdAt: OLD });
    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [box.providerId] },
    });
    const id = idOf(report, box.providerId);

    let runIds = await s.t.run((ctx) => s.fleet.sweep(ctx));
    await s.settle();
    expect(s.fake.resources("server")).toHaveLength(1);
    expect(s.fake.calls.some((c) => c.method === "servers.delete")).toBe(false);
    // A live adopted row is silent.
    for (const runId of runIds) {
      const r = await s.t.run((ctx) => s.fleet.sweepReport(ctx, runId));
      expect(r?.findings).toEqual([]);
    }

    // Whatever its status: a dead adopted row still protects it.
    await s.inComponent((ctx) => ctx.db.patch(id, { status: "failed" }));
    runIds = await s.t.run((ctx) => s.fleet.sweep(ctx));
    await s.settle();
    expect(s.fake.resources("server")).toHaveLength(1);
    expect(s.fake.calls.some((c) => c.method === "servers.delete")).toBe(false);
    const findings = [];
    for (const runId of runIds) {
      const r = await s.t.run((ctx) => s.fleet.sweepReport(ctx, runId));
      findings.push(...(r?.findings ?? []));
    }
    expect(findings).toEqual([
      expect.objectContaining({
        id,
        action: "reported",
        reason: expect.stringMatching(/^protected: /),
      }),
    ]);
  });
});

describe("adoption, beyond the brief", () => {
  test("adopt matches by name prefix and label", async () => {
    const s = setup();
    const web1 = s.fake.seed("server", {
      name: "web-1",
      labels: { role: "web" },
    });
    s.fake.seed("server", { name: "web-2", labels: { role: "db" } });
    s.fake.seed("server", { name: "api-1", labels: { role: "web" } });

    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { namePrefix: "web-", label: ["role", "web"] },
    });
    expect(report.adopted).toBe(1);
    expect(report.findings.map((f) => f.providerId)).toEqual([web1.providerId]);
  });

  test("a label matches a bare tag `key:value`", async () => {
    const s = setup({ capabilities: { carriers: { server: "tags" } } });
    const tagged = s.fake.seed("server", { tags: ["role:web"] });
    s.fake.seed("server", { tags: ["role:db"] });

    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { label: ["role", "web"] },
    });
    expect(report.findings.map((f) => f.providerId)).toEqual([
      tagged.providerId,
    ]);
    const after = s.fake
      .resources("server")
      .find((r) => r.providerId === tagged.providerId);
    expect(after?.tags).toContain("role:web");
    expect(after?.carrier?.fleetId).toBe("dev");
  });

  test("a kind whose adapter can't set the carrier is adopted and reported without one", async () => {
    const s = setup();
    // As on a provider that labels servers in place but nothing else.
    // biome-ignore lint/style/noNonNullAssertion: the fake has firewalls
    delete s.fake.firewalls!.setCarrier;
    const fw = s.fake.seed("firewall", { name: "legacy-fw" });

    const report = await adopt(s, {
      account: "main",
      kind: "firewall",
      match: { ids: [fw.providerId] },
    });
    expect(report).toMatchObject({ adopted: 0, noCarrier: 1, pending: 0 });
    expect(report.findings).toEqual([
      expect.objectContaining({
        providerId: fw.providerId,
        action: "noCarrier",
        id: expect.any(String),
        reason: expect.stringMatching(/FOREIGN/),
      }),
    ]);
    const id = idOf(report, fw.providerId);
    expect(await s.row(id)).toMatchObject({
      kind: "firewall",
      status: "created",
      adopted: true,
      protected: true,
    });
    expect(writesOf(s)).toEqual([]);
  });

  test("a carrier-none kind is adopted with the stored fleet id, and deletable directly", async () => {
    const s = setup({ capabilities: { carriers: { reservedIp: "none" } } });
    const ip = s.fake.seed("reservedIp", { ip: "198.51.100.9" });

    const report = await adopt(s, {
      account: "main",
      kind: "reservedIp",
      match: { ids: [ip.providerId] },
    });
    expect(report.findings).toEqual([
      expect.objectContaining({
        action: "adopted",
        reason: expect.stringMatching(/^carrierNone: /),
      }),
    ]);
    const id = idOf(report, ip.providerId);
    expect(await s.row(id)).toMatchObject({
      name: "198.51.100.9",
      ip: "198.51.100.9",
      fleetId: "dev",
      observed: { state: "unattached" },
    });
    expect(writesOf(s)).toEqual([]);

    await s.t.run((ctx) => s.fleet.unprotect(ctx, id));
    await s.t.run((ctx) => s.fleet.delete(ctx, id));
    await s.settle();
    expect(await s.row(id)).toMatchObject({ status: "deleted" });
  });

  test("a resource a live row registers is skipped, not adopted twice", async () => {
    const s = setup();
    const box = s.fake.seed("server", { name: "box" });
    const match = { ids: [box.providerId] };
    await adopt(s, { account: "main", kind: "server", match });
    const again = await adopt(s, { account: "main", kind: "server", match });
    expect(again).toMatchObject({ adopted: 0, skipped: 1 });
    expect(again.findings[0]?.reason).toMatch(/^registered: /);
    expect(await s.rows("resources")).toHaveLength(1);

    // So is a server the fleet made itself.
    const made = await s.created();
    const providerId = (await s.row(made))?.providerId as string;
    const mine = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [providerId] },
    });
    expect(mine.findings[0]?.reason).toMatch(/^registered: /);
  });

  test("a resource already carrying this fleet's id keeps its carrier", async () => {
    const s = setup();
    const ours = s.fake.seed("server", {
      carrier: { fleetId: "dev", token: "lost0token000001" },
    });
    s.fake.calls.length = 0;
    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [ours.providerId] },
    });
    expect(report.findings[0]).toMatchObject({
      action: "adopted",
      reason: expect.stringMatching(/^carrierKept: /),
    });
    expect(writesOf(s)).toEqual([]);
    const row = await s.row(idOf(report, ours.providerId));
    expect(row?.token).toBe("lost0token000001");
  });

  test("an id the listing never shows is reported not found", async () => {
    const s = setup();
    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: ["srv-404"] },
    });
    expect(report.findings).toEqual([
      expect.objectContaining({
        providerId: "srv-404",
        action: "skipped",
        reason: expect.stringMatching(/^notFound: /),
      }),
    ]);
  });

  test("adoption refuses an empty match, an undeclared account and no fleet id", async () => {
    const s = setup();
    const run = (input: AdoptInput, by: Fleet = s.fleet) =>
      s.t.run((ctx) => by.adopt(ctx, input));
    await expect(
      run({ account: "main", kind: "server", match: {} }),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
    await expect(
      run({ account: "nope", kind: "server", match: { ids: ["x"] } }),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
    await expect(
      run({ account: "main", kind: "reservedIp", match: { namePrefix: "a" } }),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
    await expect(
      run(
        { account: "main", kind: "server", match: { ids: ["x"] } },
        s.makeFleet({ fleetId: "" }),
      ),
    ).rejects.toMatchObject({ data: { code: "NO_FLEET_ID" } });
  });

  test("adoption lists every location where the provider lists per location", async () => {
    const s = setup({
      provider: "aws",
      capabilities: { scope: { firewall: "location", sshKey: "location" } },
      options: {
        accounts: [
          {
            id: "main",
            provider: "aws",
            catalog: { locations: ["loc-a", "loc-b"] },
          },
        ],
      },
    });
    const b = s.fake.seed("server", { location: "loc-b" });
    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [b.providerId] },
    });
    expect(report.adopted).toBe(1);
    const locations = s.fake.calls
      .filter((c) => c.method === "servers.list")
      .map((c) => (c.args[0] as { location?: string }).location);
    expect(locations).toEqual(["loc-a", "loc-b"]);
    expect(await s.row(idOf(report, b.providerId))).toMatchObject({
      location: "loc-b",
    });
  });

  test("protect and unprotect follow the attempt chain", async () => {
    const s = setup();
    const first = await s.created();
    // A later attempt of the same region create.
    const later = await s.inComponent(async (ctx) => {
      const row = (await ctx.db.get(first)) as Record<string, unknown>;
      const { _id, _creationTime, ...fields } = row;
      await ctx.db.patch(first, { status: "failed" });
      return await ctx.db.insert("resources", {
        ...fields,
        token: "laterattempt0001",
        attemptOf: first,
      });
    });
    await s.t.run((ctx) => s.fleet.protect(ctx, first));
    expect(await s.row(later)).toMatchObject({ protected: true });
    expect(await s.row(first)).toMatchObject({ protected: false });
    await s.t.run((ctx) => s.fleet.unprotect(ctx, first));
    expect(await s.row(later)).toMatchObject({ protected: false });
    await expect(
      s.t.run((ctx) => s.fleet.protect(ctx, "nope")),
    ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
  });

  test("adopting needs no event and leaks no credential", async () => {
    const s = setup();
    const box = s.fake.seed("server", {});
    await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [box.providerId] },
    });
    // Listed with `list` credentials, labelled with `create` ones.
    expect([...new Set(script.calls.map((c) => c.purpose))].sort()).toEqual([
      "create",
      "list",
    ]);
    const dump = JSON.stringify([
      await s.rows("resources"),
      await s.rows("adoptRuns"),
      await s.rows("adoptFindings"),
    ]);
    expect(dump).not.toContain("tok-test-secret");
  });

  test("a refused carrier write leaves the row adopted without a carrier", async () => {
    const s = setup();
    const box = s.fake.seed("server", { name: "box" });
    s.fake.fail("servers.setCarrier", 1, FAKE_ERRORS.invalid);
    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [box.providerId] },
    });
    expect(report).toMatchObject({ adopted: 0, noCarrier: 1, pending: 0 });
    expect(report.finishedAt).toBeDefined();
    expect(report.findings[0]).toMatchObject({
      action: "noCarrier",
      reason: expect.stringMatching(/^refused: .*validation/),
    });
    expect(await s.row(idOf(report, box.providerId))).toMatchObject({
      status: "booted",
      adopted: true,
      protected: true,
    });
    expect(s.fake.resources("server")[0]?.carrier).toBeNull();
  });

  test("another fleet's carrier appearing before the write stops it, and fails the row", async () => {
    const s = setup();
    const box = s.fake.seed("server", { name: "box" });
    s.fake.onCall = (call) => {
      // Between the listing and the write, prod labels it.
      if (call.method === "servers.get") {
        s.fake.update("server", box.providerId, {
          labels: { [LABEL_FLEET]: "prod", [LABEL_TOKEN]: "prodtoken0000001" },
        });
      }
    };
    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [box.providerId] },
    });
    expect(report).toMatchObject({ adopted: 0, skipped: 1, pending: 0 });
    expect(report.findings[0]).toMatchObject({
      action: "skipped",
      reason: expect.stringMatching(/^otherFleet: /),
    });
    expect(writesOf(s)).toEqual([]);
    expect(s.fake.resources("server")[0]?.carrier?.fleetId).toBe("prod");
    expect(await s.row(idOf(report, box.providerId))).toMatchObject({
      status: "failed",
      protected: true,
    });
  });
});

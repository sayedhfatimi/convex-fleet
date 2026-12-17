/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { HOUR, MINUTE, NOW, setup } from "../../test/harness.js";
import type { AdoptInput, Fleet } from "../client/index.js";
import { FAKE_ERRORS } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import { LABEL_FLEET, LABEL_TOKEN } from "../shared/tokens.js";
import type { FirewallDecl } from "../shared/types.js";
import { internal } from "./_generated/api.js";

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
    expect(a?.costAtCreation).toEqual({ source: "unknown" });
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

const WEB: FirewallDecl = {
  name: "web",
  inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
};

describe("adoption, review fixes", () => {
  test("a page job whose retries ran out after the run moved past its page leaves the listing going", async () => {
    const s = setup();
    const box = s.fake.seed("server", { name: "legacy" });
    const runId = await s.t.run((ctx) =>
      s.fleet.adopt(ctx, {
        account: "main",
        kind: "server",
        match: { ids: [box.providerId] },
      }),
    );
    const configHash = (await s.rows("config"))[0]?.hash as string;
    const ranOut = (key: string) =>
      s.inComponent((ctx) =>
        ctx.runMutation(internal.adopt.pageDone, {
          workId: "work-1",
          context: { runId, configHash, key },
          result: { kind: "failed", error: "transient: unavailable" },
        }),
      );
    // The run has read its first page (`0:0`) and is at the second.
    await s.inComponent((ctx) => ctx.db.patch(runId, { pages: 1 }));
    const open = await s.row(runId);
    await ranOut("0:0");
    expect(await s.row(runId)).toEqual(open);
    // Retries of the page it is at running out stop the listing.
    await ranOut("0:1");
    const stopped = await s.row(runId);
    expect(stopped?.listedAt).toBeGreaterThanOrEqual(NOW);
    expect(stopped?.failure).toBe(
      "the listing ran out of retries: transient: unavailable",
    );
  });

  test("a refusal for a page the run has moved past leaves the listing going", async () => {
    const s = setup();
    const box = s.fake.seed("server", { name: "legacy" });
    const runId = await s.t.run((ctx) =>
      s.fleet.adopt(ctx, {
        account: "main",
        kind: "server",
        match: { ids: [box.providerId] },
      }),
    );
    const configHash = (await s.rows("config"))[0]?.hash as string;
    const fail = (key: string) =>
      s.inComponent((ctx) =>
        ctx.runMutation(internal.adopt.fail, {
          runId,
          configHash,
          key,
          reason: "refused: a page already read",
        }),
      );
    // The run has read its first page (`0:0`) and is at the second.
    await s.inComponent((ctx) => ctx.db.patch(runId, { pages: 1 }));
    const open = await s.row(runId);
    await fail("0:0");
    expect(await s.row(runId)).toEqual(open);
    // A refusal of the page it is at stops the listing.
    await fail("0:1");
    const stopped = await s.row(runId);
    expect(stopped?.listedAt).toBeGreaterThanOrEqual(NOW);
    expect(stopped?.failure).toBe("refused: a page already read");
  });

  test("a group naming a declared firewall or key set is refused", async () => {
    const s = setup({
      options: {
        firewalls: [WEB],
        keySets: [{ name: "ops", publicKeys: ["ssh-ed25519 AAAAops ops@a"] }],
      },
    });
    const fw = s.fake.seed("firewall", { name: "legacy" });
    const key = s.fake.seed("sshKey", { name: "legacy" });
    await expect(
      s.t.run((ctx) =>
        s.fleet.adopt(ctx, {
          account: "main",
          kind: "firewall",
          match: { ids: [fw.providerId] },
          group: "web",
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
    await expect(
      s.t.run((ctx) =>
        s.fleet.adopt(ctx, {
          account: "main",
          kind: "sshKey",
          match: { ids: [key.providerId] },
          group: "ops",
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
    expect(await s.rows("adoptRuns")).toEqual([]);
  });

  test("an adopted firewall is never a declaration's, and its rules are never rewritten", async () => {
    const s = setup({ options: { firewalls: [WEB] } });
    const fw = s.fake.seed("firewall", {
      name: "legacy",
      inbound: [{ protocol: "tcp", ports: "443", sources: ["10.0.0.0/8"] }],
    });
    const report = await adopt(s, {
      account: "main",
      kind: "firewall",
      match: { ids: [fw.providerId] },
    });
    const id = idOf(report, fw.providerId);
    // As if its group were set to the declared name after adoption.
    await s.inComponent((ctx) => ctx.db.patch(id, { group: "web" }));

    // A server naming the declared firewall gets one made for it.
    await s.created({ firewalls: ["web"] });
    expect(s.fake.resources("firewall")).toHaveLength(2);
    // Ticks bring declarations to their rules; the adopted one is left alone.
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.advance(10 * MINUTE);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    const updated = s.fake.calls
      .filter((c) => c.method === "firewalls.update")
      .map((c) => c.args[0]);
    expect(updated).not.toContain(fw.providerId);
    const after = s.fake
      .resources("firewall")
      .find((r) => r.providerId === fw.providerId);
    expect(after?.inbound).toEqual(fw.inbound);
    expect(
      s.fake.calls.some(
        (c) => c.method === "firewalls.attach" && c.args[0] === fw.providerId,
      ),
    ).toBe(false);
  });

  test("paging reads every page of a location, then the next from its first page", async () => {
    const s = setup({
      provider: "aws",
      pageSize: 2,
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
    const seeded = [
      s.fake.seed("server", { name: "web-a1", location: "loc-a" }),
      s.fake.seed("server", { name: "web-a2", location: "loc-a" }),
      s.fake.seed("server", { name: "web-a3", location: "loc-a" }),
      s.fake.seed("server", { name: "web-b1", location: "loc-b" }),
    ];
    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { namePrefix: "web-" },
    });
    expect(report.incomplete).toBeUndefined();
    expect(report.adopted).toBe(4);
    expect(report.findings.map((f) => f.providerId).sort()).toEqual(
      seeded.map((r) => r.providerId).sort(),
    );
    const lists = s.fake.calls
      .filter((c) => c.method === "servers.list")
      .map((c) => c.args[0]);
    expect(lists).toEqual([
      { location: "loc-a" },
      { location: "loc-a", cursor: "2" },
      { location: "loc-b" },
    ]);
  });

  test("a repeated cursor cuts the listing, which is reported incomplete", async () => {
    const s = setup();
    const box = s.fake.seed("server", { name: "web-1" });
    const list = s.fake.servers.list;
    // A provider whose paging never moves on.
    s.fake.servers.list = async (actx, f) => ({
      ...(await list(actx, { ...f, cursor: undefined })),
      cursor: "stuck",
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [box.providerId, "srv-elsewhere"] },
    });
    expect(report.incomplete).toMatch(/cursor repeated/);
    expect(report.finishedAt).toBeDefined();
    expect(report.adopted).toBe(1);
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        providerId: "srv-elsewhere",
        reason: expect.stringMatching(/^notFound: .*incomplete/),
      }),
    );
  });

  test("a page decided again after the listing changed decides what is new", async () => {
    const s = setup();
    const a = s.fake.seed("server", { name: "a" });
    const b = s.fake.seed("server", { name: "b" });
    const runId = await s.t.run((ctx) =>
      s.fleet.adopt(ctx, {
        account: "main",
        kind: "server",
        match: { ids: [a.providerId, b.providerId] },
      }),
    );
    const configHash = (await s.rows("config"))[0]?.hash;
    const seen = (r: { providerId: string; name: string }) => ({
      providerId: r.providerId,
      name: r.name,
      carrier: null,
      state: "running",
    });
    const decide = (items: unknown[]) =>
      s.inComponent((ctx) =>
        ctx.runMutation(internal.adopt.decide, {
          runId,
          configHash,
          key: "0:0",
          items,
        }),
      );
    // The first attempt decided [a]; the retry lists [b, a].
    await decide([seen(a)]);
    await decide([seen(b), seen(a)]);
    const found = (await s.rows("adoptFindings")).map((f) => f.providerId);
    expect(found.sort()).toEqual([a.providerId, b.providerId].sort());
  });

  test("adopting again retries a carrier write that was refused", async () => {
    const s = setup();
    const box = s.fake.seed("server", { name: "box" });
    s.fake.fail("servers.setCarrier", 1, FAKE_ERRORS.invalid);
    const match = { ids: [box.providerId] };
    const first = await adopt(s, { account: "main", kind: "server", match });
    expect(first.noCarrier).toBe(1);
    const id = idOf(first, box.providerId);

    const again = await adopt(s, { account: "main", kind: "server", match });
    expect(again).toMatchObject({ adopted: 1, noCarrier: 0, pending: 0 });
    expect(again.findings[0]).toMatchObject({
      id,
      action: "adopted",
      reason: expect.stringMatching(/^carrierSet: /),
    });
    expect(await s.rows("resources")).toHaveLength(1);
    const row = await s.row(id);
    expect(s.fake.resources("server")[0]?.carrier).toEqual({
      fleetId: "dev",
      token: row?.token,
    });
  });

  test("a carrier-none resource is not adopted while a create of its kind is unresolved", async () => {
    const s = setup({ capabilities: { carriers: { reservedIp: "none" } } });
    // This deployment's own IP create, still without a provider id.
    const pendingId = await s.inComponent((ctx) =>
      ctx.db.insert("resources", {
        kind: "reservedIp",
        account: "main",
        provider: "hetzner",
        configHash: "h",
        location: "loc-a",
        fleetId: "dev",
        token: "pendingcreate001",
        name: "reserved-ip",
        status: "creating",
        desired: { present: true },
        protected: false,
        adopted: false,
        createdAt: NOW,
      }),
    );
    const ip = s.fake.seed("reservedIp", {});
    const report = await adopt(s, {
      account: "main",
      kind: "reservedIp",
      match: { ids: [ip.providerId] },
    });
    expect(report).toMatchObject({ adopted: 0, skipped: 1 });
    expect(report.findings[0]?.reason).toMatch(
      new RegExp(`^unresolved: .*${pendingId}`),
    );
    expect(await s.rows("resources")).toHaveLength(1);
  });

  test("a resource whose token names a row still being created is registered", async () => {
    const s = setup();
    const rowId = await s.inComponent((ctx) =>
      ctx.db.insert("resources", {
        kind: "server",
        account: "main",
        provider: "hetzner",
        configHash: "h",
        location: "loc-a",
        fleetId: "dev",
        token: "creating00000001",
        name: "web-1",
        status: "creating",
        desired: { present: true },
        protected: false,
        adopted: false,
        createdAt: NOW,
      }),
    );
    const box = s.fake.seed("server", {
      carrier: { fleetId: "dev", token: "creating00000001" },
    });
    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [box.providerId] },
    });
    expect(report.findings[0]).toMatchObject({
      action: "skipped",
      id: rowId,
      reason: expect.stringMatching(/^registered: .*creating/),
    });
    expect(await s.rows("resources")).toHaveLength(1);
  });

  test("protect refuses a row that is no longer live", async () => {
    const s = setup();
    const id = await s.created();
    await s.t.run((ctx) => s.fleet.delete(ctx, id));
    await s.settle();
    expect(await s.row(id)).toMatchObject({ status: "deleted" });
    await expect(
      s.t.run((ctx) => s.fleet.protect(ctx, id)),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
  });

  test("a server being deleted and an image still pending are reported, not adopted", async () => {
    const s = setup();
    const going = s.fake.seed("server", { name: "going", state: "deleting" });
    const servers = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: [going.providerId] },
    });
    expect(servers.findings[0]).toMatchObject({
      action: "skipped",
      reason: expect.stringMatching(/^deleting: /),
    });
    const img = s.fake.seed("image", { name: "img", state: "pending" });
    const images = await adopt(s, {
      account: "main",
      kind: "image",
      match: { ids: [img.providerId] },
    });
    expect(images.findings[0]).toMatchObject({
      action: "skipped",
      reason: expect.stringMatching(/^pending: /),
    });
    expect(await s.rows("resources")).toEqual([]);
  });

  test("ids are reported not found when there is no location to list", async () => {
    const s = setup({
      provider: "aws",
      capabilities: { scope: { firewall: "location", sshKey: "location" } },
      options: { accounts: [{ id: "main", provider: "aws" }] },
    });
    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { ids: ["srv-1", "srv-2"] },
    });
    expect(report.incomplete).toMatch(/no declared region/);
    expect(report.skipped).toBe(2);
    expect(report.findings.map((f) => f.providerId).sort()).toEqual([
      "srv-1",
      "srv-2",
    ]);
    expect(report.findings[0]?.reason).toMatch(/^notFound: /);
  });
});

describe("write budget", () => {
  test("a decide batch stops within the write budget; the rest is decided by the next", async () => {
    const s = setup();
    const boxes = Array.from({ length: 300 }, (_, i) =>
      s.fake.seed("server", { name: `bulk-${i}` }),
    );
    const runId = await s.t.run((ctx) =>
      s.fleet.adopt(ctx, {
        account: "main",
        kind: "server",
        match: { namePrefix: "bulk-" },
      }),
    );
    const configHash = (await s.rows("config"))[0]?.hash;
    // Each is adopted with its carrier write queued: its row, its finding
    // and the label job's enqueue, 5 writes.
    const items = boxes.map((b) => ({
      providerId: b.providerId,
      name: b.name,
      carrier: null,
      state: "running",
    }));
    const decide = (batch: unknown[]) =>
      s.inComponent((ctx) =>
        ctx.runMutation(internal.adopt.decide, {
          runId,
          configHash,
          key: "0:0",
          items: batch,
        }),
      );
    const taken: number[] = [];
    for (let rest = items; rest.length > 0; ) {
      const n = (await decide(rest)) as number;
      expect(n).toBeGreaterThan(0);
      taken.push(n);
      rest = rest.slice(n);
    }
    expect(taken.length).toBeGreaterThan(2);
    for (const n of taken) expect(n * 5).toBeLessThanOrEqual(500);
    const found = (await s.rows("adoptFindings")).map((f) => f.providerId);
    expect(found).toHaveLength(300);
    expect(new Set(found).size).toBe(300);
    expect(await s.rows("resources")).toHaveLength(300);
  });

  test("300 matches on one page are all adopted, each once", async () => {
    const s = setup({ pageSize: 300 });
    for (let i = 0; i < 300; i++) s.fake.seed("server", { name: `bulk-${i}` });
    const report = await adopt(s, {
      account: "main",
      kind: "server",
      match: { namePrefix: "bulk-" },
    });
    expect(report).toMatchObject({ adopted: 300, skipped: 0, noCarrier: 0 });
    const rows = await s.rows("resources");
    expect(rows).toHaveLength(300);
    expect(new Set(rows.map((r) => r.providerId)).size).toBe(300);
    expect(
      s.fake.calls.filter((c) => c.method === "servers.setCarrier"),
    ).toHaveLength(300);
  });
});

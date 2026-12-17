/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  CatalogLocation,
  CatalogType,
  FleetEvent,
} from "../../src/client/index.js";
import {
  createFakeAdapter,
  register,
  registerAdapter,
  resetAdapters,
} from "../../src/test.js";
import { clock } from "../../test/harness.js";
import { api, internal } from "./_generated/api";
import { fleet } from "./fleet";
import { demoAccounts, keepTheRecent, watchFirst } from "./readmeExamples";
import schema from "./schema";

vi.hoisted(() => {
  Object.assign(process.env, {
    FLEET_ID: "example",
    CONVEX_SITE_URL: "https://example.convex.site",
    HETZNER_TOKEN: "hetzner-token",
    HETZNER_READ_TOKEN: "hetzner-read-token",
    AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
  });
});

const modules = import.meta.glob(["./**/*.*s", "!./**/*.test.ts"]);
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const HOUR = 3_600_000;

const location = (code: string): CatalogLocation => ({
  code,
  country: "DE",
  continent: "EU",
  bootScript: true,
});
const type = (
  name: string,
  cpus: number,
  at: string[],
  hourly: string,
  currency: string,
): CatalogType => ({
  type: name,
  cpus,
  memoryMb: 4096,
  arch: "x86",
  locations: at.map((code) => ({ code, available: true, hourly })),
  currency,
  pricesComplete: true,
});

/** The example deployed against a fake for each provider it declares. */
function deploy() {
  const t = convexTest(schema, modules);
  register(t);
  const hetzner = createFakeAdapter({
    provider: "hetzner",
    capabilities: fleet.capabilities("hetzner"),
    catalog: {
      locations: [location("fsn1"), location("nbg1")],
      types: [
        type("cx22", 2, ["fsn1", "nbg1"], "0.0060", "EUR"),
        type("cx32", 4, ["fsn1", "nbg1"], "0.0110", "EUR"),
      ],
    },
  });
  const aws = createFakeAdapter({
    provider: "aws",
    capabilities: fleet.capabilities("aws"),
    catalog: {
      locations: [location("eu-central-1")],
      types: [type("t3.small", 2, ["eu-central-1"], "0.0240", "USD")],
    },
  });
  registerAdapter("hetzner", hetzner);
  registerAdapter("aws", aws);
  const { settle, advance } = clock(t);
  return { t, hetzner, aws, settle: () => settle(), advance };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetAdapters();
});

describe("the docs' samples against the fake", () => {
  test("startBuilder creates in one place, from a base image, expiring", async () => {
    const { t, hetzner, settle } = deploy();
    const id = await t.mutation(internal.readmeExamples.startBuilder, {
      name: "build-1",
    });
    await settle();
    const info = await t.query(internal.fleet.server, { id });
    expect(info).toMatchObject({
      status: "created",
      location: "fsn1",
      image: "base-ubuntu-24.04",
      expiresAt: NOW + 6 * HOUR,
    });
    expect(hetzner.resources("sshKey")).toHaveLength(1);
  });

  test("myServer and reboot answer only the caller's tenant", async () => {
    const { t, hetzner, settle } = deploy();
    const id = await t.mutation(internal.fleet.launch, {
      name: "web-1",
      tenant: "acme",
      role: "web",
    });
    await settle();
    const acme = t.withIdentity({ subject: "acme" });
    const other = t.withIdentity({ subject: "globex" });
    expect(await acme.query(internal.fleet.server, { id })).not.toBeNull();
    expect((await acme.query(api.readmeExamples.myServer, { id }))?.id).toBe(
      id,
    );
    expect(await other.query(api.readmeExamples.myServer, { id })).toBeNull();
    await expect(
      other.mutation(api.readmeExamples.reboot, { id }),
    ).rejects.toThrow(/no such server/);
    await acme.mutation(api.readmeExamples.reboot, { id });
    await settle();
    expect(
      hetzner.calls.filter((c) => c.method === "servers.power"),
    ).toHaveLength(1);
  });

  test("sleep keeps the reserved IP; wake binds a new server to it", async () => {
    const { t, hetzner, settle } = deploy();
    const ip = await t.mutation(internal.readmeExamples.reserveAddress, {
      tenant: "acme",
    });
    await settle();
    const first = await t.mutation(internal.readmeExamples.wake, {
      ip,
      tenant: "acme",
    });
    await settle();
    expect(await t.query(internal.fleet.server, { id: first })).toMatchObject({
      status: "created",
      location: "fsn1",
      reservedIp: ip,
    });

    await t.mutation(internal.readmeExamples.sleep, { server: first });
    await settle();
    expect(hetzner.resources("server")).toEqual([]);
    expect(hetzner.resources("reservedIp")).toHaveLength(1);
    expect(await t.query(internal.fleet.server, { id: ip })).toMatchObject({
      status: "created",
      observed: { state: "unattached" },
    });

    const second = await t.mutation(internal.readmeExamples.wake, {
      ip,
      tenant: "acme",
    });
    await settle();
    expect(await t.query(internal.fleet.server, { id: second })).toMatchObject({
      status: "created",
      reservedIp: ip,
    });
  });

  test("capture and fromImage: a snapshot pins the create to its account", async () => {
    const { t, hetzner, settle } = deploy();
    const server = await t.mutation(internal.fleet.launch, {
      name: "web-1",
      role: "web",
    });
    await settle();
    const image = await t.mutation(internal.readmeExamples.capture, {
      server,
    });
    await settle();
    expect((await t.query(internal.fleet.server, { id: image }))?.status).toBe(
      "created",
    );
    const id = await t.mutation(internal.readmeExamples.fromImage, { image });
    await settle();
    const info = await t.query(internal.fleet.server, { id });
    expect(info).toMatchObject({ status: "created", account: "hetzner-main" });
    const [made] = hetzner.resources("image");
    expect(info?.image).toBe(made?.providerId);
  });

  test("usageReport, tenantUsage and myUsagePage agree", async () => {
    const { t, settle, advance } = deploy();
    await t.mutation(internal.fleet.syncCatalog, {});
    await settle();
    const id = await t.mutation(internal.fleet.launch, {
      name: "web-1",
      tenant: "acme",
      role: "web",
    });
    await settle();
    const from = (await t.query(internal.fleet.server, { id }))
      ?.startedAt as number;
    await advance(2 * HOUR);
    const to = from + 2 * HOUR;

    const report = await t.action(internal.readmeExamples.usageReport, {
      from,
      to,
    });
    const line = {
      tenant: "acme",
      account: "hetzner-main",
      kind: "server",
      currency: "EUR",
      resources: 1,
      hours: 2,
      cost: "0.012",
    };
    // Every tenant: the server's line, and the firewall's and key's (no
    // tenant, no price: listed unpriced, never costed at zero).
    expect(report.lines).toContainEqual(line);
    expect(report.unpriced).toHaveLength(2);
    const merged = await t.action(internal.readmeExamples.tenantUsage, {
      tenant: "acme",
      from,
      to,
    });
    expect(merged.lines).toEqual([line]);
    const page = await t
      .withIdentity({ subject: "acme" })
      .query(api.readmeExamples.myUsagePage, { from, to });
    expect(page.done).toBe(page.cursor === undefined);
  });

  test("adoptWorkers brings a server in, protected", async () => {
    const { t, hetzner, settle } = deploy();
    hetzner.seed("server", { name: "worker-1", location: "fsn1" });
    hetzner.seed("server", { name: "db-1", location: "fsn1" });
    const runId = await t.mutation(internal.readmeExamples.adoptWorkers, {});
    await settle();
    const report = await t.query(internal.readmeExamples.adoptionReport, {
      runId,
    });
    expect(report).toMatchObject({ adopted: 1, kind: "server" });
    const adopted = report?.findings.find((f) => f.action === "adopted");
    const row = await t.query(internal.fleet.server, {
      id: adopted?.id as string,
    });
    expect(row).toMatchObject({
      adopted: true,
      protected: true,
      tenant: "internal",
    });
  });

  test("the register's list samples, the catalog and availability", async () => {
    const { t, settle } = deploy();
    await t.mutation(internal.fleet.syncCatalog, {});
    await settle();
    await t.mutation(internal.fleet.launch, {
      name: "web-1",
      tenant: "acme",
      role: "web",
    });
    await settle();
    const paginationOpts = { numItems: 10, cursor: null };
    const firewalls = await t.query(internal.readmeExamples.webFirewalls, {
      paginationOpts,
    });
    expect(firewalls.page.map((r) => r.group)).toEqual(["web"]);
    const mine = await t
      .withIdentity({ subject: "acme" })
      .query(api.readmeExamples.myServers, { paginationOpts });
    expect(mine.page).toHaveLength(1);
    const booted = await t.query(internal.readmeExamples.euServers, {
      paginationOpts,
    });
    expect(booted.page).toEqual([]);

    expect(
      await t.query(api.readmeExamples.cheapest, {
        location: "fsn1",
        cpus: 4,
        currency: "EUR",
      }),
    ).toEqual({ account: "hetzner-main", type: "cx32", hourly: "0.0110" });
    expect(
      (await t.query(api.readmeExamples.accountStatus, {})).map((a) => [
        a.id,
        a.provider,
      ]),
    ).toEqual([
      ["hetzner-main", "hetzner"],
      ["aws-main", "aws"],
    ]);
    const availability = await t.query(api.readmeExamples.euAvailability, {});
    expect(availability.candidates.map((c) => c.available)).toEqual([
      true,
      true,
      null, // AWS declares no stock signal
    ]);
  });

  test("the sweep sample reads a run's findings; watchFirst is a dry run", async () => {
    const { t, settle } = deploy();
    const [runId] = await t.mutation(internal.fleet.sweep, {});
    await settle();
    const report = await t.query(internal.readmeExamples.sweepFindings, {
      runId: runId as string,
    });
    expect(report?.finishedAt).toBeDefined();
    expect(watchFirst).toEqual({ dryRun: true, grace: "2h" });
  });

  test("the retention sample keeps a month of rows and three of sweep history", () => {
    expect(keepTheRecent).toEqual({ rows: "30d", sweep: "90d" });
  });

  test("credentials samples: a read-only token for reads, nothing for another fleet", async () => {
    const t = convexTest(schema, modules);
    const ask = (purpose: "read" | "create", fleetId = "example") =>
      t.query(internal.readmeExamples.scopedCredentials, {
        account: "hetzner-main",
        purpose,
        fleetId,
      });
    expect(await ask("read")).toEqual({ token: "hetzner-read-token" });
    expect(await ask("create")).toEqual({ token: "hetzner-token" });
    expect(await ask("create", "prod")).toBeNull();
    expect(demoAccounts[0]).toMatchObject({ simulated: true });
    // `null` for every purpose or for none: with no read-write token, the
    // account has none; a read token alone is a mistake.
    const saved = { ...process.env };
    try {
      process.env.HETZNER_TOKEN = "";
      process.env.HETZNER_READ_TOKEN = "";
      expect(await ask("read")).toBeNull();
      expect(await ask("create")).toBeNull();
      process.env.HETZNER_READ_TOKEN = "hetzner-read-token";
      await expect(ask("read")).rejects.toThrow(/HETZNER_TOKEN/);
      process.env.HETZNER_TOKEN = "hetzner-token";
      process.env.HETZNER_READ_TOKEN = "";
      expect(await ask("read")).toEqual({ token: "hetzner-token" });
      process.env.FLEET_ID = "";
      await expect(ask("create", "")).rejects.toThrow(/FLEET_ID/);
    } finally {
      Object.assign(process.env, saved);
    }
  });

  test("a fleet built per call from saved settings applies each edit from the next call on", async () => {
    const { t, hetzner, settle } = deploy();
    const saved = { ...process.env };
    vi.stubGlobal("fetch", async () => Response.json({ token: "user-token" }));
    try {
      Object.assign(process.env, {
        SECRETS_URL: "https://secrets.example",
        SECRETS_TOKEN: "store-token",
      });
      const declarations = (location: string, sources: string[]) => ({
        accounts: [{ id: "user-hetzner", provider: "hetzner" }],
        regions: [
          {
            name: "home",
            candidates: [
              {
                account: "user-hetzner",
                location,
                serverType: "cx22",
                image: "ubuntu-24.04",
              },
            ],
          },
        ],
        firewalls: [
          {
            name: "ssh",
            inbound: [{ protocol: "tcp", ports: "22", sources }],
          },
        ],
      });
      const settings = await t.run((ctx) =>
        ctx.db.insert("fleetSettings", {
          declarations: declarations("fsn1", ["198.51.100.7/32"]),
        }),
      );
      const launch = (name: string) =>
        t.mutation(internal.readmeExamples.launchSaved, {
          name,
          region: "home",
          firewall: "ssh",
        });
      const first = await launch("box-1");
      await settle();
      expect(await t.query(internal.fleet.server, { id: first })).toMatchObject(
        { status: "created", account: "user-hetzner", location: "fsn1" },
      );
      // The user edits the firewall's sources and the region's location.
      await t.run((ctx) =>
        ctx.db.patch(settings, {
          declarations: declarations("nbg1", ["198.51.100.8/32"]),
        }),
      );
      await t.mutation(internal.readmeExamples.savedTick, {});
      await settle();
      const updates = hetzner.calls.filter(
        (c) => c.method === "firewalls.update",
      );
      expect(updates).toHaveLength(1);
      expect(updates[0]?.args[1]).toMatchObject({
        inbound: [
          { protocol: "tcp", ports: "22", sources: ["198.51.100.8/32"] },
        ],
      });
      const second = await launch("box-2");
      await settle();
      expect(
        await t.query(internal.fleet.server, { id: second }),
      ).toMatchObject({ status: "created", location: "nbg1" });
      // From an action, through the settings query.
      await t.action(internal.readmeExamples.refreshSaved, { id: second });
      await settle();
      expect(
        hetzner.calls.filter((c) => c.method === "servers.get"),
      ).toHaveLength(1);
      // The first server stays where it was made.
      expect(await t.query(internal.fleet.server, { id: first })).toMatchObject(
        { status: "created", location: "fsn1" },
      );
    } finally {
      vi.unstubAllGlobals();
      Object.assign(process.env, saved);
    }
  });

  test("the boot script without a callback reports in only with a base", async () => {
    const t = convexTest(schema, modules);
    const render = (bootedUrl: string | null, bootToken: string | null) =>
      t.query(internal.readmeExamples.renderWithoutCallback, {
        id: "row-1",
        tenant: null,
        bootedUrl,
        bootToken,
        params: {},
      });
    const offline = await render(null, null);
    expect(offline).toContain("id=row-1");
    expect(offline).not.toContain("curl");
    expect(
      await render("https://example.convex.site/fleet/booted", "tok"),
    ).toContain("https://example.convex.site/fleet/booted");
  });

  test("checkServer refreshes the server's observed state", async () => {
    const { t, hetzner, settle, advance } = deploy();
    const id = await t.mutation(internal.fleet.launch, {
      name: "web-1",
      role: "web",
    });
    await settle();
    await advance(2 * 60_000);
    const server = await t.query(internal.fleet.server, { id });
    hetzner.update("server", server?.providerId as string, { state: "off" });
    await t.mutation(internal.readmeExamples.checkServer, { id });
    await settle();
    expect(
      (await t.query(internal.fleet.server, { id }))?.observed?.state,
    ).toBe("off");
  });

  test("the vault sample: the store's answer, null only when it says none, a throw for any failure", async () => {
    const t = convexTest(schema, modules);
    const saved = { ...process.env };
    const answer = vi.fn<() => Response>();
    vi.stubGlobal("fetch", async () => answer());
    try {
      Object.assign(process.env, {
        SECRETS_URL: "https://secrets.example",
        SECRETS_TOKEN: "store-token",
      });
      const ask = () =>
        t.action(internal.readmeExamples.vaultCredentials, {
          account: "hetzner-main",
          purpose: "create",
          fleetId: "example",
        });
      answer.mockReturnValue(Response.json({ token: "from-the-store" }));
      expect(await ask()).toEqual({ token: "from-the-store" });
      // The store says so itself: no entry for the account.
      answer.mockReturnValue(Response.json(null));
      expect(await ask()).toBeNull();
      // A 404 may be a wrong URL or route, not "no entry": it throws.
      answer.mockReturnValue(new Response(null, { status: 404 }));
      await expect(ask()).rejects.toThrow(/404/);
      answer.mockReturnValue(new Response(null, { status: 503 }));
      await expect(ask()).rejects.toThrow(/503/);
    } finally {
      vi.unstubAllGlobals();
      Object.assign(process.env, saved);
    }
  });

  test("the offer recipe offers only the providers whose accounts have credentials", async () => {
    const { t, settle } = deploy();
    const saved = { ...process.env };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // AWS has no keys on this deployment.
      process.env.AWS_ACCESS_KEY_ID = "";
      process.env.AWS_SECRET_ACCESS_KEY = "";
      expect(await t.query(api.readmeExamples.offeredProviders, {})).toEqual(
        [],
      );
      await t.mutation(internal.fleet.syncCatalog, {});
      await settle();
      expect(await t.query(api.readmeExamples.offeredProviders, {})).toEqual([
        "hetzner",
      ]);
    } finally {
      Object.assign(process.env, saved);
    }
  });

  test("logEvent logs every event, and warns on a final failure", async () => {
    const t = convexTest(schema, modules);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const events: FleetEvent[] = [
      {
        type: "status",
        id: "a",
        status: "failed",
        previous: "creating",
        failingOver: true,
      },
      {
        type: "status",
        id: "b",
        status: "failed",
        previous: "creating",
        attemptOf: "a",
      },
      {
        type: "catalogChanged",
        account: "hetzner-main",
        serverType: "cx22",
        location: "fsn1",
        field: "hourly",
        old: "0.0060",
        new: "0.0070",
      },
    ];
    for (const event of events) {
      await t.mutation(internal.readmeExamples.logEvent, { event });
    }
    expect(warn.mock.calls).toEqual([["a failed for good"]]);
    expect(log.mock.calls.at(-1)).toEqual([
      "hetzner-main cx22 at fsn1: hourly 0.0060 → 0.0070",
    ]);
  });
});

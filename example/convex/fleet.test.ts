/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CatalogLocation, CatalogType } from "../../src/client/index.js";
import {
  createFakeAdapter,
  FAKE_ERRORS,
  type FakeAdapter,
  register,
  registerAdapter,
  resetAdapters,
} from "../../src/test.js";
import { clock } from "../../test/harness.js";
import { internal } from "./_generated/api";
import crons from "./crons";
import { fleet } from "./fleet";
import schema from "./schema";

// `fleet.ts` reads FLEET_ID and CONVEX_SITE_URL when it loads, as a
// deployment's module does, so they are set before any import.
vi.hoisted(() => {
  Object.assign(process.env, {
    FLEET_ID: "example",
    CONVEX_SITE_URL: "https://example.convex.site",
    HETZNER_TOKEN: "hetzner-token",
    AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
  });
});

const modules = import.meta.glob(["./**/*.*s", "!./**/*.test.ts"]);
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);

const location = (code: string): CatalogLocation => ({
  code,
  country: "DE",
  continent: "EU",
  bootScript: true,
});
const type = (
  name: string,
  at: string[],
  price: { hourly: string; monthly: string },
  currency: string,
): CatalogType => ({
  type: name,
  cpus: 2,
  memoryMb: 4096,
  arch: "x86",
  locations: at.map((code) => ({ code, available: true, ...price })),
  currency,
  pricesComplete: true,
});

/** The example deployed against two fakes, one per provider it declares. */
function deploy() {
  const t = convexTest(schema, modules);
  register(t);
  const hetzner = createFakeAdapter({
    provider: "hetzner",
    capabilities: fleet.capabilities("hetzner"),
    catalog: {
      locations: [location("fsn1"), location("nbg1")],
      types: [
        type(
          "cx22",
          ["fsn1", "nbg1"],
          { hourly: "0.0060", monthly: "3.79" },
          "EUR",
        ),
      ],
    },
  });
  const aws = createFakeAdapter({
    provider: "aws",
    capabilities: fleet.capabilities("aws"),
    catalog: {
      locations: [location("eu-central-1")],
      types: [
        type(
          "t3.small",
          ["eu-central-1"],
          { hourly: "0.0240", monthly: "17.52" },
          "USD",
        ),
      ],
    },
  });
  registerAdapter("hetzner", hetzner);
  registerAdapter("aws", aws);
  // Runs what is due now, never the boot deadline 15 minutes on.
  const { settle } = clock(t);
  return { t, hetzner, aws, settle: () => settle() };
}

/** The boot script the provider was handed for the one server create. */
function scriptOf(fake: FakeAdapter): string {
  const create = fake.calls.find((c) => c.method === "servers.create");
  const input = create?.args[0] as { bootScript?: string } | undefined;
  if (input?.bootScript === undefined) throw new Error("no boot script sent");
  return input.bootScript;
}

/** The booted URL and the token's JSON body in a rendered script (its `runcmd` line). */
function bootedCallIn(script: string): { url: URL; body: string } {
  const line = script.split("\n").find((l) => l.includes("/fleet/booted"));
  const m = line?.match(/-d, ("(?:[^"\\]|\\.)*"), ("https:\/\/[^"]+")\]$/);
  if (!m) throw new Error("no booted call in the script");
  return {
    body: JSON.parse(m[1] as string) as string,
    url: new URL(JSON.parse(m[2] as string) as string),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  resetAdapters();
});

describe("the example app against the fake", () => {
  test("a region launch is made on its first candidate, with its firewall, keys and script", async () => {
    const { t, hetzner, aws, settle } = deploy();
    // The catalog's price is recorded at create, so sync it first.
    await t.mutation(internal.fleet.syncCatalog, {});
    await settle();
    const id = await t.mutation(internal.fleet.launch, {
      name: "web-1",
      tenant: "acme",
      role: "web",
    });
    await settle();

    const info = await t.query(internal.fleet.server, { id });
    expect(info).toMatchObject({
      id,
      status: "created",
      account: "hetzner-main",
      provider: "hetzner",
      location: "fsn1",
      serverType: "cx22",
      region: "eu",
      tenant: "acme",
      costAtCreation: {
        hourly: "0.0060",
        monthly: "3.79",
        currency: "EUR",
        source: "catalog",
      },
    });
    expect(hetzner.resources("firewall")).toHaveLength(1);
    expect(hetzner.resources("sshKey")).toHaveLength(1);
    expect(aws.resources("server")).toEqual([]);

    // The script is the example's cloud-init, with the booted URL in it.
    const script = scriptOf(hetzner);
    expect(script.startsWith("#cloud-config\n")).toBe(true);
    expect(script).toContain(JSON.stringify(`id=${id}\nrole=web\n`));
    const booted = bootedCallIn(script);
    expect(booted.url.href).toBe("https://example.convex.site/fleet/booted");
    expect(JSON.parse(booted.body)).toEqual({
      token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
  });

  test("the booted route moves the server to booted once", async () => {
    const { t, hetzner, settle } = deploy();
    const id = await t.mutation(internal.fleet.launch, {
      name: "web-1",
      role: "web",
    });
    await settle();
    const { url, body } = bootedCallIn(scriptOf(hetzner));
    const call = () =>
      t.fetch(url.pathname, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });

    const first = await call();
    expect(first.status).toBe(204);
    const again = await call();
    expect(again.status).toBe(404);
    await settle();

    expect((await t.query(internal.fleet.server, { id }))?.status).toBe(
      "booted",
    );
    const events = await t.run((ctx) =>
      ctx.db
        .query("fleetEvents")
        .withIndex("by_server", (q) => q.eq("server", id))
        .collect(),
    );
    expect(events.map((e) => e.event.type)).toContain("booted");
  });

  test("a capacity refusal fails over, and every event maps to the id the app holds", async () => {
    const { t, hetzner, settle } = deploy();
    hetzner.setStock("fsn1", "cx22", false);
    const id = await t.mutation(internal.fleet.launch, {
      name: "web-1",
      role: "web",
    });
    await settle();

    const info = await t.query(internal.fleet.server, { id });
    expect(info).toMatchObject({
      status: "created",
      location: "nbg1",
      attemptOf: id,
      attempt: { index: 1, of: 3 },
    });
    const events = await t.run((ctx) =>
      ctx.db
        .query("fleetEvents")
        .withIndex("by_server", (q) => q.eq("server", id))
        .collect(),
    );
    // Both attempts' events land under the first id: its `failed` (going
    // on) and the second attempt's `created`, which carries `attemptOf`.
    const statuses = events.flatMap((e) =>
      e.event.type === "status" ? [e.event] : [],
    );
    expect(statuses).toContainEqual(
      expect.objectContaining({ id, status: "failed", failingOver: true }),
    );
    expect(statuses).toContainEqual(
      expect.objectContaining({
        id: info?.id,
        status: "created",
        attemptOf: id,
      }),
    );
  });

  test("a delete removes the server at the provider", async () => {
    const { t, hetzner, settle } = deploy();
    const id = await t.mutation(internal.fleet.launch, {
      name: "web-1",
      role: "web",
    });
    await settle();
    await t.mutation(internal.fleet.remove, { id });
    await settle();
    expect(hetzner.resources("server")).toEqual([]);
    expect((await t.query(internal.fleet.server, { id }))?.status).toBe(
      "deleted",
    );
  });

  test("the cron wrappers sync the catalog, tick and sweep", async () => {
    const { t, settle } = deploy();
    await t.mutation(internal.fleet.syncCatalog, {});
    await settle();
    const view = await t.run((ctx) => fleet.catalog(ctx, { type: "cx22" }));
    expect(view.types.map((x) => [x.account, x.type])).toEqual([
      ["hetzner-main", "cx22"],
    ]);

    await t.mutation(internal.fleet.tick, {});
    const runs = await t.mutation(internal.fleet.sweep, {});
    await settle();
    // One run per declared account and kind, rows or none.
    expect(runs.length).toBeGreaterThanOrEqual(2);
    const report = await t.run((ctx) =>
      fleet.sweepReport(ctx, runs[0] as string),
    );
    expect(report?.finishedAt).toBeDefined();
  });

  test("an unexpected refusal is final, with no failover", async () => {
    const { t, hetzner, aws, settle } = deploy();
    hetzner.fail("servers.create", 1, FAKE_ERRORS.invalid);
    const id = await t.mutation(internal.fleet.launch, {
      name: "web-1",
      role: "web",
    });
    await settle();
    const info = await t.query(internal.fleet.server, { id });
    expect(info).toMatchObject({ status: "failed", location: "fsn1" });
    expect(info?.failure).toMatch(/^validation: /);
    expect(aws.calls).toEqual([]);
  });
});

describe("the example's schedules and credentials", () => {
  test("crons.ts runs tick every minute, the sweep daily and the catalog hourly", () => {
    const jobs = (
      crons as unknown as {
        crons: Record<string, { name: string; schedule: { type: string } }>;
      }
    ).crons;
    expect(
      Object.entries(jobs).map(([label, j]) => [
        label,
        j.name,
        j.schedule.type,
      ]),
    ).toEqual([
      ["fleet tick", "fleet:tick", "interval"],
      ["fleet sweep", "fleet:sweep", "daily"],
      ["fleet catalog", "fleet:syncCatalog", "hourly"],
    ]);
  });

  test("credentials are read by name, and refused to another deployment's jobs", async () => {
    const t = convexTest(schema, modules);
    const own = await t.query(internal.fleet.credentials, {
      account: "aws-main",
      purpose: "create",
      fleetId: "example",
    });
    expect(own).toEqual({
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "aws-secret",
    });
    const imported = await t.query(internal.fleet.credentials, {
      account: "hetzner-main",
      purpose: "delete",
      fleetId: "prod",
    });
    expect(imported).toBeNull();
  });
});

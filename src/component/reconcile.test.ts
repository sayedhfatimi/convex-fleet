/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../test/app/script.js";
import { HOUR, MINUTE, NOW, setup } from "../../test/harness.js";
import { FAKE_ERRORS } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import { internal } from "./_generated/api.js";

// Each test drives a whole pool through fake time; on a loaded machine
// that can take longer than the 5 s default.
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

const callsOf = (fake: { calls: { method: string }[] }, method: string) =>
  fake.calls.filter((c) => c.method === method);

describe("reconciliation", () => {
  test("ambiguous create becomes unknown and reconciles by token", async () => {
    const { fake, created, row, t, fleet, until, settle } = setup();
    fake.loseResponse("servers.create");
    const id = await created();
    const lost = await row(id);
    expect(lost).toMatchObject({ status: "unknown" });
    expect(lost?.providerId).toBeUndefined();
    expect(lost?.nextCheckAt).toBeGreaterThan(NOW);
    // The provider made it.
    expect(fake.resources("server")).toHaveLength(1);

    // Not due yet: the tick leaves it.
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    expect(callsOf(fake, "servers.findByToken")).toEqual([]);

    await until(lost?.nextCheckAt as number);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    const server = fake.resources("server")[0];
    expect(await row(id)).toMatchObject({
      status: "created",
      providerId: server?.providerId,
      ip: server?.ipv4,
      observed: { state: "running" },
    });
    expect(callsOf(fake, "servers.findByToken")).toHaveLength(1);
    // Never created twice.
    expect(callsOf(fake, "servers.create")).toHaveLength(1);
  });

  test("imported row from another fleet is not reconciled", async () => {
    const {
      fake,
      created,
      row,
      rows,
      t,
      fleet,
      makeFleet,
      until,
      settle,
      inComponent,
    } = setup();
    // Prod's ambiguous create, its row imported into dev's register: the
    // resource carries prod's id, as the row does.
    const prod = makeFleet({ fleetId: "prod" });
    fake.loseResponse("servers.create");
    const id = await created({}, prod);
    const lost = await row(id);
    expect(lost).toMatchObject({ status: "unknown", fleetId: "prod" });
    expect(fake.resources("server")[0]?.carrier).toMatchObject({
      fleetId: "prod",
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await until(lost?.nextCheckAt as number);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    const after = await row(id);
    // Dev never looks it up, never writes prod's resource onto the row,
    // and stops taking it on.
    expect(callsOf(fake, "servers.findByToken")).toEqual([]);
    expect(after).toMatchObject({ status: "unknown", fleetId: "prod" });
    expect(after?.providerId).toBeUndefined();
    expect(after?.nextCheckAt).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("another fleet"));

    // A lookup already queued (under dev's config) finds the row foreign
    // and does nothing.
    const configs = (await rows("config")) as unknown as {
      hash: string;
      config: { fleetId: string };
    }[];
    const devHash = configs.find((c) => c.config.fleetId === "dev")?.hash;
    expect(devHash).toBeDefined();
    type Scheduling = {
      scheduler: {
        runAfter(ms: number, ref: unknown, args: unknown): Promise<unknown>;
      };
    };
    await inComponent((ctx) =>
      (ctx as unknown as Scheduling).scheduler.runAfter(
        0,
        internal.reconcile.resolve,
        { rowId: id, configHash: devHash as string },
      ),
    );
    await settle();
    expect(callsOf(fake, "servers.findByToken")).toEqual([]);
    expect((await row(id))?.providerId).toBeUndefined();
  });

  test("carrier-none ambiguous create fails as unverifiable", async () => {
    const { fake, created, row } = setup({
      capabilities: { carriers: { server: "none" } },
    });
    fake.loseResponse("servers.create");
    const id = await created();
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/^unverifiable: /);
    expect(r?.nextCheckAt).toBeUndefined();
  });

  test("an unknown row is failed only once the grace has passed", async () => {
    const { fake, created, row, t, fleet, until, settle } = setup();
    // A 503: the provider may or may not have made it (here it didn't).
    fake.fail("servers.create", 1, FAKE_ERRORS.transient);
    const id = await created();
    expect(await row(id)).toMatchObject({ status: "unknown" });

    // Inside the grace a miss (eventual consistency, say) never fails it.
    await until(NOW + 2 * MINUTE);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    expect(callsOf(fake, "servers.findByToken")).toHaveLength(1);
    expect(await row(id)).toMatchObject({ status: "unknown" });

    await until(NOW + HOUR + MINUTE);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/not found/);
    expect(r?.nextCheckAt).toBeUndefined();
  });

  test("a create stuck in creating is reconciled by the tick", async () => {
    const { fake, create, row, t, fleet, inComponent, until, settle } = setup();
    const id = await create();
    const token = (await row(id))?.token as string;
    // The action made the server, then died before any write and before
    // its onComplete.
    await inComponent((ctx) =>
      ctx.db.patch(id, { status: "creating", nextCheckAt: NOW + 15 * MINUTE }),
    );
    const seeded = fake.seed("server", {
      name: "web-1",
      location: "loc-a",
      serverType: "small",
      state: "running",
      carrier: { fleetId: "dev", token },
    });
    await settle();
    expect(callsOf(fake, "servers.create")).toEqual([]);

    await until(NOW + 15 * MINUTE);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    expect(await row(id)).toMatchObject({
      status: "created",
      providerId: seeded.providerId,
    });
  });

  test("a resource found by token with another fleet's id is not taken", async () => {
    const { fake, created, row, t, fleet, until, settle } = setup();
    fake.fail("servers.create", 1, FAKE_ERRORS.transient);
    const id = await created();
    const token = (await row(id))?.token as string;
    fake.seed("server", {
      name: "web-1",
      location: "loc-a",
      serverType: "small",
      carrier: { fleetId: "other", token },
    });
    await until(NOW + 2 * MINUTE);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    expect(await row(id)).toMatchObject({ status: "unknown" });
    expect((await row(id))?.providerId).toBeUndefined();
  });

  test("a miss within 60 s of the call never fails the row, whatever the grace", async () => {
    const { fake, created, row, t, fleet, until, settle, inComponent } = setup({
      options: { sweep: { grace: "10s" } },
    });
    fake.fail("servers.create", 1, FAKE_ERRORS.transient);
    const id = await created();
    // The call went out late (a long lease queue): just now.
    const calledAt = NOW + 5 * MINUTE;
    await until(calledAt);
    await inComponent((ctx) =>
      ctx.db.patch(id, { madeAt: calledAt, nextCheckAt: calledAt }),
    );
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    expect(callsOf(fake, "servers.findByToken")).toHaveLength(1);
    expect(await row(id)).toMatchObject({ status: "unknown" });

    await until(calledAt + 2 * MINUTE);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    expect(await row(id)).toMatchObject({ status: "failed" });
  });
});

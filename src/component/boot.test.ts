/// <reference types="vite/client" />
import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MOUNTED_OPTIONS, mounted } from "../../test/app/http.js";
import {
  type BootCall,
  resetScript,
  SCRIPT_MARKER,
  script,
  TEST_TOKEN,
} from "../../test/app/script.js";
import {
  BOOT_URL_BASE,
  COMPONENT_PATHS,
  MINUTE,
  NOW,
  POOLS,
  type Row,
  SECOND,
  setup,
} from "../../test/harness.js";
import { FAKE_ERRORS } from "../providers/fake.js";
import { resetAdapters } from "../providers/registry.js";
import { base64url } from "../shared/hash.js";
import schema from "./schema.js";

// Each test drives a whole pool through fake time; on a loaded machine
// that can take longer than the 5 s default.
vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
  mounted.options = MOUNTED_OPTIONS;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetAdapters();
});

const WORKPOOL_TABLES = [
  "globals",
  "internalState",
  "work",
  "pendingStart",
  "pendingCompletion",
  "pendingCancelation",
  "deadLetter",
  "payload",
];
const BATCH_WORKER_TABLES = ["workers", "workerState"];

type Fetcher = {
  fetch(path: string, init?: RequestInit): Promise<Response>;
};

/** Where the test app mounts the booted handler. */
const BOOTED_PATH = new URL(BOOT_URL_BASE).pathname;

/**
 * A server calling the booted route with `token` (none: an empty POST),
 * through the test app's mounted handler: in a JSON body, as a Bearer
 * header, or (refused) in the query string.
 */
function post(
  t: Fetcher,
  token: string | undefined,
  via: "body" | "bearer" | "query" = "body",
): Promise<Response> {
  if (token === undefined) return t.fetch(BOOTED_PATH, { method: "POST" });
  switch (via) {
    case "body":
      return t.fetch(BOOTED_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
    case "bearer":
      return t.fetch(BOOTED_PATH, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
    case "query":
      return t.fetch(`${BOOTED_PATH}?t=${token}`, { method: "POST" });
  }
}

/** The boot token the `bootScript` handle got for the `n`th create. */
function tokenOf(n = 0): string {
  const token = (script.bootCalls[n] as BootCall).bootToken;
  if (token === null) throw new Error(`create ${n} got no boot token`);
  return token;
}

const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

/** A response as a client sees it, to compare refusals. */
const answer = async (r: Response) => ({
  status: r.status,
  body: await r.text(),
  headers: [...r.headers.entries()],
});

const eventsOf = (type: string) => script.events.filter((e) => e.type === type);

const callsOf = (fake: { calls: { method: string }[] }, method: string) =>
  fake.calls.filter((c) => c.method === method);

/** A time from `at` to a second later (the handler's own work moves the fake clock a little). */
const nearly = (at: number) => ({
  asymmetricMatch: (x: unknown) =>
    typeof x === "number" && x >= at && x < at + SECOND,
  toString: () => `a time just after ${at}`,
});

type InComponentFn = ReturnType<typeof setup>["inComponent"];

/** Cancels the pending deadline checks, as a data import (which carries no scheduled functions) would. */
function cancelDeadlineChecks(inComponent: InComponentFn): Promise<number> {
  return inComponent(async (ctx) => {
    const c = ctx as typeof ctx & {
      scheduler: { cancel(id: string): Promise<void> };
    };
    const all = await ctx.db.system.query("_scheduled_functions").collect();
    const checks = all.filter(
      (f) =>
        f.name === "boot:deadline" &&
        (f.state as { kind: string }).kind === "pending",
    );
    for (const f of checks) await c.scheduler.cancel(f._id);
    return checks.length;
  });
}

const tokenHashOf = (row: Row | null) =>
  (row?.boot as { tokenHash?: string } | undefined)?.tokenHash;

const deadlineOf = (row: Row | null) =>
  (row?.boot as { deadline?: number } | undefined)?.deadline;

describe("boot", () => {
  test("booted marks the row once", async () => {
    const { t, created, row, settle, advance, fleet } = setup();
    const id = await created();
    expect(await row(id)).toMatchObject({
      status: "created",
      boot: {
        tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        deadline: expect.any(Number),
      },
    });

    const at = Date.now();
    const first = await post(t, tokenOf());
    expect(first.status).toBe(204);
    expect(await first.text()).toBe("");
    await settle();
    const booted = await row(id);
    expect(booted).toMatchObject({
      status: "booted",
      boot: { bootedAt: nearly(at) },
    });
    expect(tokenHashOf(booted)).toBeUndefined();
    expect(booted?.nextCheckAt).toBeUndefined();
    expect(await t.run((ctx) => fleet.get(ctx, id))).toMatchObject({
      status: "booted",
      bootedAt: nearly(at),
    });
    expect(eventsOf("booted")).toEqual([{ type: "booted", id }]);
    expect(eventsOf("status")).toContainEqual({
      type: "status",
      id,
      status: "booted",
      previous: "created",
    });

    // Single use: the same URL again changes nothing.
    const again = await post(t, tokenOf());
    expect(again.status).toBe(404);
    await advance(30 * MINUTE);
    expect(eventsOf("booted")).toHaveLength(1);
    expect(eventsOf("bootMissed")).toEqual([]);
    expect(await row(id)).toMatchObject({
      status: "booted",
      boot: { bootedAt: nearly(at) },
    });
  });

  test("replay is rejected (same 404 as an unknown token)", async () => {
    const { t, created, row, settle } = setup();
    const id = await created();
    expect((await post(t, tokenOf())).status).toBe(204);
    await settle();

    const replay = await post(t, tokenOf());
    const unknown = await post(t, randomToken());
    const malformed = await post(t, "not-a-token");
    const none = await post(t, undefined);
    const expected = await answer(replay);
    expect(expected).toMatchObject({ status: 404, body: "" });
    expect(await answer(unknown)).toEqual(expected);
    expect(await answer(malformed)).toEqual(expected);
    expect(await answer(none)).toEqual(expected);
    await settle();
    expect(eventsOf("booted")).toHaveLength(1);
    expect(await row(id)).toMatchObject({ status: "booted" });
  });

  test("booted rejects a token in the query string", async () => {
    const { t, created, row, settle } = setup();
    const id = await created();
    const token = tokenOf();
    const refused = await answer(await post(t, randomToken()));
    expect(refused).toMatchObject({ status: 404, body: "" });
    // A good token in the query string: the same 404, so a logged URL
    // can never be replayed.
    expect(await answer(await post(t, token, "query"))).toEqual(refused);
    // Any query string refuses the request, even with the token in the
    // body or the header.
    expect(
      await answer(
        await t.fetch(`${BOOTED_PATH}?t=${token}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token }),
        }),
      ),
    ).toEqual(refused);
    expect(
      await answer(
        await t.fetch(`${BOOTED_PATH}?x=1`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        }),
      ),
    ).toEqual(refused);
    await settle();
    expect(await row(id)).toMatchObject({
      status: "created",
      boot: { tokenHash: expect.any(String) },
    });
    expect(eventsOf("booted")).toEqual([]);
    // The token itself is still good where it belongs.
    expect((await post(t, token)).status).toBe(204);
  });

  test("booted accepts the token in the body", async () => {
    const { t, created, row, settle } = setup();
    const id = await created();
    const token = tokenOf();
    const refused = await answer(await post(t, randomToken()));
    // Not JSON, the wrong field or type, or too large: the same 404.
    for (const body of [
      token,
      JSON.stringify({ t: token }),
      JSON.stringify({ token: [token] }),
      JSON.stringify({ token, pad: "x".repeat(4096) }),
    ]) {
      expect(
        await answer(await t.fetch(BOOTED_PATH, { method: "POST", body })),
      ).toEqual(refused);
    }
    // No JSON content type needed: curl -d sends a form type.
    const first = await t.fetch(BOOTED_PATH, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: JSON.stringify({ token }),
    });
    expect(first.status).toBe(204);
    expect(await first.text()).toBe("");
    await settle();
    expect(await row(id)).toMatchObject({ status: "booted" });
    expect(eventsOf("booted")).toEqual([{ type: "booted", id }]);
    expect((await post(t, token)).status).toBe(404);
  });

  test("booted accepts the token as a Bearer header", async () => {
    const { t, created, row, settle } = setup();
    const id = await created();
    const token = tokenOf();
    const refused = await answer(await post(t, randomToken()));
    for (const authorization of [`Basic ${token}`, "Bearer", token]) {
      expect(
        await answer(
          await t.fetch(BOOTED_PATH, {
            method: "POST",
            headers: { authorization },
          }),
        ),
      ).toEqual(refused);
    }
    expect((await post(t, token, "bearer")).status).toBe(204);
    await settle();
    expect(await row(id)).toMatchObject({ status: "booted" });
    expect(eventsOf("booted")).toEqual([{ type: "booted", id }]);
    expect((await post(t, token, "bearer")).status).toBe(404);
  });

  test("another Authorization scheme (a proxy's Basic auth) falls back to the body", async () => {
    const { t, created, row, settle } = setup();
    const id = await created();
    const token = tokenOf();
    const withAuth = (authorization: string, body: string) =>
      t.fetch(BOOTED_PATH, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body,
      });
    // A Bearer header decides, even beside a good body: a malformed or
    // wrong one is refused.
    for (const bearer of ["Bearer", `Bearer ${randomToken()}`]) {
      expect((await withAuth(bearer, JSON.stringify({ token }))).status).toBe(
        404,
      );
    }
    // Another scheme with no token in the body: refused.
    expect((await withAuth("Basic dXNlcjpwYXNz", "")).status).toBe(404);
    const first = await withAuth(
      "Basic dXNlcjpwYXNz",
      JSON.stringify({ token }),
    );
    expect(first.status).toBe(204);
    await settle();
    expect(await row(id)).toMatchObject({ status: "booted" });
    expect(eventsOf("booted")).toEqual([{ type: "booted", id }]);
  });

  test("expired token is rejected", async () => {
    const { t, created, row, until, fleet, settle, inComponent } = setup({
      options: { bootDeadline: "2m" },
    });
    const id = await created();
    const deadline = deadlineOf(await row(id)) as number;
    expect(deadline).toBe(((await row(id))?.madeAt as number) + 2 * MINUTE);

    // Past the deadline with its check not run: refused by the deadline itself.
    expect(await cancelDeadlineChecks(inComponent)).toBe(1);
    await until(deadline);
    const late = await post(t, tokenOf());
    expect(late.status).toBe(404);
    expect(await late.text()).toBe("");
    expect(await row(id)).toMatchObject({
      status: "created",
      boot: { tokenHash: expect.any(String) },
    });

    // The check runs (here by tick): the hash is dropped, and the URL stays refused.
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    expect(eventsOf("bootMissed")).toEqual([{ type: "bootMissed", id }]);
    expect(tokenHashOf(await row(id))).toBeUndefined();
    expect((await post(t, tokenOf())).status).toBe(404);
    expect(eventsOf("booted")).toEqual([]);
  });

  test("bootMissed fires once at the deadline", async () => {
    const { t, created, row, until, advance, fleet, settle } = setup();
    const id = await created();
    const deadline = deadlineOf(await row(id)) as number;
    expect(deadline).toBe(((await row(id))?.madeAt as number) + 15 * MINUTE);
    expect((await row(id))?.nextCheckAt).toBe(deadline);

    await until(deadline - MINUTE);
    expect(eventsOf("bootMissed")).toEqual([]);
    await until(deadline);
    expect(eventsOf("bootMissed")).toEqual([{ type: "bootMissed", id }]);
    const missed = await row(id);
    expect(missed).toMatchObject({
      status: "created",
      boot: { deadline, missedAt: deadline },
    });
    expect(missed?.nextCheckAt).toBeUndefined();

    // Later ticks and the passing of time raise nothing more.
    for (let i = 0; i < 3; i++) {
      await t.run((ctx) => fleet.tick(ctx));
      await advance(5 * MINUTE);
    }
    await settle();
    expect(eventsOf("bootMissed")).toHaveLength(1);
  });

  test("a tick raises bootMissed once when the scheduled check is gone", async () => {
    const { t, created, row, until, fleet, settle, inComponent } = setup();
    const id = await created();
    const deadline = deadlineOf(await row(id)) as number;
    // As after a data import, which carries no scheduled functions.
    const canceled = await cancelDeadlineChecks(inComponent);
    expect(canceled).toBe(1);

    await until(deadline + MINUTE);
    expect(eventsOf("bootMissed")).toEqual([]);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    expect(eventsOf("bootMissed")).toEqual([{ type: "bootMissed", id }]);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    expect(eventsOf("bootMissed")).toHaveLength(1);
  });

  test("script over the provider limit throws before calling", async () => {
    const { created, row, fake } = setup();
    // The fake takes 32 768 bytes, as Hetzner does.
    script.render = () => `#!/bin/sh\n# ${"x".repeat(40_000)}\n`;
    const id = await created();
    const failed = await row(id);
    expect(failed).toMatchObject({ status: "failed" });
    expect(failed?.failure).toMatch(
      /^BOOT_SCRIPT_TOO_LARGE: the boot script is 40013 bytes; this provider takes at most 32768$/,
    );
    expect(callsOf(fake, "servers.create")).toEqual([]);
    expect(fake.resources("server")).toEqual([]);
  });

  test("booted from a row still unknown is accepted", async () => {
    const { t, fake, created, row, settle, advance } = setup();
    fake.loseResponse("servers.create");
    const id = await created();
    expect(await row(id)).toMatchObject({ status: "unknown" });
    expect(callsOf(fake, "servers.findByToken")).toEqual([]);

    const at = Date.now();
    expect((await post(t, tokenOf())).status).toBe(204);
    const booted = await row(id);
    expect(booted).toMatchObject({
      status: "booted",
      boot: { bootedAt: nearly(at) },
    });
    expect(booted?.providerId).toBeUndefined();

    // The booted call queued the lookup; no tick was needed.
    await settle();
    const server = fake.resources("server")[0];
    expect(callsOf(fake, "servers.findByToken")).toHaveLength(1);
    const found = await row(id);
    expect(found).toMatchObject({
      status: "booted",
      providerId: server?.providerId,
      ip: server?.ipv4,
      observed: { state: "running" },
      boot: { bootedAt: nearly(at) },
    });
    expect(found?.failure).toBeUndefined();
    expect(deadlineOf(found)).toBeUndefined();
    expect(
      eventsOf("status").map((e) => (e as { status: string }).status),
    ).toEqual(["creating", "unknown", "booted"]);
    expect(eventsOf("booted")).toEqual([{ type: "booted", id }]);

    await advance(30 * MINUTE);
    expect(eventsOf("bootMissed")).toEqual([]);
    expect(callsOf(fake, "servers.create")).toHaveLength(1);
  });

  test("a fast boot while the row is still creating is accepted", async () => {
    const { t, fake, create, row, settle, advance } = setup();
    let reached = false;
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    fake.onCall = async (call) => {
      if (call.method !== "servers.create") return;
      reached = true;
      await gate;
    };
    const id = await create();
    try {
      for (let i = 0; i < 40 && !reached; i++) {
        await vi.advanceTimersByTimeAsync(500);
      }
      expect(reached).toBe(true);
      expect(await row(id)).toMatchObject({ status: "creating" });
      expect((await post(t, tokenOf())).status).toBe(204);
      const booted = await row(id);
      expect(booted).toMatchObject({ status: "booted" });
      expect(booted?.providerId).toBeUndefined();
    } finally {
      open();
    }
    await settle();
    const server = fake.resources("server")[0];
    const done = await row(id);
    expect(done).toMatchObject({
      status: "booted",
      providerId: server?.providerId,
    });
    expect(deadlineOf(done)).toBeUndefined();
    expect(
      eventsOf("status").map((e) => (e as { status: string }).status),
    ).toEqual(["creating", "booted"]);
    await advance(30 * MINUTE);
    expect(eventsOf("bootMissed")).toEqual([]);
  });

  test("a delete asked for before a booted row's create is known runs once it is", async () => {
    const { t, fake, fleet, created, row, settle } = setup();
    fake.loseResponse("servers.create");
    const id = await created();
    expect((await post(t, tokenOf())).status).toBe(204);
    // Its provider id isn't known yet: the delete waits for it.
    await t.run((ctx) => fleet.delete(ctx, id));
    expect(await row(id)).toMatchObject({
      status: "booted",
      desired: { present: false },
    });
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(callsOf(fake, "servers.delete")).toHaveLength(1);
    expect(fake.resources("server")).toEqual([]);
  });

  test("a failed attempt's token is rejected", async () => {
    const { t, fake, created, row } = setup();
    fake.fail("servers.create", 1, FAKE_ERRORS.invalid);
    const id = await created();
    expect(await row(id)).toMatchObject({ status: "failed" });
    // The script was rendered (and its URL made) before the refused call.
    expect(script.bootCalls).toHaveLength(1);
    expect((await post(t, tokenOf())).status).toBe(404);
    expect(eventsOf("booted")).toEqual([]);
  });

  test("the booted URL and token reach the bootScript handle, and no token or script is stored", async () => {
    const { t, created, row, rows, scheduled, until, settle } = setup();
    const id = await created({ bootParams: { role: "web" } });
    const other = await created({ name: "web-2" });
    expect(script.bootCalls).toHaveLength(2);
    const calls = script.bootCalls as BootCall[];
    expect(calls[0]).toMatchObject({ id, params: { role: "web" } });
    expect(calls[1]).toMatchObject({ id: other, params: {} });
    const tokens = calls.map((c) => {
      // The URL carries no token: it goes in the request's body or header.
      expect(c.bootedUrl).toBe(BOOT_URL_BASE);
      expect(c.bootToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      return c.bootToken;
    });
    expect(tokens[0]).not.toBe(tokens[1]);
    const rendered = calls.map((c) => script.render(c) as string);

    // One boots; the other misses its deadline.
    expect((await post(t, tokenOf(0))).status).toBe(204);
    await until(deadlineOf(await row(other)) as number);
    await settle();
    expect(await row(id)).toMatchObject({ status: "booted" });
    expect(eventsOf("bootMissed")).toEqual([{ type: "bootMissed", id: other }]);

    const dump: unknown[] = [
      await t.run((ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      ),
      script.events,
    ];
    for (const table of Object.keys(schema.tables)) {
      dump.push(await rows(table));
    }
    for (const pool of POOLS) {
      for (const table of WORKPOOL_TABLES) {
        dump.push(await rows(table, `fleet/${pool}`));
      }
      for (const table of BATCH_WORKER_TABLES) {
        dump.push(await rows(table, `fleet/${pool}/batchWorker`));
      }
    }
    for (const path of COMPONENT_PATHS) dump.push(await scheduled(path));
    const all = JSON.stringify(dump, (_k, x) =>
      typeof x === "bigint" ? x.toString() : x,
    );
    // The scan read the create jobs and the deadline checks.
    expect(all).toContain("calls:createServer");
    expect(all).toContain("boot:deadline");
    for (const secret of [
      SCRIPT_MARKER,
      ...rendered,
      ...rendered.map((r) => btoa(r)),
      ...tokens,
      TEST_TOKEN,
    ]) {
      expect(all).not.toContain(secret);
    }
  });

  test("deadline starts at created", async () => {
    const { t, fake, created, row, until, advance, fleet, settle } = setup();
    fake.loseResponse("servers.create");
    const id = await created();
    expect(await row(id)).toMatchObject({ status: "unknown" });
    expect(deadlineOf(await row(id))).toBeUndefined();

    // Twenty minutes pass before reconciliation finds it.
    await advance(20 * MINUTE);
    expect(eventsOf("bootMissed")).toEqual([]);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    const found = await row(id);
    expect(found).toMatchObject({ status: "created" });
    const createdAt = found?.madeAt as number;
    expect(createdAt).toBeGreaterThanOrEqual(NOW + 20 * MINUTE);
    expect(deadlineOf(found)).toBe(createdAt + 15 * MINUTE);

    // 34 minutes after the call, inside the deadline: accepted.
    await until(createdAt + 14 * MINUTE);
    expect(eventsOf("bootMissed")).toEqual([]);
    expect((await post(t, tokenOf())).status).toBe(204);
    await advance(10 * MINUTE + 5 * SECOND);
    expect(eventsOf("bootMissed")).toEqual([]);
    expect(await row(id)).toMatchObject({ status: "booted" });
  });

  test("the booted event reaches the current config's onEvent", async () => {
    const { t, created, row, settle, rows } = setup();
    const id = await created();
    // The deployment's config changes its onEvent before the server calls.
    mounted.options = {
      ...MOUNTED_OPTIONS,
      onEvent: makeFunctionReference<"mutation">("hooks:onEventOther") as never,
    };
    expect((await post(t, tokenOf())).status).toBe(204);
    await settle();
    expect(await row(id)).toMatchObject({ status: "booted" });
    expect(script.otherEvents).toEqual([
      { type: "status", id, status: "booted", previous: "created" },
      { type: "booted", id },
    ]);
    expect(eventsOf("booted")).toEqual([]);
    // The handler's config was recorded, as every client call's is.
    expect(await rows("config")).toHaveLength(2);
  });

  test("a tick raises no bootMissed for another fleet's row", async () => {
    const { t, created, row, until, fleet, settle, inComponent, makeFleet } =
      setup();
    // Imported from prod: prod's row, and no scheduled functions.
    const prod = makeFleet({ fleetId: "prod" });
    const id = await created({}, prod);
    const deadline = deadlineOf(await row(id)) as number;
    expect(await cancelDeadlineChecks(inComponent)).toBe(1);
    await until(deadline + MINUTE);
    await t.run((ctx) => fleet.tick(ctx));
    await settle();
    expect(eventsOf("bootMissed")).toEqual([]);
    expect(await row(id)).toMatchObject({ status: "created" });
    expect((await row(id))?.nextCheckAt).toBeUndefined();
  });

  test("the deadline follows the boot script of the config the row was created under", async () => {
    const { t, fake, created, row, until, settle, makeFleet } = setup();
    fake.loseResponse("servers.create");
    const id = await created();
    expect(await row(id)).toMatchObject({ status: "unknown" });
    // The app drops its boot script; the server was given one all the same.
    const now = makeFleet({ bootScript: undefined });
    await until((await row(id))?.nextCheckAt as number);
    await t.run((ctx) => now.tick(ctx));
    await settle();
    const found = await row(id);
    expect(found).toMatchObject({ status: "created" });
    expect(deadlineOf(found)).toBe((found?.madeAt as number) + 15 * MINUTE);
  });

  test("a booted server its token lookup keeps missing stays booted and isn't swept", async () => {
    const { t, fake, fleet, created, row, settle, advance } = setup();
    fake.loseResponse("servers.create");
    const id = await created();
    // The provider lists it, but the token lookup never finds it (an
    // unproven filter form, say).
    const lookup = vi
      .spyOn(fake.servers as NonNullable<typeof fake.servers>, "findByToken")
      .mockResolvedValue(null);
    expect((await post(t, tokenOf())).status).toBe(204);
    await settle();

    // Well past the grace (one hour), ticking as the app's cron does.
    for (let i = 0; i < 18; i++) {
      await advance(10 * MINUTE);
      await t.run((ctx) => fleet.tick(ctx));
      await settle();
    }
    const kept = await row(id);
    expect(kept).toMatchObject({ status: "booted" });
    expect(kept?.providerId).toBeUndefined();
    expect(kept?.failure).toMatch(
      /^not found at the provider by its token yet/,
    );
    // Still looked up, backing off: every 15 minutes once two hours old.
    expect((kept?.nextCheckAt as number) - Date.now()).toBeGreaterThan(
      10 * MINUTE,
    );
    const lookups = lookup.mock.calls.length;
    expect(lookups).toBeGreaterThan(5);
    expect(lookups).toBeLessThan(18);
    expect(
      eventsOf("status").map((e) => (e as { status: string }).status),
    ).toEqual(["creating", "unknown", "booted"]);

    // The sweep finds it by its token and records it; nothing is deleted.
    await t.run((ctx) => fleet.sweep(ctx));
    await settle();
    expect(fake.resources("server")).toHaveLength(1);
    expect(callsOf(fake, "servers.delete")).toEqual([]);
    expect(script.events.filter((e) => e.type === "sweepDeleted")).toEqual([]);
    const swept = await row(id);
    expect(swept).toMatchObject({
      status: "booted",
      providerId: fake.resources("server")[0]?.providerId,
    });
  }, 60_000);
});

describe("a fleet without bootUrlBase", () => {
  /** A well-formed boot token no create was given. */
  const ANY_TOKEN = "A".repeat(43);

  test("its servers get a boot script with no URL or token, no hash and no deadline, and stay created", async () => {
    const { t, fleet, fake, created, row, settle, advance } = setup({
      options: { bootUrlBase: undefined },
    });
    const id = await created({ bootParams: { role: "web" } });
    expect(script.bootCalls).toEqual([
      {
        id,
        tenant: null,
        bootedUrl: null,
        bootToken: null,
        params: { role: "web" },
      },
    ]);
    // The script still reaches the provider.
    expect(callsOf(fake, "servers.create")).toHaveLength(1);
    const made = await row(id);
    expect(made).toMatchObject({ status: "created" });
    expect(tokenHashOf(made)).toBeUndefined();
    expect(deadlineOf(made)).toBeUndefined();
    expect(made?.nextCheckAt).toBeUndefined();
    for (let i = 0; i < 6; i++) {
      await advance(10 * MINUTE);
      await t.run((ctx) => fleet.tick(ctx));
      await settle();
    }
    expect(eventsOf("bootMissed")).toEqual([]);
    expect(await row(id)).toMatchObject({ status: "created" });
  });

  test("a rate-limited create's retry stores no hash either", async () => {
    const { fake, created, row } = setup({
      options: { bootUrlBase: undefined },
    });
    fake.fail("servers.create", 1, FAKE_ERRORS.rateLimited);
    const id = await created();
    expect(callsOf(fake, "servers.create")).toHaveLength(2);
    const made = await row(id);
    expect(made).toMatchObject({ status: "created" });
    expect(tokenHashOf(made)).toBeUndefined();
    expect(script.bootCalls.map((c) => c.bootToken)).toEqual([null, null]);
  });

  test("the booted route answers 404 for any well-formed token", async () => {
    const { t, created, row, settle } = setup({
      options: { bootUrlBase: undefined },
    });
    mounted.options = { ...MOUNTED_OPTIONS, bootUrlBase: undefined };
    const id = await created();
    expect((await post(t, ANY_TOKEN)).status).toBe(404);
    expect((await post(t, ANY_TOKEN, "bearer")).status).toBe(404);
    await settle();
    expect(await row(id)).toMatchObject({ status: "created" });
    expect(eventsOf("booted")).toEqual([]);
  });

  test("servers made while it had one keep their deadline and can still boot once it is dropped", async () => {
    const { t, fake, created, row, until, settle, makeFleet } = setup();
    fake.loseResponse("servers.create");
    const booting = await created();
    const silent = await created({ name: "web-2" });
    expect(await row(booting)).toMatchObject({ status: "unknown" });
    // The app drops the base; its booted route stays mounted.
    const now = makeFleet({ bootUrlBase: undefined });
    mounted.options = { ...MOUNTED_OPTIONS, bootUrlBase: undefined };
    await until((await row(booting))?.nextCheckAt as number);
    await t.run((ctx) => now.tick(ctx));
    await settle();
    const found = await row(booting);
    expect(found).toMatchObject({ status: "created" });
    expect(deadlineOf(found)).toBe((found?.madeAt as number) + 15 * MINUTE);
    expect((await post(t, tokenOf(0))).status).toBe(204);
    await settle();
    expect(await row(booting)).toMatchObject({ status: "booted" });
    // The other never calls: its deadline still raises bootMissed, once.
    await until(deadlineOf(await row(silent)) as number);
    await t.run((ctx) => now.tick(ctx));
    await settle();
    expect(eventsOf("bootMissed")).toEqual([
      { type: "bootMissed", id: silent },
    ]);
  });
});

describe("boot events from a failover chain", () => {
  /** A region `eu` over `loc-a` then `loc-b`; `loc-a` refuses on capacity. */
  async function failedOver() {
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
        image: "base-debian",
        name: "web-1",
      }),
    );
    await s.settle();
    const servers = (await s.rows("resources")).filter(
      (r) => r.kind === "server",
    );
    const later = servers.find((r) => r.attemptOf === id) as Row;
    expect(later).toMatchObject({ status: "created" });
    return { ...s, id, laterId: later._id };
  }

  test("booted from a later attempt carries attemptOf", async () => {
    const { t, id, laterId, settle } = await failedOver();
    const call = script.bootCalls.find((c) => c.id === laterId) as BootCall;
    expect((await post(t, call.bootToken ?? "")).status).toBe(204);
    await settle();
    // The event's id stays the row it is about.
    expect(eventsOf("booted")).toEqual([
      { type: "booted", id: laterId, attemptOf: id },
    ]);
    expect(eventsOf("status")).toContainEqual({
      type: "status",
      id: laterId,
      status: "booted",
      previous: "created",
      attemptOf: id,
    });
  });

  test("bootMissed from a later attempt carries attemptOf", async () => {
    const { id, laterId, row, until } = await failedOver();
    await until(deadlineOf(await row(laterId)) as number);
    expect(eventsOf("bootMissed")).toEqual([
      { type: "bootMissed", id: laterId, attemptOf: id },
    ]);
  });
});

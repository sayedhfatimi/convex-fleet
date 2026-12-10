/**
 * Every adapter that builds a request path from an id or a location
 * refuses one that would move the request to another path on the same
 * authenticated host (`.`, `..`, `/`, `?`, `#`, `%`, empty), and a
 * non-number where the API takes numbers, with `VALIDATION` before any
 * request. AWS builds no path from either (ids are form fields, the path
 * is always `/`, and the region is checked by its own tests).
 */
import { describe, expect, test } from "vitest";
import { asRequest } from "../../test/requests.js";
import { FleetError } from "../shared/types.js";
import { awsAdapter } from "./aws/index.js";
import { digitaloceanAdapter } from "./digitalocean/index.js";
import { hetznerAdapter } from "./hetzner/index.js";
import { linodeAdapter } from "./linode/index.js";
import type { AdapterContext, FleetAdapter } from "./types.js";
import { vultrAdapter } from "./vultr/index.js";

/** A context whose fetch records every URL and answers 404. */
function recording(): { ctx: AdapterContext; urls: string[] } {
  const urls: string[] = [];
  const ctx: AdapterContext = {
    credentials: { token: "path-test-token" },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      urls.push(req.url);
      return new Response('{"error":"not found"}', {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
    now: Date.UTC(2026, 11, 10),
    warn: () => {},
  };
  return { ctx, urls };
}

async function codeOf(call: () => Promise<unknown> | undefined) {
  try {
    await call();
  } catch (e) {
    if (e instanceof FleetError) return e.data.code;
    return `not a FleetError: ${e instanceof Error ? e.message : String(e)}`;
  }
  return "resolved";
}

const OK_ID = "123";
const FLEET = { fleetId: "dev", token: "abcdefgh234567qz" };

/** Every call of `a` that puts an id (or a server id) in a path. */
function idCalls(
  a: FleetAdapter,
  ctx: AdapterContext,
  bad: string,
): [string, () => Promise<unknown> | undefined][] {
  const s = a.servers;
  const ip = a.reservedIps;
  const fw = a.firewalls;
  const key = a.sshKeys;
  const img = a.images;
  const rules = { inbound: [] };
  const calls: [string, () => Promise<unknown> | undefined][] = [
    ["servers.get", () => s.get(ctx, bad, "loc")],
    ["servers.delete", () => s.delete(ctx, bad, "loc")],
  ];
  if (s.power) {
    const power = s.power;
    calls.push(["servers.power", () => power(ctx, bad, "reboot", "loc")]);
  }
  if (s.setCarrier) {
    const set = s.setCarrier;
    calls.push([
      "servers.setCarrier",
      () => set(ctx, bad, FLEET.fleetId, FLEET.token, "loc"),
    ]);
  }
  if (ip) {
    calls.push(
      ["reservedIps.get", () => ip.get(ctx, bad, "loc")],
      ["reservedIps.delete", () => ip.delete(ctx, bad, "loc")],
    );
    if (ip.attach) {
      const attach = ip.attach;
      calls.push(
        ["reservedIps.attach (id)", () => attach(ctx, bad, OK_ID, "loc")],
        ["reservedIps.attach (server)", () => attach(ctx, OK_ID, bad, "loc")],
      );
    }
    if (ip.detach) {
      const detach = ip.detach;
      calls.push(["reservedIps.detach", () => detach(ctx, bad, "loc")]);
    }
  }
  if (fw) {
    calls.push(
      ["firewalls.get", () => fw.get(ctx, bad, "loc")],
      ["firewalls.delete", () => fw.delete(ctx, bad, "loc")],
      ["firewalls.update", () => fw.update(ctx, bad, rules, "loc")],
      ["firewalls.attach (id)", () => fw.attach(ctx, bad, OK_ID, "loc")],
      ["firewalls.attach (server)", () => fw.attach(ctx, OK_ID, bad, "loc")],
      ["firewalls.detach (id)", () => fw.detach(ctx, bad, OK_ID, "loc")],
      ["firewalls.detach (server)", () => fw.detach(ctx, OK_ID, bad, "loc")],
    );
  }
  if (key) {
    calls.push(
      ["sshKeys.get", () => key.get(ctx, bad, "loc")],
      ["sshKeys.delete", () => key.delete(ctx, bad, "loc")],
    );
  }
  if (img) {
    calls.push(
      ["images.get", () => img.get(ctx, bad, "loc")],
      ["images.delete", () => img.delete(ctx, bad, "loc")],
    );
  }
  return calls;
}

/** Ids that would bend a path, on every adapter. */
const BENDS = ["..", ".", "a/b", "../x", "1?x=1", "1#x", "%2e%2e", "1%2F2", ""];

const ADAPTERS: [string, FleetAdapter][] = [
  ["hetzner", hetznerAdapter],
  ["vultr", vultrAdapter],
  ["linode", linodeAdapter],
  ["digitalocean", digitaloceanAdapter],
];

describe.each(ADAPTERS)("%s", (name, adapter) => {
  test.each(BENDS)(
    "an id that would bend the path (%j) is VALIDATION before any request",
    async (bad) => {
      const { ctx, urls } = recording();
      const got: Record<string, string> = {};
      for (const [name, call] of idCalls(adapter, ctx, bad)) {
        got[name] = await codeOf(call);
      }
      // A Linode image id is one or two segments (`private/15`), so `a/b`
      // is a well-formed one there, read and refused by the API itself.
      if (name === "linode" && bad === "a/b") {
        delete got["images.get"];
        delete got["images.delete"];
      }
      const expected = Object.fromEntries(
        Object.keys(got).map((k) => [k, "VALIDATION"]),
      );
      expect(got).toEqual(expected);
      expect(urls.filter((u) => !u.endsWith("/v4/images/a/b"))).toEqual([]);
    },
  );
});

describe("vultr", () => {
  test.each(BENDS)(
    "a catalog location that would bend the path (%j) is VALIDATION before its availability request",
    async (bad) => {
      const { ctx, urls } = recording();
      // The listing calls (plans, regions) may go out; the location's own
      // path never does.
      await codeOf(() => vultrAdapter.catalog.types(ctx, { locations: [bad] }));
      expect(urls.filter((u) => u.includes("/availability"))).toEqual([]);
    },
  );
});

describe("numeric ids where the API takes numbers", () => {
  const NOT_NUMBERS = ["12a", "-1", "1.5", "abc"];
  test.each(NOT_NUMBERS)(
    "digitalocean droplet and image ids (%j)",
    async (bad) => {
      const { ctx, urls } = recording();
      const a = digitaloceanAdapter;
      const img = a.images as NonNullable<FleetAdapter["images"]>;
      for (const call of [
        () => a.servers.get(ctx, bad),
        () => a.servers.delete(ctx, bad),
        () => img.get(ctx, bad, "nyc3"),
        () => img.delete(ctx, bad),
      ]) {
        expect(await codeOf(call)).toBe("VALIDATION");
      }
      expect(urls).toEqual([]);
    },
  );

  test.each(NOT_NUMBERS)("hetzner ids (%j)", async (bad) => {
    const { ctx, urls } = recording();
    const a = hetznerAdapter;
    for (const [, call] of idCalls(a, ctx, bad)) {
      expect(await codeOf(call)).toBe("VALIDATION");
    }
    expect(urls).toEqual([]);
  });

  test.each(NOT_NUMBERS)("linode server and firewall ids (%j)", async (bad) => {
    const { ctx, urls } = recording();
    const a = linodeAdapter;
    const fw = a.firewalls as NonNullable<FleetAdapter["firewalls"]>;
    for (const call of [
      () => a.servers.get(ctx, bad),
      () => a.servers.delete(ctx, bad),
      () => fw.get(ctx, bad),
      () => fw.delete(ctx, bad),
    ]) {
      expect(await codeOf(call)).toBe("VALIDATION");
    }
    expect(urls).toEqual([]);
  });
});

describe("aws", () => {
  test("ids never reach the path: every request goes to / with the id as a form field", async () => {
    const urls: string[] = [];
    const bodies: string[] = [];
    const ctx: AdapterContext = {
      credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = asRequest(input, init);
        urls.push(req.url);
        bodies.push(await req.text());
        return new Response("<x/>", { status: 500 });
      }) as typeof fetch,
      now: Date.UTC(2026, 11, 10),
      warn: () => {},
    };
    await codeOf(() => awsAdapter.servers.get(ctx, "../x?y#z", "eu-west-1"));
    expect(urls).toEqual(["https://ec2.eu-west-1.amazonaws.com/"]);
    expect(new URLSearchParams(bodies[0]).get("InstanceId.1")).toBe("../x?y#z");
  });
});

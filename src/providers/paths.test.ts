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
import { gcpAdapter } from "./gcp/index.js";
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
  ok: { id: string; server: string; loc: string } = {
    id: OK_ID,
    server: OK_ID,
    loc: "loc",
  },
): [string, () => Promise<unknown> | undefined][] {
  const s = a.servers;
  const ip = a.reservedIps;
  const fw = a.firewalls;
  const key = a.sshKeys;
  const img = a.images;
  const rules = { inbound: [] };
  const calls: [string, () => Promise<unknown> | undefined][] = [
    ["servers.get", () => s.get(ctx, bad, ok.loc)],
    ["servers.delete", () => s.delete(ctx, bad, ok.loc)],
  ];
  if (s.power) {
    const power = s.power;
    calls.push(["servers.power", () => power(ctx, bad, "reboot", ok.loc)]);
  }
  if (s.setCarrier) {
    const set = s.setCarrier;
    calls.push([
      "servers.setCarrier",
      () => set(ctx, bad, FLEET.fleetId, FLEET.token, ok.loc),
    ]);
  }
  if (ip) {
    calls.push(
      ["reservedIps.get", () => ip.get(ctx, bad, ok.loc)],
      ["reservedIps.delete", () => ip.delete(ctx, bad, ok.loc)],
    );
    if (ip.attach) {
      const attach = ip.attach;
      calls.push(
        ["reservedIps.attach (id)", () => attach(ctx, bad, ok.server, ok.loc)],
        ["reservedIps.attach (server)", () => attach(ctx, ok.id, bad, ok.loc)],
      );
    }
    if (ip.detach) {
      const detach = ip.detach;
      calls.push(["reservedIps.detach", () => detach(ctx, bad, ok.loc)]);
    }
  }
  if (fw) {
    calls.push(
      ["firewalls.get", () => fw.get(ctx, bad, ok.loc)],
      ["firewalls.delete", () => fw.delete(ctx, bad, ok.loc)],
      ["firewalls.update", () => fw.update(ctx, bad, rules, ok.loc)],
      ["firewalls.attach (id)", () => fw.attach(ctx, bad, ok.server, ok.loc)],
      ["firewalls.attach (server)", () => fw.attach(ctx, ok.id, bad, ok.loc)],
      ["firewalls.detach (id)", () => fw.detach(ctx, bad, ok.server, ok.loc)],
      ["firewalls.detach (server)", () => fw.detach(ctx, ok.id, bad, ok.loc)],
    );
  }
  if (key) {
    calls.push(
      ["sshKeys.get", () => key.get(ctx, bad, ok.loc)],
      ["sshKeys.delete", () => key.delete(ctx, bad, ok.loc)],
    );
  }
  if (img) {
    calls.push(
      ["images.get", () => img.get(ctx, bad, ok.loc)],
      ["images.delete", () => img.delete(ctx, bad, ok.loc)],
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

// GCP: an access token (a token credential is refused as CREDENTIALS
// before any id is read) and well-formed ids and a zone beside the bad one,
// so only the bad id can be refused.
describe("gcp", () => {
  const ok = {
    id: "convex-fleet-fw-abcdefgh234567qz",
    server: "us-central1-a/web-1",
    loc: "us-central1-a",
  };
  test.each(BENDS)(
    "an id that would bend the path (%j) is VALIDATION before any request",
    async (bad) => {
      const { ctx, urls } = recording();
      ctx.credentials = { accessToken: "path-test-token", projectId: "p-1" };
      const got: Record<string, string> = {};
      for (const [name, call] of idCalls(gcpAdapter, ctx, bad, ok)) {
        got[name] = await codeOf(call);
      }
      // `firewalls.delete` refuses every id that isn't a group selector,
      // path-bending or not, as FOREIGN (a lone rule is never deleted),
      // still before any request.
      expect(got).toEqual(
        Object.fromEntries(
          Object.keys(got).map((k) => [
            k,
            k === "firewalls.delete" ? "FOREIGN" : "VALIDATION",
          ]),
        ),
      );
      expect(urls).toEqual([]);
    },
  );

  test.each(["..", ".", "a?b", "a#b", "%2e", "", "A"])(
    "a bad name after a good zone (%j) is VALIDATION before any request",
    async (name) => {
      const { ctx, urls } = recording();
      ctx.credentials = { accessToken: "path-test-token", projectId: "p-1" };
      const img = gcpAdapter.images as NonNullable<FleetAdapter["images"]>;
      const ip = gcpAdapter.reservedIps as NonNullable<
        FleetAdapter["reservedIps"]
      >;
      for (const call of [
        () => gcpAdapter.servers.get(ctx, `us-central1-a/${name}`),
        () => gcpAdapter.servers.delete(ctx, `us-central1-a/${name}`),
        () => ip.get(ctx, `us-central1/${name}`),
        () => img.get(ctx, name),
      ]) {
        expect(await codeOf(call)).toBe("VALIDATION");
      }
      expect(urls).toEqual([]);
    },
  );

  test("a well-formed id does reach the API (the refusals above are the id's)", async () => {
    const { ctx, urls } = recording();
    ctx.credentials = { accessToken: "path-test-token", projectId: "p-1" };
    await codeOf(() => gcpAdapter.servers.get(ctx, ok.server, ok.loc));
    expect(urls).toEqual([
      "https://compute.googleapis.com/compute/v1/projects/p-1/zones/us-central1-a/instances/web-1",
    ]);
  });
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

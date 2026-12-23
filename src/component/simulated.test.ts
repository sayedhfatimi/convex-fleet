/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script, TEST_TOKEN } from "../../test/app/script.js";
import { NOW, setup } from "../../test/harness.js";
import type { FakeAdapter } from "../providers/fake.js";
import { FAKE_ERRORS } from "../providers/fake.js";
import { registerAdapter, resetAdapters } from "../providers/registry.js";
import type { AdapterContext, FleetAdapter } from "../providers/types.js";
import { ProviderCallError } from "../shared/classify.js";
import type {
  AccountDecl,
  FirewallDecl,
  ProviderName,
} from "../shared/types.js";

// Each test drives a whole pool through fake time.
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

/** What one adapter call was given: its method, credentials and endpoint. */
type Seen = Pick<AdapterContext, "credentials" | "endpoint" | "account"> & {
  method: string;
};

/**
 * Registers `fake` again, wrapped so every adapter method records the
 * context it was given (the fake itself records only the arguments).
 */
function recordContexts(provider: ProviderName, fake: FakeAdapter): Seen[] {
  const seen: Seen[] = [];
  const wrapped: Record<string, unknown> = { ...fake };
  for (const [group, methods] of Object.entries(fake)) {
    if (group === "capabilities") continue;
    if (typeof methods !== "object" || methods === null) continue;
    if (Array.isArray(methods)) continue;
    wrapped[group] = Object.fromEntries(
      Object.entries(methods).map(([name, fn]) => [
        name,
        typeof fn === "function"
          ? (ctx: AdapterContext, ...rest: unknown[]) => {
              seen.push({
                method: `${group}.${name}`,
                credentials: ctx.credentials,
                endpoint: ctx.endpoint,
                account: ctx.account,
              });
              return fn.call(methods, ctx, ...rest);
            }
          : fn,
      ]),
    );
  }
  registerAdapter(provider, wrapped as unknown as FleetAdapter);
  return seen;
}

const SIM_ENDPOINT = "https://sim.example.com/v1";

const simulated = (provider: ProviderName): AccountDecl => ({
  id: "main",
  provider,
  simulated: true,
  endpoint: SIM_ENDPOINT,
});

const WEB: FirewallDecl = {
  name: "web",
  inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
};

describe("simulated accounts", () => {
  test("simulated account never calls the credentials handle", async () => {
    const s = setup({
      options: { accounts: [simulated("hetzner")], firewalls: [WEB] },
    });
    const seen = recordContexts("hetzner", s.fake);

    // A reserved IP (create), a server holding it behind a declared
    // firewall (materialise, create, attach after ready), power, a lost
    // create reconciled by token (read), and deletes.
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    const id = await s.created({ reservedIp: ipId, firewalls: ["web"] });
    expect(await s.row(id)).toMatchObject({ status: "created" });
    await s.t.run((ctx) => s.fleet.power(ctx, id, "off"));
    await s.settle();

    s.fake.loseResponse("servers.create");
    const lostId = await s.created({ name: "web-2" });
    const lost = await s.row(lostId);
    expect(lost).toMatchObject({ status: "unknown" });
    await s.until(lost?.nextCheckAt as number);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect(await s.row(lostId)).toMatchObject({ status: "created" });

    await s.t.run((ctx) => s.fleet.delete(ctx, id));
    await s.t.run((ctx) => s.fleet.delete(ctx, lostId));
    await s.settle();
    expect(await s.row(id)).toMatchObject({ status: "deleted" });
    expect(await s.row(lostId)).toMatchObject({ status: "deleted" });

    const methods = new Set(seen.map((c) => c.method));
    for (const method of [
      "reservedIps.create",
      "firewalls.create",
      "servers.create",
      "reservedIps.attach",
      "servers.power",
      "servers.findByToken",
      "servers.delete",
    ]) {
      expect(methods, method).toContain(method);
    }
    // The app's handle was never asked, on any path.
    expect(script.calls).toEqual([]);
    // Every call got the placeholder and the simulated endpoint.
    for (const call of seen) {
      expect(call, call.method).toEqual({
        method: call.method,
        credentials: { token: "simulated" },
        endpoint: SIM_ENDPOINT,
        account: simulated("hetzner"),
      });
    }
  });

  test("a simulated account on a provider taking AWS-style keys gets dummy keys", async () => {
    const s = setup({
      provider: "aws",
      options: { accounts: [simulated("aws")] },
    });
    const seen = recordContexts("aws", s.fake);
    const id = await s.created();
    expect(await s.row(id)).toMatchObject({ status: "created" });
    expect(script.calls).toEqual([]);
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) {
      expect(call.credentials).toEqual({
        accessKeyId: "SIMULATED",
        secretAccessKey: "simulated",
      });
    }
  });

  test("a simulated GCP account gets a placeholder access token, never a key", async () => {
    const s = setup({
      provider: "gcp",
      options: { accounts: [simulated("gcp")] },
    });
    const seen = recordContexts("gcp", s.fake);
    const id = await s.created();
    expect(await s.row(id)).toMatchObject({ status: "created" });
    expect(script.calls).toEqual([]);
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) {
      expect(call.credentials).toEqual({
        accessToken: "simulated",
        projectId: "simulated",
      });
    }
  });

  test("endpoint reaches the adapter context", async () => {
    // A simulated account's endpoint, with the placeholder.
    const sim = setup({ options: { accounts: [simulated("hetzner")] } });
    const simSeen = recordContexts("hetzner", sim.fake);
    await sim.created();
    expect(simSeen.map((c) => c.endpoint)).toContain(SIM_ENDPOINT);
    expect(new Set(simSeen.map((c) => c.endpoint))).toEqual(
      new Set([SIM_ENDPOINT]),
    );
    resetAdapters();
    resetScript();

    // A real account's test endpoint, with the app's own credentials.
    const real = setup({
      options: { testEndpoints: { main: "http://fake-provider:4010" } },
    });
    const realSeen = recordContexts("hetzner", real.fake);
    const id = await real.created();
    expect(await real.row(id)).toMatchObject({ status: "created" });
    expect(script.calls.length).toBeGreaterThan(0);
    expect(realSeen.length).toBeGreaterThan(0);
    for (const call of realSeen) {
      expect(call).toMatchObject({
        endpoint: "http://fake-provider:4010",
        credentials: { token: TEST_TOKEN },
      });
    }
  });

  test("the account's declaration reaches the adapter context", async () => {
    // A real account's declaration, provider options included.
    const decl: AccountDecl = {
      id: "main",
      provider: "gcp",
      gcp: { network: "net1", subnetworks: { "us-central1": "sub1" } },
    };
    const s = setup({ provider: "gcp", options: { accounts: [decl] } });
    const seen = recordContexts("gcp", s.fake);
    const id = await s.created();
    expect(await s.row(id)).toMatchObject({ status: "created" });
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) expect(call.account, call.method).toEqual(decl);

    // A delete under a later config that no longer declares the account
    // gets no declaration.
    seen.length = 0;
    const later = s.makeFleet({
      accounts: [{ id: "other", provider: "gcp" }],
    });
    await s.t.run((ctx) => later.delete(ctx, id));
    await s.settle();
    expect(await s.row(id)).toMatchObject({ status: "deleted" });
    expect(seen.map((c) => c.method)).toContain("servers.delete");
    for (const call of seen) expect(call.account, call.method).toBeUndefined();
  });

  test("the adapter context gets the endpoint as parsed, not as written", async () => {
    // What the guard checked (the parsed URL) is what the adapter is given.
    const sim = setup({
      options: {
        accounts: [
          {
            id: "main",
            provider: "hetzner",
            simulated: true,
            endpoint: "HTTPS://Sim.Example.COM:443/v1/",
          },
        ],
      },
    });
    const simSeen = recordContexts("hetzner", sim.fake);
    await sim.created();
    expect(simSeen.length).toBeGreaterThan(0);
    for (const call of simSeen) {
      expect(call.endpoint).toBe("https://sim.example.com/v1");
    }
    resetAdapters();
    resetScript();

    // 167772161 is 10.0.0.1: the adapter gets the address that was checked.
    const real = setup({
      options: { testEndpoints: { main: "http://167772161:4010/" } },
    });
    const realSeen = recordContexts("hetzner", real.fake);
    await real.created();
    expect(realSeen.length).toBeGreaterThan(0);
    for (const call of realSeen) {
      expect(call.endpoint).toBe("http://10.0.0.1:4010");
    }
  });

  test("simulated endpoint is scrubbed from provider errors", async () => {
    const endpoint = "https://sim.example.com/k-7f3a9c2e-secret";
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(
          args
            .map((x) =>
              x instanceof Error
                ? `${x.message} ${JSON.stringify((x as { data?: unknown }).data ?? null)}`
                : typeof x === "string"
                  ? x
                  : JSON.stringify(x),
            )
            .join(" "),
        );
      });
    }
    const s = setup({
      options: {
        accounts: [
          { id: "main", provider: "hetzner", simulated: true, endpoint },
        ],
      },
    });
    // The stand-in echoes its own URL, secret path key and all.
    s.fake.onCall = (call) => {
      if (call.method !== "servers.create") return;
      throw new ProviderCallError({
        status: 422,
        code: "invalid_input",
        message: `bad request to ${endpoint}/servers (path /k-7f3a9c2e-secret)`,
      });
    };
    const id = await s.created();
    const failure = (await s.row(id))?.failure as string;
    expect(failure).toMatch(/^validation: bad request to \[redacted\]/);
    const everything = JSON.stringify([failure, script.events, lines]);
    expect(everything).not.toContain("k-7f3a9c2e-secret");
    expect(everything).not.toContain("sim.example.com/k-7f3a9c2e");
  });

  test("an account without an endpoint gets none", async () => {
    const s = setup();
    const seen = recordContexts("hetzner", s.fake);
    await s.created();
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) expect(call.endpoint).toBeUndefined();
  });
});

describe("the component's own endpoint guard", () => {
  // The client refuses these at construction; `options` is public, so an
  // app can still change them afterwards. The component checks again,
  // before it asks the app's credentials handle for anything.
  test("a real account's public endpoint set after construction is refused before the credentials handle", async () => {
    const s = setup();
    const seen = recordContexts("hetzner", s.fake);
    (s.fleet.options.accounts[0] as AccountDecl).endpoint =
      "https://evil.example.com";
    const id = await s.created();
    const r = await s.row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/^VALIDATION: .*endpoint/);
    expect(script.calls).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("a public test endpoint set after construction is refused before the credentials handle", async () => {
    const s = setup();
    const seen = recordContexts("hetzner", s.fake);
    s.fleet.options.testEndpoints = { main: "https://evil.example.com" };
    const id = await s.created();
    const r = await s.row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/^VALIDATION: .*testEndpoints/);
    expect(script.calls).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("a simulated account whose endpoint was removed after construction makes no call", async () => {
    const s = setup({ options: { accounts: [simulated("hetzner")] } });
    const seen = recordContexts("hetzner", s.fake);
    delete (s.fleet.options.accounts[0] as AccountDecl).endpoint;
    const id = await s.created();
    const r = await s.row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/^VALIDATION: .*simulated.*endpoint/);
    expect(script.calls).toEqual([]);
    expect(seen).toEqual([]);
  });
});

describe("GCP credentials from the app's handle", () => {
  const KEY = JSON.stringify({ type: "service_account", project_id: "p" });
  for (const [what, credentials] of [
    ["a service-account key", { serviceAccountKey: KEY }],
    [
      "a key with a project override",
      { serviceAccountKey: KEY, projectId: "q" },
    ],
    ["an access token", { accessToken: "ya29.x", projectId: "p" }],
  ] as const) {
    test(`${what} reaches the adapter`, async () => {
      const s = setup({ provider: "gcp" });
      const seen = recordContexts("gcp", s.fake);
      script.respond = () => credentials;
      const id = await s.created();
      expect(await s.row(id)).toMatchObject({ status: "created" });
      expect(seen.map((c) => c.credentials)).toContainEqual(credentials);
    });
  }

  for (const [what, credentials] of [
    ["an empty key", { serviceAccountKey: "" }],
    ["a key with an empty project", { serviceAccountKey: KEY, projectId: "" }],
    ["an access token with no project", { accessToken: "ya29.x" }],
    ["an empty access token", { accessToken: "", projectId: "p" }],
    [
      "a key mixed with an access token",
      { serviceAccountKey: KEY, accessToken: "ya29.x" },
    ],
    [
      "a token mixed with an access token",
      { token: "t", accessToken: "a", projectId: "p" },
    ],
  ] as const) {
    test(`${what} fails the row CREDENTIALS`, async () => {
      const s = setup({ provider: "gcp" });
      script.respond = () => credentials;
      const id = await s.created();
      expect(await s.row(id)).toMatchObject({
        status: "failed",
        failure:
          'CREDENTIALS: credentials callback returned no usable credentials for account "main"',
      });
      expect(s.fake.calls).toEqual([]);
    });
  }
});

describe("an AWS account's metadata options", () => {
  test("each attempt of a region create is given its own account's aws options", async () => {
    const s = setup({
      provider: "aws",
      options: {
        accounts: [
          { id: "a", provider: "aws", aws: { metadata: { hopLimit: 2 } } },
          {
            id: "b",
            provider: "aws",
            aws: { metadata: { tokens: "optional" } },
          },
        ],
        regions: [
          {
            name: "eu",
            candidates: [
              { account: "a", location: "loc-a", serverType: "small" },
              { account: "b", location: "loc-b", serverType: "small" },
            ],
          },
        ],
      },
    });
    const seen = recordContexts("aws", s.fake);
    s.fake.fail("servers.create", 1, FAKE_ERRORS.capacity);
    await s.t.run((ctx) =>
      s.fleet.createServer(ctx, {
        region: "eu",
        image: { base: "debian" },
        name: "web-1",
      }),
    );
    await s.settle();
    const creates = seen.filter((c) => c.method === "servers.create");
    expect(creates.map((c) => [c.account?.id, c.account?.aws])).toEqual([
      ["a", { metadata: { hopLimit: 2 } }],
      ["b", { metadata: { tokens: "optional" } }],
    ]);
  });
});

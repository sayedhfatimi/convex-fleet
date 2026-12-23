/// <reference types="vite/client" />
import { runInNewContext } from "node:vm";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import { resetScript, script } from "../../test/app/script.js";
import {
  BOOT_URL_BASE,
  credentialsQuery,
  HOUR,
  inAction,
  NOW,
  setup,
} from "../../test/harness.js";
import type { ComponentApi } from "../component/_generated/component.js";
import {
  createFakeAdapter,
  register,
  registerAdapter,
  resetAdapters,
} from "../test.js";
import * as client from "./index.js";
import {
  credentialsArgs,
  envCredentials,
  Fleet,
  type FleetOptions,
} from "./index.js";

const component = {} as ComponentApi;

const base: FleetOptions = {
  fleetId: "dev",
  accounts: [
    { id: "hz", provider: "hetzner" },
    { id: "aws1", provider: "aws", catalog: { types: ["c7i.*", "t3.micro"] } },
  ],
  regions: [
    {
      name: "eu",
      candidates: [
        { account: "hz", location: "fsn1", serverType: "cx22" },
        { account: "aws1", location: "eu-central-1", serverType: "t3.micro" },
      ],
    },
  ],
  credentials: { query: credentialsQuery },
  bootUrlBase: "https://app.example.test/fleet/booted",
};

const build = (over: Partial<FleetOptions>) =>
  new Fleet(component, { ...base, ...over } as FleetOptions);

describe("Fleet options", () => {
  test("well-formed options are accepted", () => {
    expect(() => build({})).not.toThrow();
  });

  test("an empty fleet id is accepted here; the component refuses to create", () => {
    expect(() => build({ fleetId: "" })).not.toThrow();
  });

  test("a malformed fleet id is refused", () => {
    for (const fleetId of ["Dev", "dev-1", "a".repeat(17)]) {
      expect(() => build({ fleetId })).toThrow(/fleet id/);
    }
  });

  test("a region candidate must name a declared account", () => {
    expect(() =>
      build({
        regions: [
          {
            name: "eu",
            candidates: [{ account: "nope", location: "x", serverType: "y" }],
          },
        ],
      }),
    ).toThrow(/region eu: candidate 1 names undeclared account "nope"/);
  });

  test("names are unique", () => {
    const hz = { id: "hz", provider: "hetzner" } as const;
    expect(() => build({ accounts: [hz, hz] })).toThrow(/account "hz"/);
    const eu = { name: "eu", candidates: [] };
    expect(() => build({ regions: [eu, eu] })).toThrow(/region "eu"/);
    const fw = { name: "web", inbound: [] };
    expect(() => build({ firewalls: [fw, fw] })).toThrow(/firewall "web"/);
    const keys = { name: "ops", publicKeys: [] };
    expect(() => build({ keySets: [keys, keys] })).toThrow(/key set "ops"/);
  });

  test("catalog filters are well formed", () => {
    const bad: NonNullable<FleetOptions["accounts"][number]["catalog"]>[] = [
      { types: [""] },
      { types: ["*c7i"] },
      { types: ["c7i.*.large"] },
      { locations: ["eu-*"] },
      { locations: [""] },
    ];
    for (const catalog of bad) {
      expect(() =>
        build({ accounts: [{ id: "hz", provider: "hetzner", catalog }] }),
      ).toThrow(/catalog/);
    }
  });

  test("concurrency is a positive integer", () => {
    expect(() =>
      build({
        accounts: [{ id: "hz", provider: "hetzner", concurrency: 0 }],
        regions: [],
      }),
    ).toThrow(/concurrency/);
  });

  test("gcp options are for a GCP account, and name GCP resources", () => {
    const gcp = (over: Partial<FleetOptions["accounts"][number]>) =>
      build({
        accounts: [{ id: "g", provider: "gcp", ...over }],
        regions: [],
      });
    expect(() =>
      build({
        accounts: [{ id: "hz", provider: "hetzner", gcp: { network: "n" } }],
        regions: [],
      }),
    ).toThrow('account "hz": gcp options are only for a GCP account');
    expect(() => gcp({ gcp: { network: "Net_1" } })).toThrow(
      'account "g": gcp.network "Net_1" is not a GCP name',
    );
    expect(() =>
      gcp({
        gcp: { network: "net1", subnetworks: { "US-central1": "sub1" } },
      }),
    ).toThrow(
      'account "g": gcp.subnetworks key "US-central1" is not a GCP name',
    );
    const long = `s${"a".repeat(63)}`;
    expect(() =>
      gcp({ gcp: { network: "net1", subnetworks: { "us-central1": long } } }),
    ).toThrow(
      `account "g": gcp.subnetworks.us-central1 "${long}" is not a GCP name`,
    );
    expect(() =>
      gcp({
        gcp: { network: "net1", subnetworks: { "us-central1": "sub-1" } },
      }),
    ).not.toThrow();
    expect(() => gcp({ gcp: { network: "default" } })).not.toThrow();
    // Untyped callers: a missing network, or no options object at all.
    expect(() => gcp({ gcp: {} as never })).toThrow(
      'account "g": gcp.network undefined is not a GCP name',
    );
    expect(() => gcp({ gcp: null as never })).toThrow(
      'account "g": gcp options are { network, subnetworks? }',
    );
    expect(() =>
      gcp({ gcp: { network: "net1", subnetworks: 7 as never } }),
    ).toThrow('account "g": gcp options are { network, subnetworks? }');
  });

  test("aws options are for an AWS account, with known keys and EC2's values", () => {
    const aws = (value: unknown) =>
      build({
        accounts: [{ id: "a", provider: "aws", aws: value as never }],
        regions: [],
      });
    expect(() =>
      build({
        accounts: [
          { id: "hz", provider: "hetzner", aws: { metadata: { hopLimit: 2 } } },
        ],
        regions: [],
      }),
    ).toThrow('account "hz": aws options are only for an AWS account');
    // Every field is optional.
    for (const ok of [
      {},
      { metadata: {} },
      { metadata: { tokens: "required" } },
      { metadata: { tokens: "optional" } },
      { metadata: { hopLimit: 1 } },
      { metadata: { hopLimit: 64 } },
      { metadata: { tokens: "optional", hopLimit: 2 } },
    ]) {
      expect(() => aws(ok)).not.toThrow();
    }
    // A simulated AWS account takes them too.
    expect(() =>
      build({
        accounts: [
          {
            id: "s",
            provider: "aws",
            simulated: true,
            endpoint: "http://127.0.0.1:9000",
            aws: { metadata: { hopLimit: 2 } },
          },
        ],
        regions: [],
      }),
    ).not.toThrow();
    // Untyped callers: no object, unknown keys, values EC2 refuses.
    expect(() => aws(null)).toThrow(
      'account "a": aws options are { metadata? }',
    );
    expect(() => aws("x")).toThrow(
      'account "a": aws options are { metadata? }',
    );
    expect(() => aws({ metadata: null })).toThrow(
      'account "a": aws.metadata is { tokens?, hopLimit? }',
    );
    expect(() => aws({ metadata: [] })).toThrow(
      'account "a": aws.metadata is { tokens?, hopLimit? }',
    );
    expect(() => aws({ metdata: {} })).toThrow(
      'account "a": aws has no option "metdata"',
    );
    expect(() => aws({ metadata: { hoplimit: 2 } })).toThrow(
      'account "a": aws.metadata has no option "hoplimit"',
    );
    for (const tokens of ["Required", "v2", "", null, true]) {
      expect(() => aws({ metadata: { tokens } })).toThrow(
        `account "a": aws.metadata.tokens ${JSON.stringify(tokens)} must be "required" or "optional"`,
      );
    }
    // A bigint (Convex's int64) is named, not a JSON.stringify crash.
    expect(() => aws({ metadata: { hopLimit: 2n } })).toThrow(
      'account "a": aws.metadata.hopLimit 2n must be an integer from 1 to 64',
    );
    expect(() => aws({ metadata: { tokens: 1n } })).toThrow(
      'account "a": aws.metadata.tokens 1n must be "required" or "optional"',
    );
    for (const [hopLimit, shown] of [
      [0, "0"],
      [65, "65"],
      [1.5, "1.5"],
      ["2", '"2"'],
      [null, "null"],
      [-1, "-1"],
      // Values JSON can't show are named as they are.
      [Number.NaN, "NaN"],
      [Number.POSITIVE_INFINITY, "Infinity"],
    ] as const) {
      expect(() => aws({ metadata: { hopLimit } })).toThrow(
        `account "a": aws.metadata.hopLimit ${shown} must be an integer from 1 to 64`,
      );
    }
    expect(() => aws({ metadata: { tokens: Symbol("v2") } })).toThrow(
      'account "a": aws.metadata.tokens Symbol(v2) must be "required" or "optional"',
    );
    expect(() => aws({ metadata: { tokens: () => "required" } })).toThrow(
      'account "a": aws.metadata.tokens a function must be "required" or "optional"',
    );
    // A value JSON can't show (a nested bigint, a cycle) is named by its
    // type, never a formatting crash.
    expect(() => aws({ metadata: { hopLimit: { a: 1n } } })).toThrow(
      'account "a": aws.metadata.hopLimit an object must be an integer from 1 to 64',
    );
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => aws({ metadata: { hopLimit: cycle } })).toThrow(
      'account "a": aws.metadata.hopLimit an object must be an integer from 1 to 64',
    );
    expect(() => aws({ metadata: { tokens: [1n] } })).toThrow(
      'account "a": aws.metadata.tokens an array must be "required" or "optional"',
    );
    // Only what Convex takes as a plain object: a Date or a Map would pass
    // here and fail later, at the component's first call.
    for (const value of [new Date(0), new Map()]) {
      expect(() => aws(value)).toThrow(
        'account "a": aws options are { metadata? }',
      );
      expect(() => aws({ metadata: value })).toThrow(
        'account "a": aws.metadata is { tokens?, hopLimit? }',
      );
    }
    const bare = Object.assign(Object.create(null), { hopLimit: 2 });
    expect(() => aws({ metadata: bare })).not.toThrow();
    // An object from another realm (node:vm) is plain to Convex too.
    expect(() =>
      aws(runInNewContext("({ metadata: { hopLimit: 2 } })")),
    ).not.toThrow();
    expect(() =>
      aws(runInNewContext("({ metadata: { hopLimit: 0 } })")),
    ).toThrow(
      'account "a": aws.metadata.hopLimit 0 must be an integer from 1 to 64',
    );
    // So is one with an object prototype; what it inherits is neither
    // checked nor stored (the stored config keeps own keys only), so an
    // inherited `metadata` changes nothing.
    expect(() => aws(Object.create({}))).not.toThrow();
    expect(() =>
      aws(Object.create({ metadata: { hopLimit: 0 } })),
    ).not.toThrow();
    expect(() =>
      aws({ metadata: Object.create({ hopLimit: 0 }) }),
    ).not.toThrow();
  });

  test("the booted URL base is an http(s) URL without a query", () => {
    for (const bootUrlBase of [
      "not a url",
      "ftp://x.test/b",
      "https://x.test/b?a=1",
    ]) {
      expect(() => build({ bootUrlBase })).toThrow(/bootUrlBase/);
    }
  });

  test("the booted URL base may be omitted", () => {
    expect(() => build({ bootUrlBase: undefined })).not.toThrow();
  });

  test("durations parse", () => {
    expect(() => build({ sweep: { grace: "soon" } })).toThrow(/sweep.grace/);
    expect(() => build({ bootDeadline: "later" })).toThrow(/bootDeadline/);
    expect(() => build({ retention: { rows: "a while" } })).toThrow(
      /retention.rows/,
    );
    expect(() => build({ retention: { sweep: "0d" } })).toThrow(
      /retention.sweep/,
    );
    expect(() =>
      build({ retention: { rows: "30d", sweep: "90d" } }),
    ).not.toThrow();
    // The sweep's history outlives the work its runs started.
    expect(() => build({ retention: { sweep: "23h" } })).toThrow(
      /retention.sweep must be at least 1d/,
    );
    expect(() => build({ retention: { sweep: "1d" } })).not.toThrow();
    // A row's last sighting outlives a listing that briefly leaves it out.
    expect(() => build({ retention: { rows: "23h" } })).toThrow(
      /retention.rows must be at least 1d/,
    );
    expect(() => build({ retention: { rows: "1d" } })).not.toThrow();
  });
});

describe("simulated accounts and test endpoints", () => {
  const hz = { id: "hz", provider: "hetzner" } as const;
  const sim = (endpoint?: string) =>
    ({
      id: "sim",
      provider: "aws",
      simulated: true,
      ...(endpoint === undefined ? {} : { endpoint }),
    }) as const;

  test("simulated account endpoint accepts a public https URL", () => {
    for (const endpoint of [
      "https://sim.example.com",
      "https://sim.example.com/v1",
      "http://127.0.0.1:4010",
      "http://fake-provider:4010",
    ]) {
      expect(() =>
        build({ accounts: [hz, sim(endpoint)], regions: [] }),
      ).not.toThrow();
    }
  });

  test("a simulated endpoint must be an http(s) URL without a query", () => {
    for (const endpoint of [
      "not a url",
      "ftp://sim.example.com",
      "https://sim.example.com/?a=1",
      "https://user:pw@sim.example.com",
    ]) {
      expect(() =>
        build({ accounts: [hz, sim(endpoint)], regions: [] }),
      ).toThrow(/account "sim": endpoint/);
    }
  });

  test("simulated without endpoint is refused by the constructor", () => {
    expect(() => build({ accounts: [hz, sim()], regions: [] })).toThrow(
      /account "sim": a simulated account needs an endpoint/,
    );
  });

  test("real account with a public endpoint is refused", () => {
    for (const endpoint of [
      "https://api.example.com",
      "http://10.0.0.5:4010",
      "http://fake-provider:4010",
    ]) {
      expect(() =>
        build({
          accounts: [{ ...hz, endpoint } as FleetOptions["accounts"][number]],
          regions: [],
        }),
      ).toThrow(/account "hz": an endpoint needs `simulated`.*testEndpoints/);
    }
  });

  test("testEndpoints accepts http to a private IP or single-label host and refuses public hosts and https to public hosts", () => {
    const accepted = [
      "http://10.1.2.3:4010",
      "http://172.16.0.9",
      "http://172.31.255.1:80/v1",
      "http://192.168.1.20:4010",
      "http://127.0.0.1:4010",
      "http://[::1]:4010",
      "http://[fd12:3456::1]:4010",
      // fc00::/7 (RFC 4193): a first group from fc00 to fdff.
      "http://[fc00::1]:4010",
      "http://[fdff:1::1]",
      "http://fake-provider:4010",
      "http://localhost:4010",
    ];
    for (const url of accepted) {
      expect(() => build({ testEndpoints: { hz: url } }), url).not.toThrow();
    }
    const refused = [
      // Public hosts, by name or address.
      "http://api.hetzner.cloud",
      "http://evil.example.com:4010",
      "http://8.8.8.8",
      "http://172.32.0.1",
      "http://169.254.169.254",
      "http://[2001:4860:4860::8888]",
      // Not fc00::/7: the first group is 00fc, 00fd, 0fc1.
      "http://[fc::1]",
      "http://[fd::1]",
      "http://[fc1::1]",
      // An address that only looks private once its userinfo is read.
      "http://10.0.0.1@evil.example.com",
      // A number the URL parser turns into a public address.
      "http://134744072",
      // https: never, not to a public host, and not at all.
      "https://api.hetzner.cloud",
      "https://10.0.0.1",
      "https://fake-provider",
      // Not a usable base URL.
      "not a url",
      "http://10.0.0.1/?a=1",
    ];
    for (const url of refused) {
      expect(() => build({ testEndpoints: { hz: url } }), url).toThrow(
        /testEndpoints\.hz/,
      );
    }
  });

  test("testEndpoints keys are valid Convex field names", () => {
    // Declared accounts, but no key a Convex record can hold.
    for (const id of ["$hz", "_hz", "hz\u00e9", "hz\n", "h".repeat(1025)]) {
      expect(
        () =>
          build({
            accounts: [{ id, provider: "hetzner" }],
            regions: [],
            testEndpoints: { [id]: "http://10.0.0.1" },
          }),
        JSON.stringify(id),
      ).toThrow(/testEndpoints: account id .* can't be a key/);
    }
    // Plain ids are fine.
    expect(() =>
      build({
        accounts: [{ id: "hz-eu.1", provider: "hetzner" }],
        regions: [],
        testEndpoints: { "hz-eu.1": "http://10.0.0.1" },
      }),
    ).not.toThrow();
  });

  test("testEndpoints names a declared, real account", () => {
    expect(() => build({ testEndpoints: { nope: "http://10.0.0.1" } })).toThrow(
      /testEndpoints: undeclared account "nope"/,
    );
    expect(() =>
      build({
        accounts: [hz, sim("https://sim.example.com")],
        regions: [],
        testEndpoints: { sim: "http://10.0.0.1" },
      }),
    ).toThrow(/testEndpoints\.sim: a simulated account takes its `endpoint`/);
  });
});

describe("envCredentials", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  test("reads each account's credentials from env vars, by name", async () => {
    process.env.HZ_TOKEN = "hz-secret";
    process.env.AWS_KEY = "AKIA";
    process.env.AWS_SECRET = "aws-secret";
    process.env.FLEET_ID = "dev";
    const handler = envCredentials(
      {
        hz: { token: "HZ_TOKEN" },
        aws1: { accessKeyId: "AWS_KEY", secretAccessKey: "AWS_SECRET" },
      },
      { fleetId: "FLEET_ID" },
    );
    expect(
      await handler({}, { account: "hz", purpose: "create", fleetId: "dev" }),
    ).toEqual({
      token: "hz-secret",
    });
    expect(
      await handler({}, { account: "aws1", purpose: "read", fleetId: "dev" }),
    ).toEqual({
      accessKeyId: "AKIA",
      secretAccessKey: "aws-secret",
    });
    expect(
      await handler({}, { account: "other", purpose: "read", fleetId: "dev" }),
    ).toBe(null);
  });

  test("reads GCP's two credential variants", async () => {
    process.env.GCP_KEY = '{"type":"service_account"}';
    process.env.GCP_PROJECT = "proj-2";
    process.env.GCP_TOKEN = "ya29.tok";
    process.env.FLEET_ID = "dev";
    const handler = envCredentials(
      {
        key: { serviceAccountKey: "GCP_KEY" },
        keyOther: { serviceAccountKey: "GCP_KEY", projectId: "GCP_PROJECT" },
        token: { accessToken: "GCP_TOKEN", projectId: "GCP_PROJECT" },
      },
      { fleetId: "FLEET_ID" },
    );
    const args = (account: string) =>
      ({ account, purpose: "read", fleetId: "dev" }) as const;
    expect(await handler({}, args("key"))).toEqual({
      serviceAccountKey: '{"type":"service_account"}',
    });
    expect(await handler({}, args("keyOther"))).toEqual({
      serviceAccountKey: '{"type":"service_account"}',
      projectId: "proj-2",
    });
    expect(await handler({}, args("token"))).toEqual({
      accessToken: "ya29.tok",
      projectId: "proj-2",
    });
    delete process.env.GCP_PROJECT;
    await expect(handler({}, args("token"))).rejects.toThrow(/GCP_PROJECT/);
  });

  test("an account whose every variable is unset is not configured: null", async () => {
    delete process.env.HZ_TOKEN;
    delete process.env.AWS_KEY;
    process.env.AWS_SECRET = "";
    delete process.env.AWS_SESSION;
    process.env.FLEET_ID = "dev";
    const handler = envCredentials(
      {
        hz: { token: "HZ_TOKEN" },
        aws1: {
          accessKeyId: "AWS_KEY",
          secretAccessKey: "AWS_SECRET",
          sessionToken: "AWS_SESSION",
        },
      },
      { fleetId: "FLEET_ID" },
    );
    const args = (account: string) =>
      ({ account, purpose: "create", fleetId: "dev" }) as const;
    expect(await handler({}, args("hz"))).toBe(null);
    // Empty counts as unset.
    expect(await handler({}, args("aws1"))).toBe(null);
  });

  test("an optional name given as undefined is not a variable", async () => {
    process.env.AWS_KEY = "AKIA";
    process.env.AWS_SECRET = "aws-secret";
    delete process.env.GCP_TOKEN;
    delete process.env.GCP_PROJECT;
    process.env.FLEET_ID = "dev";
    const handler = envCredentials(
      {
        aws1: {
          accessKeyId: "AWS_KEY",
          secretAccessKey: "AWS_SECRET",
          sessionToken: undefined,
        },
        token: { accessToken: "GCP_TOKEN", projectId: "GCP_PROJECT" },
      },
      { fleetId: "FLEET_ID" },
    );
    const args = (account: string) =>
      ({ account, purpose: "create", fleetId: "dev" }) as const;
    expect(await handler({}, args("aws1"))).toEqual({
      accessKeyId: "AKIA",
      secretAccessKey: "aws-secret",
    });
    // A GCP access token's two variables, both unset: not configured.
    expect(await handler({}, args("token"))).toBe(null);
    delete process.env.AWS_KEY;
    delete process.env.AWS_SECRET;
    expect(await handler({}, args("aws1"))).toBe(null);
  });

  test("an account with only some variables set throws naming the unset ones, optional ones included", async () => {
    process.env.AWS_KEY = "AKIA";
    delete process.env.AWS_SECRET;
    delete process.env.AWS_SESSION;
    process.env.GCP_KEY = '{"type":"service_account"}';
    delete process.env.GCP_PROJECT;
    process.env.FLEET_ID = "dev";
    const handler = envCredentials(
      {
        aws1: {
          accessKeyId: "AWS_KEY",
          secretAccessKey: "AWS_SECRET",
          sessionToken: "AWS_SESSION",
        },
        key: { serviceAccountKey: "GCP_KEY", projectId: "GCP_PROJECT" },
      },
      { fleetId: "FLEET_ID" },
    );
    const args = (account: string) =>
      ({ account, purpose: "create", fleetId: "dev" }) as const;
    await expect(handler({}, args("aws1"))).rejects.toThrow(
      "environment variables AWS_SECRET, AWS_SESSION are not set (AWS_KEY is)",
    );
    // Several set: all named, and no value reaches the message.
    process.env.AWS_SESSION = "session-secret";
    const several = handler({}, args("aws1"));
    await expect(several).rejects.toThrow(
      "environment variable AWS_SECRET is not set (AWS_KEY, AWS_SESSION are)",
    );
    await expect(several).rejects.not.toThrow(/AKIA|session-secret/);
    // A mapped optional variable counts like the others.
    await expect(handler({}, args("key"))).rejects.toThrow(
      "environment variable GCP_PROJECT is not set (GCP_KEY is)",
    );
  });

  test("envCredentials refuses a mismatched fleet id", async () => {
    process.env.HZ_TOKEN = "hz-secret";
    process.env.FLEET_ID = "dev";
    const handler = envCredentials(
      { hz: { token: "HZ_TOKEN" } },
      { fleetId: "FLEET_ID" },
    );
    const args = { account: "hz", purpose: "delete" as const };
    expect(await handler({}, { ...args, fleetId: "prod" })).toBe(null);
    expect(await handler({}, { ...args, fleetId: "dev" })).toEqual({
      token: "hz-secret",
    });
    // Its own fleet-id variable unset is a broken deployment, not an
    // account with no credentials: it throws, for every account.
    delete process.env.FLEET_ID;
    for (const fleetId of ["dev", ""]) {
      await expect(handler({}, { ...args, fleetId })).rejects.toThrow(
        "environment variable FLEET_ID (this deployment's fleet id) is not set",
      );
      await expect(
        handler({}, { ...args, account: "unmapped", fleetId }),
      ).rejects.toThrow(/FLEET_ID/);
    }
    process.env.FLEET_ID = "";
    await expect(handler({}, { ...args, fleetId: "" })).rejects.toThrow(
      /FLEET_ID/,
    );
  });

  test("credentialsArgs validates the handle's arguments", () => {
    expect(Object.keys(credentialsArgs)).toEqual([
      "account",
      "purpose",
      "fleetId",
    ]);
  });
});

describe("the client against the component", () => {
  // Each test drives whole pools through fake time.
  vi.setConfig({ testTimeout: 60_000 });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    resetScript();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetAdapters();
  });

  test("consumer test can drive the fake through the client", async () => {
    // As a consumer's suite would: its own app (here the test app), the
    // component registered through the `./test` entry point, and the fake
    // standing in for a provider through `registerAdapter`.
    const t = convexTest(appSchema, import.meta.glob("../../test/app/**/*.*s"));
    const component = register(t);
    const fake = createFakeAdapter();
    registerAdapter("hetzner", fake);
    const fleet = new Fleet(component, {
      fleetId: "dev",
      accounts: [{ id: "main", provider: "hetzner" }],
      credentials: { query: credentialsQuery },
      bootUrlBase: BOOT_URL_BASE,
    });

    const id = await t.run((ctx) =>
      fleet.createServer(ctx, {
        account: "main",
        location: "loc-a",
        serverType: "small",
        image: "debian-12",
        name: "web-1",
        tenant: "acme",
        cost: { hourly: "0.0100", currency: "EUR" },
      }),
    );
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    // The fake made it, with the token the app's handle gave.
    const [made] = fake.resources("server");
    expect(made).toMatchObject({ location: "loc-a", serverType: "small" });
    expect(
      fake.calls.filter((c) => c.method === "servers.create"),
    ).toHaveLength(1);
    expect(script.calls.map((c) => c.account)).toContain("main");
    const info = await t.run((ctx) => fleet.get(ctx, id));
    expect(info).toMatchObject({
      id,
      kind: "server",
      status: "created",
      providerId: made?.providerId,
      tenant: "acme",
    });
    const listed = await t.run((ctx) =>
      fleet.list(ctx, {
        tenant: "acme",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(listed.page.map((r) => r.id)).toEqual([id]);

    // Billed from when the provider was asked (the fake's queue ran on
    // fake time first).
    const from = info?.startedAt as number;
    vi.setSystemTime(from + HOUR);
    // From the app's own action, as `usage` is called.
    const used = await inAction(t, (ctx) =>
      fleet.usage(ctx, { tenant: "acme", from, to: from + HOUR }),
    );
    expect(used.lines).toEqual([
      {
        tenant: "acme",
        account: "main",
        kind: "server",
        currency: "EUR",
        resources: 1,
        hours: 1,
        cost: "0.01",
      },
    ]);

    await t.run((ctx) => fleet.delete(ctx, id));
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fake.resources("server")).toEqual([]);
    expect((await t.run((ctx) => fleet.get(ctx, id)))?.status).toBe("deleted");
  });

  test("list by region and by group", async () => {
    const s = setup({
      options: {
        regions: [
          {
            name: "eu",
            candidates: [
              { account: "main", location: "loc-a", serverType: "small" },
            ],
          },
        ],
        firewalls: [{ name: "web", inbound: [] }],
      },
    });
    const inEu = await s.t.run((ctx) =>
      s.fleet.createServer(ctx, {
        region: "eu",
        image: "debian-12",
        name: "eu-1",
        firewalls: ["web"],
      }),
    );
    const direct = await s.create({ name: "direct-1" });
    await s.settle();
    const page = { numItems: 10, cursor: null };
    const ids = async (
      input: Omit<Parameters<Fleet["list"]>[1], "paginationOpts">,
    ) =>
      (
        await s.t.run((ctx) =>
          s.fleet.list(ctx, { ...input, paginationOpts: page }),
        )
      ).page.map((r) => r.id);

    // A region's rows are servers.
    expect(await ids({ region: "eu" })).toEqual([inEu]);
    expect(await ids({ region: "eu", status: "created" })).toEqual([inEu]);
    expect(await ids({ region: "eu", status: "deleted" })).toEqual([]);
    expect(await ids({ kind: "server" })).toEqual([direct, inEu]);
    const [firewall] = (await s.rows("resources")).filter(
      (r) => r.kind === "firewall",
    );
    expect(await ids({ kind: "firewall", group: "web" })).toEqual([
      firewall?._id,
    ]);
    expect(
      await ids({ kind: "firewall", group: "web", account: "main" }),
    ).toEqual([firewall?._id]);
    expect(await ids({ kind: "firewall", group: "db" })).toEqual([]);
  });

  test("list by tenant, kind and status, newest first, page by page", async () => {
    const s = setup();
    const a1 = await s.created({ name: "a-1", tenant: "acme" });
    await s.advance(1000);
    const a2 = await s.created({ name: "a-2", tenant: "acme" });
    await s.advance(1000);
    const a3 = await s.created({ name: "a-3", tenant: "acme" });
    const b1 = await s.created({ name: "b-1", tenant: "other" });
    await s.t.run((ctx) => s.fleet.delete(ctx, a2));
    await s.settle();
    const list = (
      input: Omit<Parameters<Fleet["list"]>[1], "paginationOpts">,
      paginationOpts: { numItems: number; cursor: string | null } = {
        numItems: 10,
        cursor: null,
      },
    ) => s.t.run((ctx) => s.fleet.list(ctx, { ...input, paginationOpts }));
    const ids = async (
      input: Omit<Parameters<Fleet["list"]>[1], "paginationOpts">,
    ) => (await list(input)).page.map((r) => r.id);

    const acme = { tenant: "acme", kind: "server" as const };
    expect(await ids({ ...acme, status: "created" })).toEqual([a3, a1]);
    expect(await ids({ ...acme, status: "deleted" })).toEqual([a2]);
    expect(await ids({ ...acme, status: "failed" })).toEqual([]);
    expect(await ids({ ...acme, kind: "firewall", status: "created" })).toEqual(
      [],
    );
    expect(
      await ids({ tenant: "other", kind: "server", status: "created" }),
    ).toEqual([b1]);
    // Without status, `by_tenant` as before: every status.
    expect(await ids(acme)).toEqual([a3, a2, a1]);

    const first = await list(
      { ...acme, status: "created" },
      { numItems: 1, cursor: null },
    );
    expect(first.page.map((r) => r.id)).toEqual([a3]);
    expect(first.isDone).toBe(false);
    const second = await list(
      { ...acme, status: "created" },
      { numItems: 1, cursor: first.continueCursor },
    );
    expect(second.page.map((r) => r.id)).toEqual([a1]);
    const third = await list(
      { ...acme, status: "created" },
      { numItems: 1, cursor: second.continueCursor },
    );
    expect(third.page).toEqual([]);
    expect(third.isDone).toBe(true);
  });

  test("list's refusals of status name what it needs", async () => {
    const s = setup();
    const paginationOpts = { numItems: 10, cursor: null };
    await expect(
      s.t.run((ctx) =>
        s.fleet.list(ctx, {
          tenant: "acme",
          status: "created",
          paginationOpts,
        }),
      ),
    ).rejects.toThrow("list: listing by tenant and status needs kind");
    await expect(
      s.t.run((ctx) =>
        s.fleet.list(ctx, { status: "created", paginationOpts }),
      ),
    ).rejects.toThrow(
      "list: listing by status needs region, or kind with account or tenant",
    );
  });

  test("list refuses filters its index can't honour", async () => {
    const s = setup();
    const page = { numItems: 10, cursor: null };
    const list = (
      input: Omit<Parameters<Fleet["list"]>[1], "paginationOpts">,
    ) =>
      s.t.run((ctx) => s.fleet.list(ctx, { ...input, paginationOpts: page }));
    for (const input of [
      { group: "web" },
      { status: "created" as const },
      { tenant: "acme", status: "created" as const },
      { tenant: "acme", account: "main", status: "created" as const },
      { kind: "server" as const, status: "created" as const },
      { account: "main" },
      { tenant: "acme", account: "main", kind: "server" as const },
      { tenant: "acme", region: "eu" },
      { region: "eu", kind: "firewall" as const },
      { kind: "firewall" as const, group: "web", status: "created" as const },
      { region: "eu", group: "web" },
    ]) {
      await expect(list(input), JSON.stringify(input)).rejects.toThrow(/list/);
    }
  });
});

describe("the client's exports", () => {
  test("runtime exports are the client, its helpers, validators and constants", () => {
    expect(Object.keys(client).sort()).toEqual(
      [
        "DEFAULT_BOOT_DEADLINE",
        "DEFAULT_SWEEP_GRACE",
        "Fleet",
        "FleetError",
        "MAX_ADOPT_IDS",
        "MAX_CATALOG_READ",
        "MAX_REPORT_FINDINGS",
        "MAX_USAGE_UNPRICED",
        "bootScriptArgs",
        "credentialsArgs",
        "envCredentials",
        "mergeUsage",
        "onEventArgs",
        "vAccountStatus",
        "vAdoptReport",
        "vAvailability",
        "vCatalogView",
        "vFleetEvent",
        "vRefreshOutcome",
        "vResourceInfo",
        "vSweepReport",
        "vUsagePage",
        "vUsageReport",
      ].sort(),
    );
  });
});

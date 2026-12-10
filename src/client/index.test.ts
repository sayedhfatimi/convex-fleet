import { afterEach, describe, expect, test } from "vitest";
import { credentialsQuery } from "../../test/harness.js";
import type { ComponentApi } from "../component/_generated/component.js";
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

  test("the booted URL base is an http(s) URL without a query", () => {
    for (const bootUrlBase of [
      "not a url",
      "ftp://x.test/b",
      "https://x.test/b?a=1",
    ]) {
      expect(() => build({ bootUrlBase })).toThrow(/bootUrlBase/);
    }
  });

  test("durations parse", () => {
    expect(() => build({ sweep: { grace: "soon" } })).toThrow(/sweep.grace/);
    expect(() => build({ bootDeadline: "later" })).toThrow(/bootDeadline/);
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

  test("a missing variable throws naming it", async () => {
    delete process.env.HZ_TOKEN;
    process.env.FLEET_ID = "dev";
    const handler = envCredentials(
      { hz: { token: "HZ_TOKEN" } },
      { fleetId: "FLEET_ID" },
    );
    await expect(
      handler({}, { account: "hz", purpose: "create", fleetId: "dev" }),
    ).rejects.toThrow(/HZ_TOKEN/);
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
    // An unset variable matches nothing, not even an empty fleet id.
    delete process.env.FLEET_ID;
    expect(await handler({}, { ...args, fleetId: "dev" })).toBe(null);
    expect(await handler({}, { ...args, fleetId: "" })).toBe(null);
  });

  test("credentialsArgs validates the handle's arguments", () => {
    expect(Object.keys(credentialsArgs)).toEqual([
      "account",
      "purpose",
      "fleetId",
    ]);
  });
});

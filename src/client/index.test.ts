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

import {
  type ApiFromModules,
  type FilterApi,
  type FunctionReference,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
} from "convex/server";
import type { Infer } from "convex/values";
import { describe, expectTypeOf, test } from "vitest";
import type { Fleet as FleetClient } from "../client/index.js";
import type {
  AdapterContext,
  CatalogLocation,
  CatalogType,
  FleetAdapter,
  ProviderFirewall,
  ProviderImage,
  ProviderReservedIp,
  ProviderServer,
  ProviderSshKey,
} from "../providers/types.js";
import type {
  AccountDecl,
  AccountStatus,
  AdoptMatch,
  AdoptReport,
  Capabilities,
  Cost,
  ErrorCode,
  FleetConfig,
  FleetEvent,
  FleetOptions,
  IdCarrier,
  ProviderCredentials,
  ProviderName,
  RefreshOutcome,
  ResourceInfo,
  ResourceKind,
  ResourceStatus,
  SweepReport,
  UsagePage,
  UsageReport,
} from "./types.js";
import {
  bootScriptArgs,
  credentialsArgs,
  onEventArgs,
  type vAccountStatus,
  type vAdoptMatch,
  type vAdoptReport,
  type vAppCost,
  type vCatalogLocation,
  type vCatalogType,
  type vCost,
  type vFleetConfig,
  type vFleetEvent,
  type vRefreshOutcome,
  type vResourceInfo,
  type vSweepReport,
  type vUsagePage,
  type vUsageReport,
} from "./validators.js";

declare const adapter: FleetAdapter;
declare const ctx: AdapterContext;

describe("FleetAdapter", () => {
  test("an optional capability can't be called without a guard", () => {
    const input = { location: "fsn1", fleetId: "prod1", token: "t", name: "n" };
    // @ts-expect-error reservedIps is absent where the provider has none
    void adapter.reservedIps.create(ctx, input);
    if (adapter.reservedIps) void adapter.reservedIps.create(ctx, input);

    // @ts-expect-error power is absent where the provider has none
    void adapter.servers.power(ctx, "id", "on");
    if (adapter.servers.power) void adapter.servers.power(ctx, "id", "on");
  });

  test("firewalls, keys and images can be read and carry the fleet id in place", () => {
    const fw = adapter.firewalls;
    if (fw) {
      expectTypeOf(fw.get).parameters.toEqualTypeOf<
        [AdapterContext, string, (string | undefined)?]
      >();
      expectTypeOf(
        fw.get,
      ).returns.resolves.toEqualTypeOf<ProviderFirewall | null>();
      // @ts-expect-error setCarrier is absent where the provider can't write it
      void fw.setCarrier(ctx, "id", "prod1", "t");
      if (fw.setCarrier) void fw.setCarrier(ctx, "id", "prod1", "t", "loc");
    }
    const keys = adapter.sshKeys;
    if (keys) {
      expectTypeOf(
        keys.get,
      ).returns.resolves.toEqualTypeOf<ProviderSshKey | null>();
      if (keys.setCarrier) void keys.setCarrier(ctx, "id", "prod1", "t");
    }
    const images = adapter.images;
    if (images?.setCarrier) void images.setCarrier(ctx, "id", "prod1", "t");
  });

  test("provider shapes carry the raw labels or tags (adoption by label)", () => {
    const carrier = null;
    const raw = { labels: { env: "prod" }, tags: ["web"] };
    const server: ProviderServer = {
      providerId: "1",
      name: "n",
      location: "l",
      serverType: "t",
      state: "running",
      carrier,
      ...raw,
    };
    const ip: ProviderReservedIp = {
      providerId: "1",
      ip: "192.0.2.1",
      location: "l",
      carrier,
      ...raw,
    };
    const fw: ProviderFirewall = {
      providerId: "1",
      name: "n",
      carrier,
      ...raw,
    };
    const key: ProviderSshKey = { providerId: "1", name: "n", carrier, ...raw };
    const image: ProviderImage = {
      providerId: "1",
      name: "n",
      state: "available",
      carrier,
      ...raw,
    };
    for (const shape of [server, ip, fw, key, image]) {
      expectTypeOf(shape.labels).toEqualTypeOf<
        Record<string, string> | undefined
      >();
      expectTypeOf(shape.tags).toEqualTypeOf<string[] | undefined>();
    }
  });

  test("the required core is always there", () => {
    expectTypeOf(adapter.servers.create).toBeFunction();
    expectTypeOf(adapter.servers.findByToken).toBeFunction();
    expectTypeOf(adapter.catalog.locations).toBeFunction();
    expectTypeOf(adapter.catalog.types).toBeFunction();
  });
});

describe("Capabilities", () => {
  test("carriers names every ResourceKind", () => {
    expectTypeOf<
      keyof Capabilities["carriers"]
    >().toEqualTypeOf<ResourceKind>();
    expectTypeOf<
      Capabilities["carriers"][ResourceKind]
    >().toEqualTypeOf<IdCarrier>();
    // @ts-expect-error a carriers map without `image` is incomplete
    const missing: Capabilities["carriers"] = {
      server: "labels",
      reservedIp: "labels",
      firewall: "labels",
      sshKey: "labels",
    };
    void missing;
  });

  test("IdCarrier has no `inline` (inline-key providers use carrier `none`)", () => {
    // @ts-expect-error `inline` is an sshKeys capability, not a carrier
    const carrier: IdCarrier = "inline";
    void carrier;
  });
});

describe("FleetOptions", () => {
  const credentials = internalQueryGeneric({
    args: credentialsArgs,
    handler: async (_ctx, args): Promise<ProviderCredentials | null> => {
      expectTypeOf(args.purpose).toEqualTypeOf<
        | "create"
        | "read"
        | "delete"
        | "power"
        | "list"
        | "catalog"
        | "quota"
        | "price"
      >();
      return { token: args.account };
    },
  });
  const credentialsAction = internalActionGeneric({
    args: credentialsArgs,
    handler: async (): Promise<ProviderCredentials | null> => null,
  });
  const bootScript = internalQueryGeneric({
    args: bootScriptArgs,
    handler: async (_ctx, args): Promise<string> => {
      expectTypeOf(args.tenant).toEqualTypeOf<string | null>();
      expectTypeOf(args.bootToken).toEqualTypeOf<string | null>();
      expectTypeOf(args.bootedUrl).toEqualTypeOf<string | null>();
      return `#!/bin/sh\ncurl -X POST -d '{"token":"${args.bootToken}"}' ${args.bootedUrl}\n`;
    },
  });
  const onEvent = internalMutationGeneric({
    args: onEventArgs,
    handler: async (_ctx, { event }) => {
      if (event.type === "status") {
        expectTypeOf(event.previous).toEqualTypeOf<ResourceStatus>();
      }
      return null;
    },
  });

  const onEventVoid = internalMutationGeneric({
    args: onEventArgs,
    handler: async () => {},
  });

  type Internal = FilterApi<
    ApiFromModules<{
      fleet: {
        credentials: typeof credentials;
        credentialsAction: typeof credentialsAction;
        bootScript: typeof bootScript;
        onEvent: typeof onEvent;
        onEventVoid: typeof onEventVoid;
      };
    }>,
    FunctionReference<"query" | "mutation" | "action", "internal">
  >;
  type Fleet = Internal["fleet"];

  test("an app's handles declared with the exported validators fit without a cast", () => {
    expectTypeOf<{ query: Fleet["credentials"] }>().toExtend<
      FleetOptions["credentials"]
    >();
    expectTypeOf<{ action: Fleet["credentialsAction"] }>().toExtend<
      FleetOptions["credentials"]
    >();
    expectTypeOf<{ query: Fleet["bootScript"] }>().toExtend<
      NonNullable<FleetOptions["bootScript"]>
    >();
    expectTypeOf<Fleet["onEvent"]>().toExtend<
      NonNullable<FleetOptions["onEvent"]>
    >();
    // A hook that returns nothing fits too.
    expectTypeOf<Fleet["onEventVoid"]>().toExtend<
      NonNullable<FleetOptions["onEvent"]>
    >();
  });

  test("credentials are a query or an action, never both", () => {
    expectTypeOf<{
      query: Fleet["credentials"];
      action: Fleet["credentialsAction"];
    }>().not.toExtend<FleetOptions["credentials"]>();
  });
});

describe("refresh", () => {
  test("says what it did", () => {
    expectTypeOf<RefreshOutcome>().toEqualTypeOf<
      "queued" | "alreadyQueued" | "nothingToRead" | "otherFleet"
    >();
    expectTypeOf<ReturnType<FleetClient["refresh"]>>().toEqualTypeOf<
      Promise<RefreshOutcome>
    >();
  });
});

describe("unconfigured accounts", () => {
  test("an account with no credentials has its own error code", () => {
    expectTypeOf<"NOT_CONFIGURED">().toExtend<ErrorCode>();
  });
  test("an account's status names it, its provider and when it was checked", () => {
    expectTypeOf<AccountStatus>().toEqualTypeOf<{
      id: string;
      provider: ProviderName;
      status: "configured" | "notConfigured" | "unchecked";
      checkedAt?: number;
    }>();
  });
  test("a sweep report says when its account had no credentials", () => {
    expectTypeOf<SweepReport["notConfigured"]>().toEqualTypeOf<
      true | undefined
    >();
  });
});

describe("events", () => {
  test("a firewall attach that failed is an event, naming the server", () => {
    expectTypeOf<{
      type: "firewallAttachFailed";
      id: string;
      reason: string;
    }>().toExtend<FleetEvent>();
  });
  test("a firewall rules update refused for good is an event", () => {
    expectTypeOf<{
      type: "updateRefused";
      id: string;
      reason: string;
    }>().toExtend<FleetEvent>();
  });
});

describe("validators mirror the types", () => {
  test("each validator infers its type exactly", () => {
    expectTypeOf<Infer<typeof vFleetEvent>>().toEqualTypeOf<FleetEvent>();
    expectTypeOf<Infer<typeof vResourceInfo>>().toEqualTypeOf<ResourceInfo>();
    expectTypeOf<Infer<typeof vSweepReport>>().toEqualTypeOf<SweepReport>();
    expectTypeOf<Infer<typeof vAccountStatus>>().toEqualTypeOf<AccountStatus>();
    expectTypeOf<
      Infer<typeof vRefreshOutcome>
    >().toEqualTypeOf<RefreshOutcome>();
    expectTypeOf<Infer<typeof vAdoptReport>>().toEqualTypeOf<AdoptReport>();
    expectTypeOf<Infer<typeof vUsageReport>>().toEqualTypeOf<UsageReport>();
    expectTypeOf<Infer<typeof vUsagePage>>().toEqualTypeOf<UsagePage>();
    // An app's own figure always names its currency.
    expectTypeOf<Infer<typeof vAppCost>>().toEqualTypeOf<{
      hourly?: string;
      monthly?: string;
      currency: string;
    }>();
    // `label` is a pair in the type; the validator takes an array (checked to be two).
    expectTypeOf<AdoptMatch>().toExtend<Infer<typeof vAdoptMatch>>();
    expectTypeOf<Infer<typeof vCost>>().toEqualTypeOf<Cost>();
    expectTypeOf<Infer<typeof vFleetConfig>>().toEqualTypeOf<FleetConfig>();
    expectTypeOf<AccountDecl["gcp"]>().toEqualTypeOf<
      { network: string; subnetworks?: Record<string, string> } | undefined
    >();
    expectTypeOf<AccountDecl["aws"]>().toEqualTypeOf<
      | {
          metadata?: { tokens?: "required" | "optional"; hopLimit?: number };
        }
      | undefined
    >();
    // AWS's options are optional, so a 0.6.x declaration still fits.
    expectTypeOf({
      id: "a",
      provider: "aws",
      concurrency: 2,
    } as const).toExtend<AccountDecl>();
    // GCP's options are optional, so a 0.2.x declaration still fits.
    expectTypeOf({
      id: "g",
      provider: "gcp",
      gcp: { network: "n" },
    } as const).toExtend<AccountDecl>();
    expectTypeOf({
      id: "h",
      provider: "hetzner",
    } as const).toExtend<AccountDecl>();
    // A hand-built adapter's context needs no account.
    expectTypeOf({
      credentials: { token: "t" },
      fetch,
      now: 0,
      warn: (_: string) => {},
    }).toExtend<AdapterContext>();
    expectTypeOf<
      Infer<typeof vCatalogLocation>
    >().toEqualTypeOf<CatalogLocation>();
    expectTypeOf<Infer<typeof vCatalogType>>().toEqualTypeOf<CatalogType>();
  });
});

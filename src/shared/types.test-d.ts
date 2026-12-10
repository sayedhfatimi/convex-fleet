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
import type {
  AdapterContext,
  CatalogLocation,
  CatalogType,
  FleetAdapter,
} from "../providers/types.js";
import type {
  Capabilities,
  Cost,
  FleetConfig,
  FleetEvent,
  FleetOptions,
  IdCarrier,
  ProviderCredentials,
  ResourceInfo,
  ResourceKind,
  ResourceStatus,
} from "./types.js";
import {
  bootScriptArgs,
  credentialsArgs,
  onEventArgs,
  type vCatalogLocation,
  type vCatalogType,
  type vCost,
  type vFleetConfig,
  type vFleetEvent,
  type vResourceInfo,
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

  test("IdCarrier has no `inline` (Linode keys go inline with carrier `none`)", () => {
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
        "create" | "read" | "delete" | "list" | "catalog" | "quota" | "price"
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
      return `#!/bin/sh\ncurl -X POST ${args.bootedUrl}\n`;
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

  type Internal = FilterApi<
    ApiFromModules<{
      fleet: {
        credentials: typeof credentials;
        credentialsAction: typeof credentialsAction;
        bootScript: typeof bootScript;
        onEvent: typeof onEvent;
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
  });

  test("credentials are a query or an action, never both", () => {
    expectTypeOf<{
      query: Fleet["credentials"];
      action: Fleet["credentialsAction"];
    }>().not.toExtend<FleetOptions["credentials"]>();
  });
});

describe("validators mirror the types", () => {
  test("each validator infers its type exactly", () => {
    expectTypeOf<Infer<typeof vFleetEvent>>().toEqualTypeOf<FleetEvent>();
    expectTypeOf<Infer<typeof vResourceInfo>>().toEqualTypeOf<ResourceInfo>();
    expectTypeOf<Infer<typeof vCost>>().toEqualTypeOf<Cost>();
    expectTypeOf<Infer<typeof vFleetConfig>>().toEqualTypeOf<FleetConfig>();
    expectTypeOf<
      Infer<typeof vCatalogLocation>
    >().toEqualTypeOf<CatalogLocation>();
    expectTypeOf<Infer<typeof vCatalogType>>().toEqualTypeOf<CatalogType>();
  });
});

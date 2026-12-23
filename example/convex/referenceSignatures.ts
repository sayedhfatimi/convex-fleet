import type { FunctionReference, PublicHttpAction } from "convex/server";
import type {
  AccountStatus,
  AdoptInput,
  AdoptReport,
  Availability,
  BootScriptArgs,
  Capabilities,
  CatalogQuery,
  CatalogView,
  CreateReservedIpInput,
  CreateServerInput,
  CredentialsArgs,
  Fleet,
  FleetOptions,
  ListInput,
  ListResult,
  OnEventArgs,
  ProviderCredentials,
  ProviderName,
  QueryOrAction,
  RefreshOutcome,
  ResourceInfo,
  SnapshotInput,
  SweepReport,
  UsageCursor,
  UsagePage,
  UsageQuery,
  UsageReport,
} from "../../src/client/index.js";
import type { ComponentApi } from "../../src/component/_generated/component.js";
import type { ActionCtx, MutationCtx, QueryCtx } from "./_generated/server";
import type { Equals, Expect, FLEET_MEMBERS } from "./referenceNames";

/**
 * The documented signatures. Each member is copied verbatim into
 * `docs/reference/`, and the assertions at the bottom make `tsc` fail when a
 * member drifts from the real `Fleet` class. This file holds only types, no
 * Convex functions.
 */

// biome-ignore format: documented signatures are copied verbatim into docs/reference
interface FleetMethods {
  createServer(ctx: MutationCtx | ActionCtx, input: CreateServerInput): Promise<string>;
  delete(ctx: MutationCtx | ActionCtx, id: string): Promise<void>;
  power(ctx: MutationCtx | ActionCtx, id: string, action: "on" | "off" | "reboot"): Promise<void>;
  createReservedIp(ctx: MutationCtx | ActionCtx, input: CreateReservedIpInput): Promise<string>;
  snapshot(ctx: MutationCtx | ActionCtx, input: SnapshotInput): Promise<string>;
  copy(ctx: MutationCtx | ActionCtx, input: { image: string; location: string }): Promise<string>;
  get(ctx: QueryCtx | MutationCtx | ActionCtx, id: string): Promise<ResourceInfo | null>;
  list(ctx: QueryCtx | MutationCtx | ActionCtx, input: ListInput): Promise<ListResult>;
  refresh(ctx: MutationCtx | ActionCtx, id: string): Promise<RefreshOutcome>;
  usage(ctx: ActionCtx, input: UsageQuery): Promise<UsageReport>;
  usagePage(ctx: QueryCtx | MutationCtx | ActionCtx, input: UsageQuery & { cursor?: UsageCursor }): Promise<UsagePage>;
  bootedHandler(): PublicHttpAction;
  tick(ctx: MutationCtx | ActionCtx): Promise<void>;
  sweep(ctx: MutationCtx | ActionCtx): Promise<string[]>;
  sweepReport(ctx: QueryCtx | MutationCtx | ActionCtx, runId: string): Promise<SweepReport | null>;
  adopt(ctx: MutationCtx | ActionCtx, input: AdoptInput): Promise<string>;
  adoptReport(ctx: QueryCtx | MutationCtx | ActionCtx, runId: string): Promise<AdoptReport | null>;
  protect(ctx: MutationCtx | ActionCtx, id: string): Promise<void>;
  unprotect(ctx: MutationCtx | ActionCtx, id: string): Promise<void>;
  syncCatalog(ctx: MutationCtx | ActionCtx): Promise<void>;
  catalog(ctx: QueryCtx | MutationCtx | ActionCtx, input?: CatalogQuery): Promise<CatalogView>;
  availability(ctx: QueryCtx | MutationCtx | ActionCtx, input: { region: string }): Promise<Availability>;
  accounts(ctx: QueryCtx | MutationCtx | ActionCtx): Promise<AccountStatus[]>;
  capabilities(provider: ProviderName): Capabilities;
}

// biome-ignore format: documented signatures are copied verbatim into docs/reference
interface FleetConstructor {
  new (component: ComponentApi, options: FleetOptions): Fleet;
}

// biome-ignore format: documented signatures are copied verbatim into docs/reference
interface HookOptions {
  credentials: QueryOrAction<CredentialsArgs, ProviderCredentials | null>;
  bootScript?: QueryOrAction<BootScriptArgs, string>;
  onEvent?: FunctionReference<"mutation", "internal", OnEventArgs, null>;
}

type Rest<F> = F extends (ctx: never, ...rest: infer R) => unknown ? R : never;
type Ret<F> = F extends (...args: never[]) => infer R ? R : never;
type HasCtx<F> = Parameters<
  F extends (...a: never[]) => unknown ? F : never
>[0];

/** Parameters after `ctx` and the return type match `Actual[K]`; each documented ctx kind is accepted. */
type Matches<Doc, Actual> = {
  [K in keyof Doc & keyof Actual]: Equals<
    Rest<Doc[K]>,
    Rest<Actual[K]>
  > extends true
    ? Equals<Ret<Doc[K]>, Ret<Actual[K]>> extends true
      ? HasCtx<Doc[K]> extends HasCtx<Actual[K]>
        ? true
        : false
      : false
    : false;
};
type AllTrue<T> = T[keyof T] extends true ? true : false;

export type _fleetKeys = Expect<
  Equals<
    keyof FleetMethods,
    Exclude<(typeof FLEET_MEMBERS)[number], "component" | "options">
  >
>;
export type _fleet = Expect<AllTrue<Matches<FleetMethods, Fleet>>>;
export type _constructor = Expect<
  Equals<
    ConstructorParameters<FleetConstructor>,
    ConstructorParameters<typeof Fleet>
  >
>;
export type _hookOptions = Expect<
  Equals<
    HookOptions,
    Pick<FleetOptions, "credentials" | "bootScript" | "onEvent">
  >
>;

import type { ErrorClass, ProviderHttpError } from "../shared/classify.js";
import type { Carrier } from "../shared/tokens.js";
import type {
  AccountDecl,
  Capabilities,
  FirewallRule,
  ProviderCredentials,
  ProviderName,
} from "../shared/types.js";

export type {
  Capabilities,
  Carrier,
  ErrorClass,
  FirewallRule,
  ProviderCredentials,
  ProviderHttpError,
  ProviderName,
};

/** What every adapter method receives first. */
export type AdapterContext = {
  /** For this call only; never stored or logged. */
  credentials: ProviderCredentials;
  fetch: typeof fetch;
  now: number;
  /** Overrides the provider's API base URL (tests). */
  endpoint?: string;
  /**
   * The account's declaration, where the config still declares it
   * (provider options such as `gcp`); absent for an account the config no
   * longer declares.
   */
  account?: AccountDecl;
  warn(message: string): void;
};

/** One page of a provider listing; `cursor` is absent on the last page. */
export type Page<T> = { items: T[]; cursor?: string };

/** A listing's scope: one location where the provider is regional, and the next page. */
export type ListFilter = { location?: string; cursor?: string };

// ---------------------------------------------------------------------------
// Provider-side shapes. `carrier` is what the resource carries in the place
// its adapter declares, parsed exactly, or `null`. `createdAt` is the
// provider's creation time (ms), where it gives one. `labels` and `tags` are
// the resource's raw labels or tags as `get` and `list` read them (adoption
// matches on them): `labels` where the provider's are key/value, `tags`
// where they are bare strings.
// ---------------------------------------------------------------------------

/** A resource's raw labels or tags, as the provider lists them. */
export type RawLabels = {
  labels?: Record<string, string>;
  tags?: string[];
};

export type ServerState = "pending" | "running" | "off" | "deleting" | "other";

export type ProviderServer = RawLabels & {
  providerId: string;
  name: string;
  location: string;
  serverType: string;
  state: ServerState;
  ipv4?: string;
  ipv6?: string;
  carrier: Carrier | null;
  createdAt?: number;
};

export type ProviderReservedIp = RawLabels & {
  providerId: string;
  ip: string;
  location: string;
  /** The server it is attached to, if any. */
  serverId?: string;
  carrier: Carrier | null;
  createdAt?: number;
};

export type ProviderFirewall = RawLabels & {
  providerId: string;
  name: string;
  /** Where the provider scopes firewalls to a location. */
  location?: string;
  carrier: Carrier | null;
  createdAt?: number;
};

export type ProviderSshKey = RawLabels & {
  providerId: string;
  name: string;
  /** Where the provider scopes keys to a location. */
  location?: string;
  fingerprint?: string;
  carrier: Carrier | null;
  createdAt?: number;
};

export type ImageState = "pending" | "available" | "other";

export type ProviderImage = RawLabels & {
  providerId: string;
  name: string;
  /** Where the provider makes images regional. */
  location?: string;
  /**
   * Every location the image is held in, where one image id spans several
   * (`images.copy: "sameObject"`).
   */
  locations?: string[];
  state: ImageState;
  carrier: Carrier | null;
  createdAt?: number;
};

// ---------------------------------------------------------------------------
// Inputs. Each create gets the fleet id and the row's token, and puts them
// in the place its adapter declares for the kind.
// ---------------------------------------------------------------------------

export type CreateServerInput = {
  /** The app's name; the adapter appends the carrier where names carry it. */
  name: string;
  location: string;
  serverType: string;
  /** A provider image id (a base image already resolved, or a snapshot). */
  image: string;
  /** Rendered, not yet encoded; the adapter encodes and size-checks it. */
  bootScript?: string;
  /** Bound at create where `reservedIps.attach` is `atCreate`. */
  reservedIp?: ProviderReservedIp;
  firewallIds: string[];
  /** Key objects by provider id, and key texts where keys go inline. */
  sshKeys: { providerIds: string[]; inline: string[] };
  fleetId: string;
  token: string;
};

export type CreateReservedIpInput = {
  name: string;
  location: string;
  fleetId: string;
  token: string;
};

export type CreateFirewallInput = {
  name: string;
  /** Where the provider scopes firewalls to a location. */
  location?: string;
  inbound: FirewallRule[];
  outbound?: FirewallRule[];
  fleetId: string;
  token: string;
};

export type FirewallRules = {
  inbound: FirewallRule[];
  outbound?: FirewallRule[];
};

export type CreateSshKeyInput = {
  name: string;
  publicKey: string;
  /** Where the provider scopes keys to a location. */
  location?: string;
  fleetId: string;
  token: string;
};

export type SnapshotInput = {
  serverId: string;
  name: string;
  location: string;
  /** Ask for no reboot where `images.snapshotReboots`. */
  noReboot?: boolean;
  fleetId: string;
  token: string;
};

export type CopyImageInput = {
  imageId: string;
  name: string;
  from: string;
  to: string;
  fleetId: string;
  token: string;
};

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/** A location, with tidied metadata, and whether it accepts a boot script. */
export type CatalogLocation = {
  code: string;
  city?: string;
  country?: string;
  continent?: string;
  lat?: number;
  lon?: number;
  bootScript: boolean;
};

/**
 * A server type with its prices per location, as decimal strings in
 * `currency`. `available: null` is unknown stock, never "available".
 */
export type CatalogType = {
  type: string;
  cpus: number;
  memoryMb: number;
  diskGb?: number;
  arch: "x86" | "arm";
  family?: string;
  deprecation?: { announced: number; unavailableAfter: number };
  locations: {
    code: string;
    available: boolean | null;
    /** Net (pre-tax), a decimal string, on every provider. */
    hourly?: string;
    monthly?: string;
    /** Gross (tax-inclusive, as billed), where the provider reports it. */
    gross?: { hourly?: string; monthly?: string };
    /** This location's own deprecation, raw. */
    deprecation?: { announced: number; unavailableAfter: number };
  }[];
  currency: string;
  pricesComplete: boolean;
};

/** The account's catalog scope; `types` entries may end in `*`. */
export type CatalogFilter = { types?: string[]; locations?: string[] };

export type CatalogQuota = { name: string; limit: number; used?: number };

// ---------------------------------------------------------------------------
// The adapter
// ---------------------------------------------------------------------------

/**
 * One provider. The servers and catalog core is required; everything else
 * is present only where the provider can do it, never stubbed. `location`
 * arguments matter where the provider is regional.
 */
export interface FleetAdapter {
  provider: ProviderName;
  capabilities: Capabilities;
  classify(e: ProviderHttpError): ErrorClass;

  servers: {
    create(ctx: AdapterContext, i: CreateServerInput): Promise<ProviderServer>;
    get(
      ctx: AdapterContext,
      id: string,
      location?: string,
    ): Promise<ProviderServer | null>;
    list(ctx: AdapterContext, f: ListFilter): Promise<Page<ProviderServer>>;
    findByToken(
      ctx: AdapterContext,
      token: string,
      location?: string,
    ): Promise<ProviderServer | null>;
    delete(ctx: AdapterContext, id: string, location?: string): Promise<void>;
    power?(
      ctx: AdapterContext,
      id: string,
      action: "on" | "off" | "reboot",
      location?: string,
    ): Promise<void>;
    /** Puts the carrier on an existing server in place (adoption). */
    setCarrier?(
      ctx: AdapterContext,
      id: string,
      fleetId: string,
      token: string,
      location?: string,
    ): Promise<void>;
  };

  reservedIps?: {
    create(
      ctx: AdapterContext,
      i: CreateReservedIpInput,
    ): Promise<ProviderReservedIp>;
    get(
      ctx: AdapterContext,
      id: string,
      location?: string,
    ): Promise<ProviderReservedIp | null>;
    list(ctx: AdapterContext, f: ListFilter): Promise<Page<ProviderReservedIp>>;
    findByToken(
      ctx: AdapterContext,
      token: string,
      location?: string,
    ): Promise<ProviderReservedIp | null>;
    delete(ctx: AdapterContext, id: string, location?: string): Promise<void>;
    /** Where `attach` is `afterReady`. */
    attach?(
      ctx: AdapterContext,
      id: string,
      serverId: string,
      location?: string,
    ): Promise<void>;
    detach?(ctx: AdapterContext, id: string, location?: string): Promise<void>;
    setCarrier?(
      ctx: AdapterContext,
      id: string,
      fleetId: string,
      token: string,
      location?: string,
    ): Promise<void>;
    /**
     * Where an address binds anywhere in a region rather than at one
     * location (GCP: a zone's region): the region a reserved IP at
     * `location` can be bound in, or `null` for a location the adapter
     * doesn't recognise. A reserved IP then pins a create to any location
     * of its region, and a region create pinned to it fails over within
     * that region. Absent, the pin is the IP's exact location.
     */
    regionOf?(location: string): string | null;
  };

  firewalls?: {
    create(
      ctx: AdapterContext,
      i: CreateFirewallInput,
    ): Promise<ProviderFirewall>;
    update(
      ctx: AdapterContext,
      id: string,
      rules: FirewallRules,
      location?: string,
    ): Promise<void>;
    attach(
      ctx: AdapterContext,
      id: string,
      serverId: string,
      location?: string,
    ): Promise<void>;
    detach(
      ctx: AdapterContext,
      id: string,
      serverId: string,
      location?: string,
    ): Promise<void>;
    get(
      ctx: AdapterContext,
      id: string,
      location?: string,
    ): Promise<ProviderFirewall | null>;
    list(ctx: AdapterContext, f: ListFilter): Promise<Page<ProviderFirewall>>;
    findByToken(
      ctx: AdapterContext,
      token: string,
      location?: string,
    ): Promise<ProviderFirewall | null>;
    delete(ctx: AdapterContext, id: string, location?: string): Promise<void>;
    /** Puts the carrier on an existing firewall in place (adoption). */
    setCarrier?(
      ctx: AdapterContext,
      id: string,
      fleetId: string,
      token: string,
      location?: string,
    ): Promise<void>;
  };

  sshKeys?: {
    create(ctx: AdapterContext, i: CreateSshKeyInput): Promise<ProviderSshKey>;
    get(
      ctx: AdapterContext,
      id: string,
      location?: string,
    ): Promise<ProviderSshKey | null>;
    list(ctx: AdapterContext, f: ListFilter): Promise<Page<ProviderSshKey>>;
    findByToken(
      ctx: AdapterContext,
      token: string,
      location?: string,
    ): Promise<ProviderSshKey | null>;
    delete(ctx: AdapterContext, id: string, location?: string): Promise<void>;
    /** Puts the carrier on an existing key in place (adoption). */
    setCarrier?(
      ctx: AdapterContext,
      id: string,
      fleetId: string,
      token: string,
      location?: string,
    ): Promise<void>;
  };

  images?: {
    snapshot(ctx: AdapterContext, i: SnapshotInput): Promise<ProviderImage>;
    /** Where `images.copy` is `newObject` or `sameObject`. */
    copy?(ctx: AdapterContext, i: CopyImageInput): Promise<ProviderImage>;
    get(
      ctx: AdapterContext,
      id: string,
      location?: string,
    ): Promise<ProviderImage | null>;
    list(ctx: AdapterContext, f: ListFilter): Promise<Page<ProviderImage>>;
    findByToken(
      ctx: AdapterContext,
      token: string,
      location?: string,
    ): Promise<ProviderImage | null>;
    delete(ctx: AdapterContext, id: string, location?: string): Promise<void>;
    /** Puts the carrier on an existing image in place (adoption). */
    setCarrier?(
      ctx: AdapterContext,
      id: string,
      fleetId: string,
      token: string,
      location?: string,
    ): Promise<void>;
    /** The provider image id of a public base image reference in a location. */
    resolveBase(
      ctx: AdapterContext,
      ref: string,
      location: string,
    ): Promise<string>;
  };

  catalog: {
    locations(ctx: AdapterContext): Promise<CatalogLocation[]>;
    types(ctx: AdapterContext, filter: CatalogFilter): Promise<CatalogType[]>;
    /** Where `capabilities.quotas`. */
    quotas?(ctx: AdapterContext, location?: string): Promise<CatalogQuota[]>;
    /**
     * Limits that apply at one location, for a provider that also has
     * account-wide ones and doesn't list per location (GCP: a zone's region
     * quotas). Read once per candidate and catalog location, beside the
     * account-wide `quotas`; ignored where the provider lists per location.
     */
    locationQuotas?(
      ctx: AdapterContext,
      location: string,
    ): Promise<CatalogQuota[]>;
  };
}

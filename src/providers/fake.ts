import { encodeBootScript } from "../shared/bootScript.js";
import {
  classifyByCode,
  type ErrorClass,
  ProviderCallError,
  type ProviderHttpError,
} from "../shared/classify.js";
import {
  type Carrier,
  carrierFromLabels,
  carrierFromTags,
  carrierToken,
  fleetTag,
  LABEL_FLEET,
  LABEL_TOKEN,
  nameWithCarrier,
  parseCarrier,
  stripCarrier,
  TAG_FLEET_PREFIX,
  TAG_TOKEN_PREFIX,
  tokenTag,
} from "../shared/tokens.js";
import {
  type Capabilities,
  FleetError,
  type ProviderName,
  type ResourceKind,
} from "../shared/types.js";
import { vProviderName } from "../shared/validators.js";
import { KIND_GROUP } from "./guard.js";
import type {
  AdapterContext,
  CatalogFilter,
  CatalogLocation,
  CatalogQuota,
  CatalogType,
  FirewallRule,
  FleetAdapter,
  ListFilter,
  Page,
  ProviderFirewall,
  ProviderImage,
  ProviderReservedIp,
  ProviderServer,
  ProviderSshKey,
} from "./types.js";

/**
 * A scriptable in-memory provider for component tests. It behaves like a
 * real adapter: it puts the carrier where its capabilities declare it, so
 * `findByToken` works the same way; it refuses what a provider physically
 * cannot do (an unknown location, a type not offered there, out of stock,
 * over quota, a reserved IP or a regional image in another location) with
 * provider errors its `classify` knows; and it refuses what the adapter does
 * not declare with `CAPABILITY` before any call. It deletes whatever it is
 * asked to: the fleet check belongs to the caller (`deleteOwned`).
 */

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

type Described = { description?: string };

export type FakeServer = ProviderServer &
  Described & {
    image: string;
    /** The boot script as sent: encoded the declared way. */
    userData?: string;
    firewallIds: string[];
    sshKeyIds: string[];
    inlineKeys: string[];
  };
export type FakeReservedIp = ProviderReservedIp & Described & { name: string };
export type FakeFirewall = ProviderFirewall &
  Described & {
    inbound: FirewallRule[];
    outbound?: FirewallRule[];
    serverIds: string[];
  };
export type FakeSshKey = ProviderSshKey & Described & { publicKey: string };
export type FakeImage = ProviderImage & Described & { sourceServerId?: string };

/** What the fake keeps per kind; `resources(kind)` returns copies. */
export type FakeResources = {
  server: FakeServer;
  reservedIp: FakeReservedIp;
  firewall: FakeFirewall;
  sshKey: FakeSshKey;
  image: FakeImage;
};

/** What the adapter methods return per kind. */
type Views = {
  server: ProviderServer;
  reservedIp: ProviderReservedIp;
  firewall: ProviderFirewall;
  sshKey: ProviderSshKey;
  image: ProviderImage;
};

/** The fake's own fields, never returned by an adapter method. */
const EXTRA: { [K in ResourceKind]: readonly string[] } = {
  server: [
    "description",
    "image",
    "userData",
    "firewallIds",
    "sshKeyIds",
    "inlineKeys",
  ],
  reservedIp: ["name", "description"],
  firewall: ["description", "inbound", "outbound", "serverIds"],
  sshKey: ["description", "publicKey"],
  image: ["description", "sourceServerId"],
};

/**
 * A resource for `seed`: any fields, plus the carrier to put in the declared
 * place (`null` or absent: none; another fleet's, for FOREIGN tests).
 */
export type FakeSeed<K extends ResourceKind> = Partial<
  Omit<FakeResources[K], "providerId" | "carrier">
> & { carrier?: Carrier | null };

// ---------------------------------------------------------------------------
// Methods, calls and errors
// ---------------------------------------------------------------------------

type Group = (typeof KIND_GROUP)[ResourceKind];
type CommonOp = "get" | "list" | "findByToken" | "delete" | "setCarrier";

/** Every adapter method, by dotted name, as `fail`, `loseResponse` and `calls` name them. */
export type FakeMethod =
  | `${Group}.${CommonOp}`
  | "servers.create"
  | "servers.power"
  | "reservedIps.create"
  | "reservedIps.attach"
  | "reservedIps.detach"
  | "firewalls.create"
  | "firewalls.update"
  | "firewalls.attach"
  | "firewalls.detach"
  | "sshKeys.create"
  | "images.snapshot"
  | "images.copy"
  | "images.resolveBase"
  | "catalog.locations"
  | "catalog.types"
  | "catalog.quotas";

/** A call that reached the fake provider: its method and arguments (without the context), copied. */
export type FakeCall = { method: FakeMethod; args: unknown[] };

/**
 * The fake's provider errors, for `fail` and for assertions. Its `classify`
 * reads the code before the status (as real adapters do): `quota` is a 403
 * that is not `credentials`, `capacity` a 503 that is not `transient`.
 */
export const FAKE_ERRORS = {
  capacity: {
    status: 503,
    code: "capacity_unavailable",
    message: "no capacity for this server type in this location",
  },
  quota: {
    status: 403,
    code: "quota_exceeded",
    message: "the account's limit is reached",
  },
  busy: {
    status: 423,
    code: "locked",
    message: "the resource is locked by another action",
  },
  notFound: { status: 404, code: "not_found", message: "no such resource" },
  invalid: {
    status: 422,
    code: "invalid_input",
    message: "the request is invalid",
  },
  rateLimited: {
    status: 429,
    code: "rate_limited",
    message: "too many requests",
    retryAfter: 1,
  },
  credentials: {
    status: 401,
    code: "unauthorized",
    message: "the token is invalid",
  },
  transient: {
    status: 503,
    code: "unavailable",
    message: "the service is unavailable",
  },
  /** What `loseResponse` throws: the request went out, no reply came back. */
  lost: { status: 0, message: "the connection closed before the reply" },
} as const satisfies Record<string, ProviderHttpError>;

const CODE_CLASS: Record<string, ErrorClass> = {
  capacity_unavailable: "capacity",
  quota_exceeded: "quota",
  locked: "busy",
};

function refuse(base: ProviderHttpError, message: string): ProviderCallError {
  return new ProviderCallError({ ...base, message });
}

function capability(name: string): FleetError {
  return new FleetError(
    "CAPABILITY",
    `this adapter does not declare ${name}`,
    name,
  );
}

// ---------------------------------------------------------------------------
// Capabilities and catalog
// ---------------------------------------------------------------------------

/**
 * `Partial<Capabilities>`, with `carriers` and `failover` partial too, and
 * `firewalls`' `denyAllOutbound` optional: absent, it is the `outbound`
 * given.
 */
export type FakeCapabilities = Partial<
  Omit<Capabilities, "carriers" | "failover" | "firewalls">
> & {
  firewalls?:
    | false
    | (Omit<Exclude<Capabilities["firewalls"], false>, "denyAllOutbound"> & {
        denyAllOutbound?: boolean;
      });
  carriers?: Partial<Capabilities["carriers"]>;
  failover?: Partial<Capabilities["failover"]>;
};

/** Everything declared: every kind, carried in labels, failover proven. */
export const FAKE_CAPABILITIES: Capabilities = {
  reservedIps: { attach: "afterReady", pinsLocation: true },
  scope: { firewall: "account", sshKey: "account" },
  firewalls: { attach: "atCreate", outbound: true, denyAllOutbound: true },
  sshKeys: "object",
  images: { regional: false, copy: "newObject", snapshotReboots: false },
  power: true,
  stock: true,
  quotas: true,
  prices: "complete",
  bootScript: { encoding: "base64", maxBytes: 32_768, gate: "none" },
  carriers: {
    server: "labels",
    reservedIp: "labels",
    firewall: "labels",
    sshKey: "labels",
    image: "labels",
  },
  failover: { capacity: true, quota: true },
};

/** Three locations; `loc-c` takes no boot script (where the gate applies). */
export const FAKE_LOCATIONS: CatalogLocation[] = [
  {
    code: "loc-a",
    city: "Alpha",
    country: "AA",
    continent: "EU",
    bootScript: true,
  },
  {
    code: "loc-b",
    city: "Beta",
    country: "BB",
    continent: "NA",
    bootScript: true,
  },
  {
    code: "loc-c",
    city: "Gamma",
    country: "CC",
    continent: "AS",
    bootScript: false,
  },
];

function fakeTypes(stock: boolean | null): CatalogType[] {
  const at = (codes: string[], hourly: string, monthly: string) =>
    codes.map((code) => ({ code, available: stock, hourly, monthly }));
  return [
    {
      type: "small",
      cpus: 2,
      memoryMb: 2048,
      diskGb: 40,
      arch: "x86",
      family: "shared",
      locations: at(["loc-a", "loc-b", "loc-c"], "0.0080", "5.00"),
      currency: "EUR",
      pricesComplete: true,
    },
    {
      type: "large",
      cpus: 8,
      memoryMb: 16_384,
      diskGb: 160,
      arch: "x86",
      family: "dedicated",
      locations: at(["loc-a", "loc-b"], "0.0320", "20.00"),
      currency: "EUR",
      pricesComplete: true,
    },
    {
      type: "arm-small",
      cpus: 2,
      memoryMb: 4096,
      diskGb: 40,
      arch: "arm",
      family: "shared",
      locations: at(["loc-a"], "0.0070", "4.50"),
      currency: "EUR",
      pricesComplete: true,
    },
  ];
}

const matchesType = (type: string, patterns: string[]) =>
  patterns.some((p) =>
    p.endsWith("*") ? type.startsWith(p.slice(0, -1)) : type === p,
  );

// ---------------------------------------------------------------------------
// The fake
// ---------------------------------------------------------------------------

export type FakeAdapterOptions = {
  /** The provider it stands in for; defaults to the first provider name. */
  provider?: ProviderName;
  capabilities?: FakeCapabilities;
  /** Replaces the default catalog (`FAKE_LOCATIONS`, three types). */
  catalog?: { locations?: CatalogLocation[]; types?: CatalogType[] };
  /** Items per `list` page; default 50. */
  pageSize?: number;
  /** Called with each call as it reaches the fake, before it takes effect. */
  onCall?: (call: FakeCall) => void | Promise<void>;
};

export type FakeAdapter = FleetAdapter & {
  /** Every call that reached the fake, in order (not those refused adapter-side). */
  calls: FakeCall[];
  /** Called with each call before it takes effect; settable. */
  onCall?: (call: FakeCall) => void | Promise<void>;
  /** The next `times` calls of `method` reach the fake, then throw `error` without effect. */
  fail(method: FakeMethod, times: number, error: ProviderHttpError): void;
  /** The next call of `method` takes effect, then throws a status-0 (transient) error. */
  loseResponse(method: FakeMethod): void;
  /** The catalog's stock for a type in a location; `false` also refuses creates there on capacity. */
  setStock(location: string, type: string, available: boolean | null): void;
  setPrice(
    location: string,
    type: string,
    price: { hourly?: string; monthly?: string },
  ): void;
  /** An account limit; `"servers"` is enforced on create (quota). `null` removes it. */
  setQuota(name: string, limit: number | null): void;
  /** Deprecates a type, everywhere or at one location; `null` lifts it. */
  setDeprecation(
    type: string,
    deprecation: { announced: number; unavailableAfter: number } | null,
    location?: string,
  ): void;
  /** Stops offering a type at one location, or everywhere (creates there are then refused). */
  withdraw(type: string, location?: string): void;
  /** Puts a resource in place directly, with no call: any carrier, any `createdAt`. */
  seed<K extends ResourceKind>(kind: K, s?: FakeSeed<K>): FakeResources[K];
  /** Changes a resource in place (its `state`, say), with no call. */
  update<K extends ResourceKind>(
    kind: K,
    providerId: string,
    patch: Partial<Omit<FakeResources[K], "providerId" | "carrier">>,
  ): void;
  /** Copies of every resource of a kind, with the fake's own fields. */
  resources<K extends ResourceKind>(kind: K): FakeResources[K][];
};

/** One independent fake per call: no state is shared between fakes. */
export function createFakeAdapter(opts: FakeAdapterOptions = {}): FakeAdapter {
  const o = opts.capabilities ?? {};
  // Cloned: a test that changes one fake's capabilities changes no other.
  const caps: Capabilities = structuredClone({
    ...FAKE_CAPABILITIES,
    ...o,
    firewalls:
      o.firewalls === undefined
        ? FAKE_CAPABILITIES.firewalls
        : o.firewalls && {
            ...o.firewalls,
            denyAllOutbound:
              o.firewalls.denyAllOutbound ?? o.firewalls.outbound,
          },
    carriers: { ...FAKE_CAPABILITIES.carriers, ...o.carriers },
    failover: { ...FAKE_CAPABILITIES.failover, ...o.failover },
  });
  const pageSize = opts.pageSize ?? 50;
  const locations = structuredClone(opts.catalog?.locations ?? FAKE_LOCATIONS);
  const types = structuredClone(
    opts.catalog?.types ?? fakeTypes(caps.stock ? true : null),
  );
  const quotas = new Map<string, number>();
  const failures = new Map<
    FakeMethod,
    { times: number; error: ProviderHttpError }[]
  >();
  const lost = new Map<FakeMethod, number>();
  const store: { [K in ResourceKind]: Map<string, FakeResources[K]> } = {
    server: new Map(),
    reservedIp: new Map(),
    firewall: new Map(),
    sshKey: new Map(),
    image: new Map(),
  };
  let serial = 0;
  const nextId = (prefix: string) => `${prefix}-${++serial}`;
  const PREFIX: Record<ResourceKind, string> = {
    server: "srv",
    reservedIp: "ip",
    firewall: "fw",
    sshKey: "key",
    image: "img",
  };

  // --- carriers ------------------------------------------------------------

  type Raw = {
    name?: string;
    labels?: Record<string, string>;
    tags?: string[];
    description?: string;
  };

  function readCarrier(kind: ResourceKind, r: Raw): Carrier | null {
    switch (caps.carriers[kind]) {
      case "labels":
        return r.labels ? carrierFromLabels(r.labels) : null;
      case "tags":
        return r.tags ? carrierFromTags(r.tags) : null;
      case "name":
        return r.name === undefined ? null : parseCarrier(r.name);
      case "description":
        return r.description === undefined ? null : parseCarrier(r.description);
      case "none":
        return null;
    }
  }

  /** Writes the carrier where `kind` declares it; validates it first. */
  function placeCarrier(
    kind: ResourceKind,
    r: Raw,
    fleetId: string,
    token: string,
  ): void {
    const carrier = caps.carriers[kind];
    if (carrier === "none") return;
    const text = carrierToken(fleetId, token);
    switch (carrier) {
      case "labels":
        r.labels = {
          ...r.labels,
          [LABEL_FLEET]: fleetId,
          [LABEL_TOKEN]: token,
        };
        return;
      case "tags":
        r.tags = [
          ...(r.tags ?? []).filter(
            (t) =>
              !t.startsWith(TAG_FLEET_PREFIX) &&
              !t.startsWith(TAG_TOKEN_PREFIX),
          ),
          fleetTag(fleetId),
          tokenTag(token),
        ];
        return;
      case "name": {
        r.name = nameWithCarrier(stripCarrier(r.name ?? ""), fleetId, token);
        return;
      }
      case "description":
        r.description = text;
        return;
    }
  }

  function refresh<K extends ResourceKind>(kind: K, r: FakeResources[K]): void {
    r.carrier = readCarrier(kind, r);
  }

  // --- reads ---------------------------------------------------------------

  function view<K extends ResourceKind>(
    kind: K,
    r: FakeResources[K],
  ): Views[K] {
    const out: Record<string, unknown> = { ...r };
    for (const key of EXTRA[kind]) delete out[key];
    return out as Views[K];
  }

  const inLocation = (
    r: { location?: string; locations?: string[] },
    location?: string,
  ) =>
    location === undefined ||
    r.location === undefined ||
    (r.locations ?? [r.location]).includes(location);

  function find<K extends ResourceKind>(
    kind: K,
    id: string,
    location?: string,
  ): FakeResources[K] | undefined {
    const r = store[kind].get(id);
    return r && inLocation(r, location) ? r : undefined;
  }

  function mustFind<K extends ResourceKind>(
    kind: K,
    id: string,
    location?: string,
  ): FakeResources[K] {
    const r = find(kind, id, location);
    if (!r) throw refuse(FAKE_ERRORS.notFound, `no ${kind} ${id}`);
    return r;
  }

  function mustLocation(code: string): CatalogLocation {
    const loc = locations.find((l) => l.code === code);
    if (!loc) throw refuse(FAKE_ERRORS.invalid, `unknown location ${code}`);
    return loc;
  }

  function typeAt(location: string, type: string) {
    return types
      .find((t) => t.type === type)
      ?.locations.find((l) => l.code === location);
  }

  // --- the provider boundary -----------------------------------------------

  async function provider<T>(
    method: FakeMethod,
    args: unknown[],
    run: () => T,
  ): Promise<T> {
    const call: FakeCall = { method, args: structuredClone(args) };
    fake.calls.push(call);
    await fake.onCall?.(call);
    const queue = failures.get(method);
    const next = queue?.[0];
    if (queue && next) {
      next.times--;
      if (next.times <= 0) queue.shift();
      throw new ProviderCallError(next.error);
    }
    const result = run();
    const lose = lost.get(method) ?? 0;
    if (lose > 0) {
      lost.set(method, lose - 1);
      throw new ProviderCallError(FAKE_ERRORS.lost);
    }
    return structuredClone(result);
  }

  /** get, list, findByToken, delete and setCarrier: the same for every kind. */
  function common<K extends ResourceKind>(
    kind: K,
    onDelete: (r: FakeResources[K]) => void = () => {},
  ) {
    const g = KIND_GROUP[kind];
    return {
      get: (_ctx: AdapterContext, id: string, location?: string) =>
        provider(`${g}.get`, [id, location], () => {
          const r = find(kind, id, location);
          return r ? view(kind, r) : null;
        }),
      list: (_ctx: AdapterContext, f: ListFilter) =>
        provider(`${g}.list`, [f], (): Page<Views[K]> => {
          const all = [...store[kind].values()].filter((r) =>
            inLocation(r, f.location),
          );
          const start = f.cursor === undefined ? 0 : Number(f.cursor);
          if (!Number.isInteger(start) || start < 0) {
            throw refuse(FAKE_ERRORS.invalid, `bad cursor ${f.cursor}`);
          }
          const end = start + pageSize;
          const items = all.slice(start, end).map((r) => view(kind, r));
          return end < all.length ? { items, cursor: String(end) } : { items };
        }),
      findByToken: (_ctx: AdapterContext, token: string, location?: string) =>
        provider(`${g}.findByToken`, [token, location], () => {
          for (const r of store[kind].values()) {
            if (r.carrier?.token === token && inLocation(r, location)) {
              return view(kind, r);
            }
          }
          return null;
        }),
      delete: (_ctx: AdapterContext, id: string, location?: string) =>
        provider(`${g}.delete`, [id, location], () => {
          const r = mustFind(kind, id, location);
          onDelete(r);
          store[kind].delete(id);
        }),
      setCarrier: async (
        _ctx: AdapterContext,
        id: string,
        fleetId: string,
        token: string,
        location?: string,
      ) => {
        if (caps.carriers[kind] === "none") {
          throw capability(`carriers.${kind}`);
        }
        carrierToken(fleetId, token);
        await provider(
          `${g}.setCarrier`,
          [id, fleetId, token, location],
          () => {
            const r = mustFind(kind, id, location);
            placeCarrier(kind, r, fleetId, token);
            refresh(kind, r);
          },
        );
      },
    };
  }

  // --- servers -------------------------------------------------------------

  const servers: FleetAdapter["servers"] = {
    ...common("server", (s) => {
      for (const ip of store.reservedIp.values()) {
        if (ip.serverId === s.providerId) delete ip.serverId;
      }
      for (const fw of store.firewall.values()) {
        fw.serverIds = fw.serverIds.filter((id) => id !== s.providerId);
      }
    }),
    async create(ctx, i) {
      // Adapter-side: refused before any call.
      const userData =
        i.bootScript === undefined
          ? undefined
          : encodeBootScript(i.bootScript, caps.bootScript);
      if (
        i.reservedIp !== undefined &&
        !(caps.reservedIps && caps.reservedIps.attach === "atCreate")
      ) {
        throw capability("reservedIps.attach atCreate");
      }
      // A selector-tag firewall is named at create too (its tag goes on the server).
      if (
        i.firewallIds.length > 0 &&
        !(caps.firewalls && caps.firewalls.attach !== "afterCreate")
      ) {
        throw capability("firewalls.attach atCreate");
      }
      if (i.sshKeys.providerIds.length > 0 && caps.sshKeys !== "object") {
        throw capability("sshKeys object");
      }
      if (i.sshKeys.inline.length > 0 && caps.sshKeys !== "inline") {
        throw capability("sshKeys inline");
      }
      const r: FakeServer = {
        providerId: "",
        name: i.name,
        location: i.location,
        serverType: i.serverType,
        state: "running",
        carrier: null,
        createdAt: ctx.now,
        image: i.image,
        firewallIds: [...i.firewallIds],
        sshKeyIds: [...i.sshKeys.providerIds],
        inlineKeys: [...i.sshKeys.inline],
        ...(userData === undefined ? {} : { userData }),
      };
      placeCarrier("server", r, i.fleetId, i.token);
      refresh("server", r);

      return provider("servers.create", [i], () => {
        const loc = mustLocation(i.location);
        const offered = typeAt(i.location, i.serverType);
        if (!offered) {
          throw refuse(
            FAKE_ERRORS.invalid,
            `${i.serverType} is not offered in ${i.location}`,
          );
        }
        if (
          userData !== undefined &&
          caps.bootScript.gate === "locationCapability" &&
          !loc.bootScript
        ) {
          throw refuse(
            FAKE_ERRORS.invalid,
            `${i.location} takes no boot script`,
          );
        }
        if (offered.available === false) {
          throw refuse(
            FAKE_ERRORS.capacity,
            `${i.serverType} is out of stock in ${i.location}`,
          );
        }
        const limit = quotas.get("servers");
        if (limit !== undefined && store.server.size >= limit) {
          throw refuse(FAKE_ERRORS.quota, `at most ${limit} servers`);
        }
        const image = store.image.get(i.image);
        if (image && !inLocation(image, i.location)) {
          throw refuse(
            FAKE_ERRORS.invalid,
            `image ${i.image} is in ${image.locations?.join(", ") ?? image.location}`,
          );
        }
        let ip: FakeReservedIp | undefined;
        if (i.reservedIp !== undefined) {
          ip = store.reservedIp.get(i.reservedIp.providerId);
          if (!ip) {
            throw refuse(
              FAKE_ERRORS.invalid,
              `no reserved IP ${i.reservedIp.providerId}`,
            );
          }
          if (ip.location !== i.location) {
            throw refuse(
              FAKE_ERRORS.invalid,
              `reserved IP ${ip.providerId} is in ${ip.location}`,
            );
          }
          if (ip.serverId !== undefined) {
            throw refuse(
              FAKE_ERRORS.invalid,
              `reserved IP ${ip.providerId} is attached to ${ip.serverId}`,
            );
          }
        }
        const firewalls = i.firewallIds.map((id) => {
          const fw = store.firewall.get(id);
          // As Hetzner, AWS and DigitalOcean answer a dead id: not found.
          if (!fw) throw refuse(FAKE_ERRORS.notFound, `no firewall ${id}`);
          if (fw.location !== undefined && fw.location !== i.location) {
            throw refuse(
              FAKE_ERRORS.invalid,
              `firewall ${id} is in ${fw.location}`,
            );
          }
          return fw;
        });
        for (const id of i.sshKeys.providerIds) {
          if (!store.sshKey.has(id)) {
            throw refuse(FAKE_ERRORS.notFound, `no SSH key ${id}`);
          }
        }
        r.providerId = nextId(PREFIX.server);
        r.ipv4 = `203.0.113.${(serial % 254) + 1}`;
        r.ipv6 = `2001:db8::${serial.toString(16)}`;
        store.server.set(r.providerId, r);
        if (ip) ip.serverId = r.providerId;
        for (const fw of firewalls) fw.serverIds.push(r.providerId);
        return view("server", r);
      });
    },
  };
  if (caps.power) {
    servers.power = (_ctx, id, action, location) =>
      provider("servers.power", [id, action, location], () => {
        const r = mustFind("server", id, location);
        r.state = action === "off" ? "off" : "running";
      });
  }

  // --- reserved IPs ----------------------------------------------------------

  let reservedIps: FleetAdapter["reservedIps"];
  if (caps.reservedIps) {
    const group: NonNullable<FleetAdapter["reservedIps"]> = {
      ...common("reservedIp"),
      async create(ctx, i) {
        const r: FakeReservedIp = {
          providerId: "",
          ip: "",
          name: i.name,
          location: i.location,
          carrier: null,
          createdAt: ctx.now,
        };
        placeCarrier("reservedIp", r, i.fleetId, i.token);
        refresh("reservedIp", r);
        return provider("reservedIps.create", [i], () => {
          mustLocation(i.location);
          r.providerId = nextId(PREFIX.reservedIp);
          r.ip = `198.51.100.${(serial % 254) + 1}`;
          store.reservedIp.set(r.providerId, r);
          return view("reservedIp", r);
        });
      },
      detach: (_ctx, id, location) =>
        provider("reservedIps.detach", [id, location], () => {
          delete mustFind("reservedIp", id, location).serverId;
        }),
    };
    if (caps.reservedIps.attach === "afterReady") {
      group.attach = (_ctx, id, serverId, location) =>
        provider("reservedIps.attach", [id, serverId, location], () => {
          const ip = mustFind("reservedIp", id, location);
          const server = mustFind("server", serverId);
          if (server.location !== ip.location) {
            throw refuse(
              FAKE_ERRORS.invalid,
              `reserved IP ${id} is in ${ip.location}, server ${serverId} in ${server.location}`,
            );
          }
          ip.serverId = serverId;
        });
    }
    reservedIps = group;
  }

  // --- firewalls ---------------------------------------------------------------

  /**
   * A declared `outbound` (rules, or `[]`: deny all) where
   * `firewalls.outbound` isn't declared is `CAPABILITY`, as on Vultr, and
   * `[]` where `firewalls.denyAllOutbound` isn't is too, as on Hetzner.
   * Omitted is the provider's default: all outbound allowed.
   */
  const needOutbound = (outbound: FirewallRule[] | undefined) => {
    if (outbound === undefined || !caps.firewalls) return;
    if (
      !caps.firewalls.outbound ||
      (outbound.length === 0 && !caps.firewalls.denyAllOutbound)
    ) {
      throw capability("firewalls.outbound");
    }
  };

  let firewalls: FleetAdapter["firewalls"];
  if (caps.firewalls) {
    firewalls = {
      ...common("firewall", (fw) => {
        for (const s of store.server.values()) {
          s.firewallIds = s.firewallIds.filter((id) => id !== fw.providerId);
        }
      }),
      async create(ctx, i) {
        needOutbound(i.outbound);
        const r: FakeFirewall = {
          providerId: "",
          name: i.name,
          carrier: null,
          createdAt: ctx.now,
          inbound: structuredClone(i.inbound),
          serverIds: [],
          ...(i.location === undefined ? {} : { location: i.location }),
          ...(i.outbound === undefined
            ? {}
            : { outbound: structuredClone(i.outbound) }),
        };
        placeCarrier("firewall", r, i.fleetId, i.token);
        refresh("firewall", r);
        return provider("firewalls.create", [i], () => {
          if (i.location !== undefined) mustLocation(i.location);
          r.providerId = nextId(PREFIX.firewall);
          store.firewall.set(r.providerId, r);
          return view("firewall", r);
        });
      },
      async update(_ctx, id, rules, location) {
        needOutbound(rules.outbound);
        return provider("firewalls.update", [id, rules, location], () => {
          const r = mustFind("firewall", id, location);
          r.inbound = structuredClone(rules.inbound);
          if (rules.outbound === undefined) delete r.outbound;
          else r.outbound = structuredClone(rules.outbound);
        });
      },
      attach: (_ctx, id, serverId, location) =>
        provider("firewalls.attach", [id, serverId, location], () => {
          const fw = mustFind("firewall", id, location);
          const server = mustFind("server", serverId);
          if (fw.location !== undefined && fw.location !== server.location) {
            throw refuse(
              FAKE_ERRORS.invalid,
              `firewall ${id} is in ${fw.location}, server ${serverId} in ${server.location}`,
            );
          }
          if (!fw.serverIds.includes(serverId)) fw.serverIds.push(serverId);
          if (!server.firewallIds.includes(id)) server.firewallIds.push(id);
        }),
      detach: (_ctx, id, serverId, location) =>
        provider("firewalls.detach", [id, serverId, location], () => {
          const fw = mustFind("firewall", id, location);
          fw.serverIds = fw.serverIds.filter((s) => s !== serverId);
          const server = store.server.get(serverId);
          if (server) {
            server.firewallIds = server.firewallIds.filter((f) => f !== id);
          }
        }),
    };
  }

  // --- SSH keys ----------------------------------------------------------------

  let sshKeys: FleetAdapter["sshKeys"];
  if (caps.sshKeys === "object") {
    sshKeys = {
      ...common("sshKey"),
      async create(ctx, i) {
        const r: FakeSshKey = {
          providerId: "",
          name: i.name,
          carrier: null,
          createdAt: ctx.now,
          publicKey: i.publicKey,
          fingerprint: fingerprintOf(i.publicKey),
          ...(i.location === undefined ? {} : { location: i.location }),
        };
        placeCarrier("sshKey", r, i.fleetId, i.token);
        refresh("sshKey", r);
        return provider("sshKeys.create", [i], () => {
          if (i.location !== undefined) mustLocation(i.location);
          r.providerId = nextId(PREFIX.sshKey);
          store.sshKey.set(r.providerId, r);
          return view("sshKey", r);
        });
      },
    };
  }

  // --- images ------------------------------------------------------------------

  let images: FleetAdapter["images"];
  if (caps.images) {
    const regional = caps.images.regional;
    const group: NonNullable<FleetAdapter["images"]> = {
      ...common("image"),
      async snapshot(ctx, i) {
        const r: FakeImage = {
          providerId: "",
          name: i.name,
          state: "available",
          carrier: null,
          createdAt: ctx.now,
          sourceServerId: i.serverId,
          ...(regional ? { location: i.location } : {}),
          ...(regional && caps.images && caps.images.copy === "sameObject"
            ? { locations: [i.location] }
            : {}),
        };
        placeCarrier("image", r, i.fleetId, i.token);
        refresh("image", r);
        return provider("images.snapshot", [i], () => {
          const server = mustFind("server", i.serverId);
          if (server.location !== i.location) {
            throw refuse(
              FAKE_ERRORS.invalid,
              `server ${i.serverId} is in ${server.location}`,
            );
          }
          r.providerId = nextId(PREFIX.image);
          store.image.set(r.providerId, r);
          return view("image", r);
        });
      },
      resolveBase: (_ctx, ref, location) =>
        provider("images.resolveBase", [ref, location], () => {
          mustLocation(location);
          return regional ? `base-${ref}-${location}` : `base-${ref}`;
        }),
    };
    if (caps.images.copy === "sameObject") {
      // A transfer adds a location to the same image: no second record.
      group.copy = (_ctx, i) =>
        provider("images.copy", [i], () => {
          const image = mustFind("image", i.imageId);
          if (!inLocation(image, i.from)) {
            throw refuse(
              FAKE_ERRORS.invalid,
              `image ${i.imageId} is in ${image.locations?.join(", ") ?? image.location}`,
            );
          }
          mustLocation(i.to);
          const held = image.locations ?? [];
          if (!held.includes(i.to)) held.push(i.to);
          image.locations = held;
          return { ...view("image", image), location: i.to };
        });
    } else if (caps.images.copy === "newObject") {
      group.copy = async (ctx, i) => {
        const r: FakeImage = {
          providerId: "",
          name: i.name,
          state: "available",
          carrier: null,
          createdAt: ctx.now,
          ...(regional ? { location: i.to } : {}),
        };
        placeCarrier("image", r, i.fleetId, i.token);
        refresh("image", r);
        return provider("images.copy", [i], () => {
          const source = mustFind("image", i.imageId);
          if (source.location !== undefined && source.location !== i.from) {
            throw refuse(
              FAKE_ERRORS.invalid,
              `image ${i.imageId} is in ${source.location}`,
            );
          }
          mustLocation(i.to);
          if (source.sourceServerId !== undefined) {
            r.sourceServerId = source.sourceServerId;
          }
          r.providerId = nextId(PREFIX.image);
          store.image.set(r.providerId, r);
          return view("image", r);
        });
      };
    }
    images = group;
  }

  // --- catalog -------------------------------------------------------------------

  const catalog: FleetAdapter["catalog"] = {
    locations: () => provider("catalog.locations", [], () => locations),
    types: (_ctx, filter: CatalogFilter) =>
      provider("catalog.types", [filter], () =>
        types
          .filter((t) => !filter.types || matchesType(t.type, filter.types))
          .map((t) => ({
            ...t,
            locations: t.locations.filter(
              (l) => !filter.locations || filter.locations.includes(l.code),
            ),
          }))
          .filter((t) => t.locations.length > 0),
      ),
  };
  if (caps.quotas) {
    catalog.quotas = (_ctx, location) =>
      provider("catalog.quotas", [location], () =>
        [...quotas].map(
          ([name, limit]): CatalogQuota =>
            name === "servers"
              ? { name, limit, used: store.server.size }
              : { name, limit },
        ),
      );
  }

  // --- assembly ------------------------------------------------------------------

  const fake: FakeAdapter = {
    provider: opts.provider ?? vProviderName.members[0].value,
    capabilities: caps,
    classify: (e) => classifyByCode(CODE_CLASS, e),
    servers,
    ...(reservedIps ? { reservedIps } : {}),
    ...(firewalls ? { firewalls } : {}),
    ...(sshKeys ? { sshKeys } : {}),
    ...(images ? { images } : {}),
    catalog,
    calls: [],
    ...(opts.onCall ? { onCall: opts.onCall } : {}),
    fail(method, times, error) {
      if (!Number.isInteger(times) || times < 1) {
        throw new Error(`fail needs a positive count, not ${times}`);
      }
      const queue = failures.get(method) ?? [];
      queue.push({ times, error: { ...error } });
      failures.set(method, queue);
    },
    loseResponse(method) {
      lost.set(method, (lost.get(method) ?? 0) + 1);
    },
    setStock(location, type, available) {
      offeredOrThrow(location, type).available = available;
    },
    setPrice(location, type, price) {
      const at = offeredOrThrow(location, type);
      if (price.hourly !== undefined) at.hourly = price.hourly;
      if (price.monthly !== undefined) at.monthly = price.monthly;
    },
    setQuota(name, limit) {
      if (limit === null) quotas.delete(name);
      else quotas.set(name, limit);
    },
    setDeprecation(type, deprecation, location) {
      const target: { deprecation?: CatalogType["deprecation"] } =
        location === undefined
          ? typeOrThrow(type)
          : offeredOrThrow(location, type);
      if (deprecation === null) delete target.deprecation;
      else target.deprecation = { ...deprecation };
    },
    withdraw(type, location) {
      const t = typeOrThrow(type);
      if (location !== undefined) offeredOrThrow(location, type);
      t.locations = t.locations.filter(
        (l) => location !== undefined && l.code !== location,
      );
      if (t.locations.length === 0) types.splice(types.indexOf(t), 1);
    },
    seed(kind, s = {}) {
      const { carrier, ...fields } = s;
      const r = {
        ...seedDefaults(kind),
        ...fields,
        providerId: nextId(PREFIX[kind]),
        carrier: null,
      } as FakeResources[typeof kind];
      if (carrier) placeCarrier(kind, r, carrier.fleetId, carrier.token);
      refresh(kind, r);
      store[kind].set(r.providerId, r);
      return structuredClone(r);
    },
    update(kind, providerId, patch) {
      const r = store[kind].get(providerId);
      if (!r) throw new Error(`no ${kind} ${providerId} in the fake`);
      Object.assign(r, patch);
      refresh(kind, r);
    },
    resources(kind) {
      return [...store[kind].values()].map((r) => structuredClone(r));
    },
  };

  function typeOrThrow(type: string) {
    const t = types.find((x) => x.type === type);
    if (!t) throw new Error(`the fake's catalog has no ${type}`);
    return t;
  }

  function offeredOrThrow(location: string, type: string) {
    const at = typeAt(location, type);
    if (!at)
      throw new Error(`the fake's catalog has no ${type} in ${location}`);
    return at;
  }

  function seedDefaults(kind: ResourceKind): Record<string, unknown> {
    const location = locations[0]?.code ?? "loc-a";
    const base = { name: "seeded", createdAt: Date.now() };
    switch (kind) {
      case "server":
        return {
          ...base,
          location,
          serverType: types[0]?.type ?? "small",
          state: "running",
          image: "base-os",
          firewallIds: [],
          sshKeyIds: [],
          inlineKeys: [],
        };
      case "reservedIp":
        return { ...base, location, ip: `198.51.100.${(serial % 254) + 1}` };
      case "firewall":
        return { ...base, inbound: [], serverIds: [] };
      case "sshKey":
        return { ...base, publicKey: "ssh-ed25519 AAAAseeded" };
      case "image":
        return {
          ...base,
          state: "available",
          ...(caps.images !== false && caps.images.regional
            ? { location }
            : {}),
        };
    }
  }

  return fake;
}

/** A deterministic stand-in for a key fingerprint (FNV-1a). */
function fingerprintOf(publicKey: string): string {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(publicKey)) {
    h = Math.imul(h ^ b, 0x01000193) >>> 0;
  }
  return `fp:${h.toString(16).padStart(8, "0")}`;
}

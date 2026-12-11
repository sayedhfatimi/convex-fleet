import { v } from "convex/values";
import { hourlyPrices } from "../../../src/providers/aws/pricing.js";
import { ec2 } from "../../../src/providers/aws/query.js";
import { api } from "../../../src/providers/digitalocean/http.js";
import { accessFor } from "../../../src/providers/gcp/auth.js";
import {
  aggregatedPage,
  allPages,
  COMPUTE_BASE,
  compute,
  google,
  lastSegment,
  listPage,
  regionOf,
} from "../../../src/providers/gcp/http.js";
import { call as hetznerCall } from "../../../src/providers/hetzner/http.js";
import { call as linodeCall } from "../../../src/providers/linode/http.js";
import { adapterFor } from "../../../src/providers/registry.js";
import type {
  AdapterContext,
  Carrier,
  ProviderCredentials,
  ProviderName,
} from "../../../src/providers/types.js";
import { call as vultrCall } from "../../../src/providers/vultr/http.js";
import { credentialSecrets } from "../../../src/shared/http.js";
import { scrub } from "../../../src/shared/scrub.js";
import {
  carrierFromLabels,
  GCP_LABEL_KEYS,
  parseCarrier,
} from "../../../src/shared/tokens.js";
import { xmlChildText, xmlItems } from "../../../src/shared/xml.js";
import { internalAction } from "./_generated/server";

/**
 * The live test's own view of each account, straight from the provider
 * through the adapters' listings (read-only): every server, reserved IP,
 * firewall, SSH key and private image, page by page, and on AWS the EBS
 * snapshots and volumes a deregistered AMI or a deleted instance could
 * leave behind, and on GCP the disks, every firewall rule (the `default`
 * network's own among them), snapshots and project metadata keys. It
 * proves an account empty before a provider's run and clean after it. Nothing secret leaves: no tokens, carrier tokens or IP
 * addresses, only ids, names, locations, states and the carrier's fleet id.
 */

const KINDS = [
  "servers",
  "reservedIps",
  "firewalls",
  "sshKeys",
  "images",
] as const;
type Kind = (typeof KINDS)[number];

export const ACCOUNTS: Record<
  string,
  {
    provider: ProviderName;
    locations?: string[];
    /** Per location, the kinds the test user may list there (default: all). */
    kinds?: Record<string, readonly Kind[]>;
  }
> = {
  hetzner: { provider: "hetzner" },
  vultr: { provider: "vultr" },
  linode: { provider: "linode" },
  digitalocean: { provider: "digitalocean" },
  // Production-shared (plan: Plutarc's project): every listing is
  // aggregated, so no locations; the `default` network's
  // `default-allow-{icmp,internal,rdp,ssh}` rules are reported, never touched.
  gcp: { provider: "gcp" },
  // eu-west-1 takes image copies only: the test user may list images and
  // snapshots there, nothing else.
  aws: {
    provider: "aws",
    locations: ["eu-central-1", "eu-west-1"],
    kinds: { "eu-west-1": ["images"] },
  },
};

/** A page cap per listing: a throwaway account never comes near it. */
const MAX_PAGES = 20;

export function credentialsOf(provider: ProviderName): ProviderCredentials {
  const env = (name: string) => {
    const value = process.env[name];
    if (value === undefined || value === "") {
      throw new Error(`${name} is not set on this deployment`);
    }
    return value;
  };
  switch (provider) {
    case "aws":
      return {
        accessKeyId: env("AWS_ACCESS_KEY_ID"),
        secretAccessKey: env("AWS_SECRET_ACCESS_KEY"),
      };
    case "hetzner":
      return { token: env("HETZNER_TOKEN") };
    case "vultr":
      return { token: env("VULTR_TOKEN") };
    case "linode":
      return { token: env("LINODE_TOKEN") };
    case "digitalocean":
      return { token: env("DIGITALOCEAN_TOKEN") };
    case "gcp":
      return { serviceAccountKey: env("GCP_SERVICE_ACCOUNT_KEY") };
  }
}

type Item = {
  providerId: string;
  name?: string;
  location?: string;
  state?: string;
  /** The carrier's fleet id, where the resource carries one. */
  fleetId?: string;
  /** `true` where the carrier names this deployment's fleet. */
  ours: boolean;
  /** Non-secret particulars (GCP firewall rules: direction, priority, …). */
  detail?: Record<string, unknown>;
};

type Listing = {
  kind: string;
  location?: string;
  count: number;
  items: Item[];
  /** A listing the provider refused (scrubbed), instead of items. */
  error?: string;
};

function itemOf(
  raw: {
    providerId: string;
    name?: string;
    location?: string;
    state?: string;
    carrier: Carrier | null;
  },
  fleetId: string,
): Item {
  return {
    providerId: raw.providerId,
    ...(raw.name === undefined ? {} : { name: raw.name }),
    ...(raw.location === undefined ? {} : { location: raw.location }),
    ...(raw.state === undefined ? {} : { state: raw.state }),
    ...(raw.carrier === null ? {} : { fleetId: raw.carrier.fleetId }),
    ours: raw.carrier?.fleetId === fleetId,
  };
}

async function listAll(
  actx: AdapterContext,
  provider: ProviderName,
  kind: Kind,
  location: string | undefined,
  fleetId: string,
): Promise<Item[]> {
  const group = adapterFor(provider)[kind];
  if (group === undefined) return [];
  const items: Item[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < MAX_PAGES; n++) {
    const page = await group.list(actx, {
      ...(location === undefined ? {} : { location }),
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const raw of page.items) {
      const state =
        "state" in raw && typeof raw.state === "string" ? raw.state : undefined;
      const name =
        "name" in raw && typeof raw.name === "string" ? raw.name : undefined;
      items.push(itemOf({ ...raw, name, state }, fleetId));
    }
    cursor = page.cursor;
    if (cursor === undefined) return items;
  }
  throw new Error(`${kind}: more than ${MAX_PAGES} pages`);
}

/** EBS snapshots and volumes this account owns in `region` (AWS only). */
async function awsLeftovers(
  actx: AdapterContext,
  region: string,
): Promise<Listing[]> {
  const out: Listing[] = [];
  const snapshots = await ec2(actx, region, "DescribeSnapshots", [
    ["Owner.1", "self"],
  ]);
  const snapItems = xmlItems(snapshots, "snapshotSet").map((s) => ({
    providerId: xmlChildText(s, "snapshotId") ?? "",
    state: xmlChildText(s, "status"),
    ours: false,
  }));
  out.push({
    kind: "ebsSnapshots",
    location: region,
    count: snapItems.length,
    items: snapItems,
  });
  if (region === "eu-central-1") {
    const volumes = await ec2(actx, region, "DescribeVolumes", []);
    const volItems = xmlItems(volumes, "volumeSet").map((s) => ({
      providerId: xmlChildText(s, "volumeId") ?? "",
      state: xmlChildText(s, "status"),
      ours: false,
    }));
    out.push({
      kind: "ebsVolumes",
      location: region,
      count: volItems.length,
      items: volItems,
    });
  }
  return out;
}

/**
 * Linode's profile SSH keys: the adapter sends keys inline (no key
 * objects), so its listing has none, but the account may hold some.
 */
async function linodeProfileKeys(actx: AdapterContext): Promise<Listing> {
  const reply = await linodeCall<{
    data?: { id?: number; label?: string }[];
    pages?: number;
  }>(actx, "GET", "/profile/sshkeys", { query: { page_size: "500" } });
  if ((reply.pages ?? 1) > 1)
    throw new Error("profile keys: more than one page");
  const items = (reply.data ?? []).map((k) => ({
    providerId: String(k.id ?? ""),
    ...(k.label === undefined ? {} : { name: k.label }),
    ours: false,
  }));
  return { kind: "profileSshKeys", count: items.length, items };
}

/**
 * What a GCP project holds, read through the adapter's own request layer
 * (`compute`, `listPage`, `aggregatedPage`, `allPages`): instances, disks
 * (a boot disk must not outlive its server), addresses (regional and
 * global, every type), firewall rules (each one, the `default` network's
 * `default-allow-*` among them), images (own project only), snapshots, and
 * the project's common instance metadata keys (no project-wide `ssh-keys`
 * may appear). Each item carries its carrier's fleet id where it has one:
 * labels `convex-fleet-fleet`/`convex-fleet-token` (instances, disks,
 * images, snapshots), else the carrier at the end of the name (addresses,
 * and a boot disk named after its instance) or of the description (rules).
 * No IP address leaves, and no metadata value.
 */
export const GCP_KINDS = [
  "instances",
  "disks",
  "addresses",
  "firewallRules",
  "images",
  "snapshots",
  "projectMetadata",
] as const;
type GcpKind = (typeof GCP_KINDS)[number];

/** The kinds the adapter's own listings don't show (`account` adds them). */
const GCP_EXTRA_KINDS: readonly GcpKind[] = [
  "disks",
  "snapshots",
  "projectMetadata",
];

type Raw = Record<string, unknown>;

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : undefined;

function labelsOf(r: Raw): Record<string, string> {
  const l = r.labels;
  if (typeof l !== "object" || l === null) return {};
  return Object.fromEntries(
    Object.entries(l).filter(
      (e): e is [string, string] => typeof e[1] === "string",
    ),
  );
}

/** The names of the resources a `users[]` list links to (instances). */
const usersOf = (r: Raw): (string | undefined)[] =>
  (Array.isArray(r.users) ? r.users : []).map(lastSegment);

function gcpItem(
  r: Raw,
  fleetId: string,
  o: {
    providerId?: string;
    location?: string;
    carrierText?: string;
    detail?: Record<string, unknown>;
  } = {},
): Item {
  const name = str(r.name) ?? "";
  const state = str(r.status);
  const item = itemOf(
    {
      providerId: o.providerId ?? name,
      name,
      ...(o.location === undefined ? {} : { location: o.location }),
      ...(state === undefined ? {} : { state }),
      carrier:
        carrierFromLabels(labelsOf(r), GCP_LABEL_KEYS) ??
        parseCarrier(o.carrierText ?? name),
    },
    fleetId,
  );
  return o.detail === undefined ? item : { ...item, detail: o.detail };
}

async function gcpKind(
  actx: AdapterContext,
  kind: GcpKind,
  fleetId: string,
): Promise<Item[]> {
  const every = (path: string) =>
    allPages<Raw>(actx, MAX_PAGES, (c) => listPage<Raw>(actx, path, c), {
      complete: `GET ${path}`,
    });
  const aggregated = (path: string, key: string) =>
    allPages<Raw>(
      actx,
      MAX_PAGES,
      (c) => aggregatedPage<Raw>(actx, path, key, c),
      { complete: `GET ${path}` },
    );
  switch (kind) {
    case "instances":
      return (await aggregated("aggregated/instances", "instances")).map(
        (r) => {
          const zone = lastSegment(r.zone) ?? "";
          return gcpItem(r, fleetId, {
            providerId: `${zone}/${str(r.name) ?? ""}`,
            location: zone,
            detail: { machineType: lastSegment(r.machineType) },
          });
        },
      );
    case "disks":
      return (await aggregated("aggregated/disks", "disks")).map((r) => {
        const where = lastSegment(r.zone) ?? lastSegment(r.region) ?? "";
        return gcpItem(r, fleetId, {
          providerId: `${where}/${str(r.name) ?? ""}`,
          location: where,
          detail: { users: usersOf(r) },
        });
      });
    case "addresses": {
      const regional = await aggregated("aggregated/addresses", "addresses");
      const global = await every("global/addresses");
      return [...regional, ...global].map((r) => {
        const where = lastSegment(r.region) ?? "global";
        return gcpItem(r, fleetId, {
          providerId: `${where}/${str(r.name) ?? ""}`,
          location: where,
          detail: {
            addressType: r.addressType ?? "EXTERNAL",
            users: usersOf(r),
          },
        });
      });
    }
    case "firewallRules":
      return (await every("global/firewalls")).map((r) =>
        gcpItem(r, fleetId, {
          carrierText: str(r.description) ?? "",
          detail: {
            network: lastSegment(r.network),
            direction: r.direction,
            priority: r.priority,
            targetTags: r.targetTags ?? [],
            sourceRanges: r.sourceRanges ?? [],
            destinationRanges: r.destinationRanges ?? [],
            allowed: r.allowed ?? [],
            denied: r.denied ?? [],
            disabled: r.disabled === true,
            description: r.description ?? "",
          },
        }),
      );
    case "images":
      return (await every("global/images")).map((r) => gcpItem(r, fleetId));
    case "snapshots":
      return (await every("global/snapshots")).map((r) => gcpItem(r, fleetId));
    case "projectMetadata": {
      // `compute(ctx, "GET", "")` would ask for `projects/<p>/`: the
      // project's own URL is built here, as the adapter's `quotas` does.
      const { projectId } = await accessFor(actx);
      const project = await google<Raw>(
        actx,
        `${COMPUTE_BASE}/projects/${encodeURIComponent(projectId)}`,
      );
      const meta = project?.commonInstanceMetadata as
        | { items?: { key?: unknown }[] }
        | undefined;
      return (meta?.items ?? []).map((m) => ({
        providerId: str(m.key) ?? "",
        ours: false,
      }));
    }
  }
}

/** One listing per GCP kind; a refused one carries its (scrubbed) error. */
async function gcpListings(
  actx: AdapterContext,
  credentials: ProviderCredentials,
  kinds: readonly GcpKind[],
  fleetId: string,
): Promise<Listing[]> {
  const out: Listing[] = [];
  for (const kind of kinds) {
    try {
      const items = await gcpKind(actx, kind, fleetId);
      out.push({ kind, count: items.length, items });
    } catch (e) {
      out.push({
        kind,
        count: 0,
        items: [],
        error: described(e, credentials),
      });
    }
  }
  return out;
}

/**
 * `fetch`, with a `Request`'s body read into memory first. Convex's runtime
 * sends a `Request` object's body chunked, with no `Content-Length`, and
 * EC2's Query API reads such a body as empty ("No action was supplied with
 * this request"). Found live in Task 19 Phase A; the component's own fetch
 * has the same problem until it is fixed, so this harness-only listing
 * works around it to see the AWS account.
 */
const bufferedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (input instanceof Request && init === undefined) {
    const body = input.body === null ? undefined : await input.arrayBuffer();
    return await fetch(input.url, {
      method: input.method,
      headers: input.headers,
      ...(body === undefined ? {} : { body }),
    });
  }
  return await fetch(input, init);
}) as typeof fetch;

export function contextFor(credentials: ProviderCredentials): AdapterContext {
  const secrets = credentialSecrets(credentials);
  return {
    credentials,
    fetch: bufferedFetch,
    now: Date.now(),
    warn: (message) => console.warn(`[livetest] ${scrub(message, secrets)}`),
  };
}

export function described(
  e: unknown,
  credentials: ProviderCredentials,
): string {
  const text = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return scrub(text, credentialSecrets(credentials)).slice(0, 500);
}

/**
 * Everything the account holds of each kind the adapters list, and the
 * totals: all, carrying this fleet's id, and named with `prefix` (default
 * `cflt-`, the prefix every live-test resource's name starts with).
 */
export const account = internalAction({
  args: { account: v.string(), prefix: v.optional(v.string()) },
  handler: async (_ctx, { account, prefix }) => {
    const decl = ACCOUNTS[account];
    if (decl === undefined) throw new Error(`unknown account "${account}"`);
    const fleetId = process.env.FLEET_ID ?? "";
    const credentials = credentialsOf(decl.provider);
    const actx = contextFor(credentials);
    const listings: Listing[] = [];
    for (const location of decl.locations ?? [undefined]) {
      const kinds =
        (location === undefined ? undefined : decl.kinds?.[location]) ?? KINDS;
      for (const kind of kinds) {
        try {
          const items = await listAll(
            actx,
            decl.provider,
            kind,
            location,
            fleetId,
          );
          listings.push({
            kind,
            ...(location === undefined ? {} : { location }),
            count: items.length,
            items,
          });
        } catch (e) {
          listings.push({
            kind,
            ...(location === undefined ? {} : { location }),
            count: 0,
            items: [],
            error: described(e, credentials),
          });
        }
      }
      if (decl.provider === "aws" && location !== undefined) {
        try {
          listings.push(...(await awsLeftovers(actx, location)));
        } catch (e) {
          listings.push({
            kind: "ebs",
            location,
            count: 0,
            items: [],
            error: described(e, credentials),
          });
        }
      }
    }
    if (decl.provider === "linode") {
      try {
        listings.push(await linodeProfileKeys(actx));
      } catch (e) {
        listings.push({
          kind: "profileSshKeys",
          count: 0,
          items: [],
          error: described(e, credentials),
        });
      }
    }
    if (decl.provider === "gcp") {
      listings.push(
        ...(await gcpListings(actx, credentials, GCP_EXTRA_KINDS, fleetId)),
      );
    }
    const all = listings.flatMap((l) => l.items);
    const p = prefix ?? "cflt-";
    return {
      account,
      provider: decl.provider,
      fleetId,
      at: new Date().toISOString(),
      total: all.length,
      carryingFleetId: all.filter((i) => i.ours).length,
      namedWithPrefix: all.filter((i) => i.name?.startsWith(p) === true).length,
      refused: listings.filter((l) => l.error !== undefined).length,
      listings,
    };
  },
});

/**
 * DigitalOcean's account standing (`GET /v2/account`), read-only: whether
 * it is active and its limits. The email and uuid are left out.
 */
export const digitaloceanAccount = internalAction({
  args: {},
  handler: async () => {
    const credentials = credentialsOf("digitalocean");
    const actx = contextFor(credentials);
    try {
      const reply = await api<{
        account?: {
          status?: string;
          status_message?: string;
          email_verified?: boolean;
          droplet_limit?: number;
          floating_ip_limit?: number;
          volume_limit?: number;
          team?: { name?: string };
        };
      }>(actx, "GET", "/account");
      const a = reply?.account ?? {};
      return {
        status: a.status,
        statusMessage: a.status_message,
        emailVerified: a.email_verified,
        dropletLimit: a.droplet_limit,
        reservedIpLimit: a.floating_ip_limit,
        volumeLimit: a.volume_limit,
      };
    } catch (e) {
      return { error: described(e, credentials) };
    }
  },
});

/**
 * The GCP project's own count, read-only, independent of the adapter's
 * listings: every kind of `GCP_KINDS`, each item with its carrier's fleet
 * id where it has one, so a before/after check sees what is this fleet's
 * (`ours`), what is another test fleet's, and what is no fleet's (the
 * `default` network's rules, anything of the project's own: reported,
 * never touched). `foreign` lists the items carrying no test fleet's id.
 */
export const gcpAccount = internalAction({
  args: {},
  handler: async () => {
    const fleetId = process.env.FLEET_ID ?? "";
    const credentials = credentialsOf("gcp");
    const actx = contextFor(credentials);
    const listings = await gcpListings(actx, credentials, GCP_KINDS, fleetId);
    const all = listings.flatMap((l) =>
      l.items.map((i) => ({ ...i, kind: l.kind })),
    );
    return {
      at: new Date().toISOString(),
      fleetId,
      counts: Object.fromEntries(listings.map((l) => [l.kind, l.count])),
      total: all.length,
      carryingFleetId: all.filter((i) => i.ours).length,
      refused: listings.filter((l) => l.error !== undefined).length,
      foreign: all
        .filter((i) => i.fleetId === undefined)
        .map((i) => ({ kind: i.kind, providerId: i.providerId })),
      listings,
    };
  },
});

/**
 * GCP quotas, read-only: the project-wide ones through the adapter's
 * `catalog.quotas` (what the catalog sync stores), and a region's from
 * `regions.get` (not read by the adapter in 0.2.0, plan Contract 12), for
 * the quota refusal step to pick a type past the region's CPU headroom.
 */
export const gcpQuotas = internalAction({
  args: { region: v.string() },
  handler: async (_ctx, { region }) => {
    const credentials = credentialsOf("gcp");
    const actx = contextFor(credentials);
    const out: Record<string, unknown> = { region };
    try {
      const quotas = adapterFor("gcp").catalog.quotas;
      out.project = quotas === undefined ? [] : await quotas(actx);
    } catch (e) {
      out.projectError = described(e, credentials);
    }
    try {
      // `regionOf` checks the shape: a region is a zone without its letter.
      regionOf(`${region}-a`);
      const got = await compute<{
        quotas?: { metric?: string; limit?: number; usage?: number }[];
      }>(actx, "GET", `regions/${region}`);
      out.region = (got?.quotas ?? []).map((q) => ({
        name: q.metric,
        limit: q.limit,
        used: q.usage,
      }));
    } catch (e) {
      out.regionError = described(e, credentials);
    }
    return out;
  },
});

/**
 * The GCP catalog read straight through the adapter, measured (plan
 * Contract 13): each phase's time and how many requests it made by API
 * (zones, the machine-type aggregated pages, the Billing Catalog's SKU
 * pages, the token exchange), the counts, the price warnings, and the
 * sample `types` in the zones of `regions`. Read-only.
 */
export const gcpCatalog = internalAction({
  args: { types: v.array(v.string()), regions: v.array(v.string()) },
  handler: async (_ctx, { types, regions }) => {
    const credentials = credentialsOf("gcp");
    const base = contextFor(credentials);
    const requests: Record<string, number> = {};
    const warnings: string[] = [];
    const secrets = credentialSecrets(credentials);
    const actx: AdapterContext = {
      ...base,
      warn: (m) => warnings.push(scrub(m, secrets).slice(0, 300)),
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        const key = url.host.startsWith("cloudbilling")
          ? "billing skus"
          : url.host.startsWith("oauth2")
            ? "token"
            : (url.pathname.split("/").slice(-2).join("/") ?? "other");
        requests[key] = (requests[key] ?? 0) + 1;
        return await base.fetch(input, init);
      }) as typeof fetch,
    };
    const adapter = adapterFor("gcp");
    const out: Record<string, unknown> = {};
    let started = Date.now();
    try {
      out.locations = (await adapter.catalog.locations(actx)).length;
    } catch (e) {
      out.locationsError = described(e, credentials);
    }
    out.locationsMs = Date.now() - started;
    started = Date.now();
    try {
      const all = await adapter.catalog.types(actx, {});
      out.types = all.length;
      out.priced = all.filter((t) =>
        t.locations.some((l) => l.hourly !== undefined),
      ).length;
      out.sample = all
        .filter((t) => types.includes(t.type))
        .map((t) => ({
          type: t.type,
          cpus: t.cpus,
          memoryMb: t.memoryMb,
          arch: t.arch,
          currency: t.currency,
          pricesComplete: t.pricesComplete,
          locations: t.locations
            .filter((l) => regions.some((r) => l.code.startsWith(`${r}-`)))
            .map((l) => ({ code: l.code, hourly: l.hourly })),
        }));
    } catch (e) {
      out.typesError = described(e, credentials);
    }
    out.typesMs = Date.now() - started;
    out.requests = requests;
    out.warnings = warnings;
    return out;
  },
});

/**
 * The AWS catalog of the nano and micro types in `eu-central-1` (specs,
 * offerings and Price List prices), read through the adapter with the
 * buffered fetch: the component's catalog sync of AWS stops on the chunked
 * body until that is fixed. Read-only.
 */
export const awsCatalog = internalAction({
  args: { types: v.array(v.string()), locations: v.array(v.string()) },
  handler: async (_ctx, filter) => {
    const credentials = credentialsOf("aws");
    const actx = contextFor(credentials);
    const adapter = adapterFor("aws");
    const out: Record<string, unknown> = {};
    try {
      out.locations = (await adapter.catalog.locations(actx)).length;
    } catch (e) {
      out.locationsError = described(e, credentials);
    }
    try {
      out.types = await adapter.catalog.types(actx, filter);
    } catch (e) {
      out.typesError = described(e, credentials);
    }
    // The pieces the sync needs, one by one, where the whole read fails.
    out.offered = {};
    for (const region of filter.locations) {
      try {
        const doc = await ec2(actx, region, "DescribeInstanceTypeOfferings", [
          ["LocationType", "region"],
          ...filter.types.map(
            (t, i) => [`Filter.1.Value.${i + 1}`, t] as [string, string],
          ),
          ["Filter.1.Name", "instance-type"],
        ]);
        (out.offered as Record<string, unknown>)[region] = xmlItems(
          doc,
          "instanceTypeOfferingSet",
        ).map((o) => xmlChildText(o, "instanceType"));
      } catch (e) {
        (out.offered as Record<string, unknown>)[region] = described(
          e,
          credentials,
        );
      }
    }
    const warnings: string[] = [];
    const prices = await hourlyPrices(
      {
        ...actx,
        warn: (m) => warnings.push(scrub(m, credentialSecrets(credentials))),
      },
      filter.types,
      filter.locations,
    );
    out.prices = Object.fromEntries(
      [...prices].map(([type, byRegion]) => [
        type,
        Object.fromEntries(byRegion),
      ]),
    );
    out.priceWarnings = warnings.map((w) => w.slice(0, 300));
    try {
      out.quotas =
        adapter.catalog.quotas === undefined
          ? []
          : await adapter.catalog.quotas(actx, filter.locations[0]);
    } catch (e) {
      out.quotasError = described(e, credentials);
    }
    return out;
  },
});

/**
 * One read-only `GET` of a token provider's API, or of GCP's Compute API
 * under the project, for checks the adapters don't expose (a server's
 * actions, an image's status, an error reply). The reply is returned as
 * the provider sent it, scrubbed of the token.
 */
export const raw = internalAction({
  args: { account: v.string(), path: v.string() },
  handler: async (_ctx, { account, path }) => {
    const decl = ACCOUNTS[account];
    if (decl === undefined) throw new Error(`unknown account "${account}"`);
    if (!path.startsWith("/")) throw new Error("a path starts with /");
    const credentials = credentialsOf(decl.provider);
    const actx = contextFor(credentials);
    try {
      switch (decl.provider) {
        case "hetzner":
          return await hetznerCall(actx, "GET", path);
        case "vultr":
          return await vultrCall(actx, "GET", path);
        case "linode":
          return await linodeCall(actx, "GET", path);
        case "digitalocean":
          return await api(actx, "GET", path);
        case "aws":
          throw new Error("AWS takes no path");
        case "gcp":
          // Under `projects/<the key's project>/` (`/zones/us-central1-a/instances/…`).
          return await compute(actx, "GET", path.slice(1));
      }
    } catch (e) {
      return { error: described(e, credentials) };
    }
  },
});

/**
 * A resource found by its token through the adapter's `findByToken` (a
 * provider's tag or label filter), read-only: its provider id and the
 * carrier's fleet id, or `null`.
 */
export const find = internalAction({
  args: {
    account: v.string(),
    kind: v.union(
      v.literal("servers"),
      v.literal("reservedIps"),
      v.literal("firewalls"),
      v.literal("sshKeys"),
      v.literal("images"),
    ),
    token: v.string(),
    location: v.optional(v.string()),
  },
  handler: async (_ctx, { account, kind, token, location }) => {
    const decl = ACCOUNTS[account];
    if (decl === undefined) throw new Error(`unknown account "${account}"`);
    const group = adapterFor(decl.provider)[kind];
    if (group === undefined) return { error: `no ${kind}` };
    const credentials = credentialsOf(decl.provider);
    try {
      const found = await group.findByToken(
        contextFor(credentials),
        token,
        location,
      );
      return found === null
        ? null
        : { providerId: found.providerId, fleetId: found.carrier?.fleetId };
    } catch (e) {
      return { error: described(e, credentials) };
    }
  },
});

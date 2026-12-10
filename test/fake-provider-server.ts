/**
 * A fake Hetzner Cloud API for the backend probes
 * (`example/scripts/backend-probes.ts`): just enough of Hetzner's JSON for
 * what the example app does with `hetzner-main` (servers, the declared
 * firewall and key set, the sweep's listings, the catalog), held in memory.
 * It has no imports, so `scripts/fake-provider-up.sh` runs this one file in
 * a bun container on the backend's docker network, where the example app
 * reaches it through `testEndpoints` as `http://fl-fake:4010/v1`.
 *
 * The API (`/v1/...`) takes only `Authorization: Bearer <token>`, the dummy
 * token the deployment's `HETZNER_TOKEN` is set to. Beside it, fake-only
 * routes for the probes (`/_fake/...`, no token: the fake holds nothing
 * real):
 *
 * - `POST /_fake/reset` `{ fleetId }`: forgets everything, then plants two
 *   servers created in 2020: an orphan carrying `fleetId` with a token no
 *   row has, and one carrying another fleet's id. Returns their ids.
 * - `GET /_fake/servers`: every server as the API shows it, with
 *   `hasUserData`.
 * - `POST /_fake/servers/<id>/boot`: does what the server's boot script's
 *   last step does, from inside the network: finds the booted URL and the
 *   `"token"` in the `user_data` the create sent, and POSTs the token to
 *   the URL in a JSON body. `?via=bearer` sends it as `Authorization:
 *   Bearer`, `?via=query` as `?t=` (which the handler must refuse).
 *   Returns `{ status, token }` (the token only so the probes can look for
 *   it in the backend's logs).
 * - `GET /_fake/requests`: every API request's method, path and whether
 *   its token was right.
 */

type Json = Record<string, unknown>;

export type FakeOptions = {
  /** The bearer token the API takes. */
  token: string;
  /** For the boot route's POST; the global `fetch` by default. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** The first id handed out; distinct per run by default, so a backend's old rows never name a new resource. */
  firstId?: number;
};

export type FakeRequest = { method: string; path: string; authorized: boolean };

/** The collections the fake keeps, by path; each item has its reply key. */
const COLLECTIONS = {
  servers: "server",
  firewalls: "firewall",
  ssh_keys: "ssh_key",
  primary_ips: "primary_ip",
  images: "image",
} as const;
type Collection = keyof typeof COLLECTIONS;

const LABEL_FLEET = "convex-fleet/fleet";
const LABEL_TOKEN = "convex-fleet/token";
const PLANTED_AT = "2020-01-01T00:00:00Z";
const PER_PAGE_MAX = 50;
/** The booted URL in a boot script: the first http(s) URL in it. */
const BOOTED_URL = /https?:\/\/[^\s"'\],]+/;
/** The boot token in a boot script: a `"token"` JSON field, its quotes possibly escaped. */
const BOOT_TOKEN = /\\?"token\\?"\s*:\s*\\?"([A-Za-z0-9_-]{43})\\?"/;

const LOCATIONS: Json[] = [
  {
    id: 1,
    name: "fsn1",
    description: "Falkenstein DC Park 1",
    country: "DE",
    city: "Falkenstein",
    latitude: 50.47612,
    longitude: 12.370071,
    network_zone: "eu-central",
  },
  {
    id: 2,
    name: "nbg1",
    description: "Nuremberg DC Park 1",
    country: "DE",
    city: "Nuremberg",
    latitude: 49.452102,
    longitude: 11.076665,
    network_zone: "eu-central",
  },
];

const price = (net: string, gross: string) => ({ net, gross });

const SERVER_TYPES: Json[] = [
  {
    id: 104,
    name: "cx22",
    description: "CX22",
    cores: 2,
    memory: 4,
    disk: 40,
    category: "cost_optimized",
    architecture: "x86",
    cpu_type: "shared",
    storage_type: "local",
    deprecation: null,
    prices: ["fsn1", "nbg1"].map((location) => ({
      location,
      price_hourly: price("0.0060000000", "0.0071400000"),
      price_monthly: price("3.7900000000", "4.5101000000"),
    })),
    locations: [
      { id: 1, name: "fsn1", deprecation: null, available: true },
      { id: 2, name: "nbg1", deprecation: null, available: false },
    ],
  },
];

const SYSTEM_IMAGES: Json[] = [
  {
    id: 161547269,
    type: "system",
    status: "available",
    name: "ubuntu-24.04",
    description: "Ubuntu 24.04",
    architecture: "x86",
    labels: {},
    created: "2024-04-25T00:00:00Z",
  },
];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const apiError = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status);

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function labelsOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(v)) return out;
  for (const [k, value] of Object.entries(v)) {
    if (typeof value === "string") out[k] = value;
  }
  return out;
}

/**
 * A Hetzner label selector (`k==v`, `k=v`, `k!=v`, `k`, `!k`, joined by
 * commas) as a predicate, or `null` for one the fake doesn't read.
 */
export function labelSelector(
  selector: string,
): ((labels: Record<string, string>) => boolean) | null {
  const tests: ((l: Record<string, string>) => boolean)[] = [];
  for (const raw of selector.split(",")) {
    const term = raw.trim();
    const m = /^([^=!\s]+)\s*(==|!=|=)\s*(\S*)$/.exec(term);
    if (m) {
      const [, key, op, value] = m as unknown as [
        string,
        string,
        string,
        string,
      ];
      tests.push((l) => (op === "!=" ? l[key] !== value : l[key] === value));
    } else if (/^![^=!\s]+$/.test(term)) {
      const key = term.slice(1);
      tests.push((l) => !(key in l));
    } else if (/^[^=!\s]+$/.test(term)) {
      tests.push((l) => term in l);
    } else {
      return null;
    }
  }
  return (labels) => tests.every((t) => t(labels));
}

/** One page of `items` the way Hetzner pages a listing. */
function page(url: URL, key: string, items: Json[]): Response {
  const n = Number(url.searchParams.get("page") ?? "1");
  const per = Math.min(
    Number(url.searchParams.get("per_page") ?? "25"),
    PER_PAGE_MAX,
  );
  if (!Number.isInteger(n) || n < 1 || !Number.isInteger(per) || per < 1) {
    return apiError(400, "invalid_input", "invalid page or per_page");
  }
  const last = Math.max(1, Math.ceil(items.length / per));
  return json({
    [key]: items.slice((n - 1) * per, n * per),
    meta: {
      pagination: {
        page: n,
        per_page: per,
        previous_page: n > 1 ? n - 1 : null,
        next_page: n < last ? n + 1 : null,
        last_page: last,
        total_entries: items.length,
      },
    },
  });
}

const action = (id: number, command: string, resource: Json) => ({
  id,
  command,
  status: "success",
  progress: 100,
  started: new Date().toISOString(),
  finished: new Date().toISOString(),
  resources: [resource],
  error: null,
});

/** The fake: `handle` answers one request. */
export function fakeHetzner(options: FakeOptions) {
  const send = options.fetch ?? ((input, init) => fetch(input, init));
  let nextId = options.firstId ?? Math.floor(Date.now() / 1000) % 1_000_000_000;
  const store = new Map<Collection, Map<number, Json>>();
  const userData = new Map<number, string>();
  const requests: FakeRequest[] = [];
  const items = (c: Collection) => {
    let m = store.get(c);
    if (!m) {
      m = new Map();
      store.set(c, m);
    }
    return m;
  };

  function serverOf(id: number, body: Json, created: string): Json {
    const ip = `203.0.113.${(id % 250) + 1}`;
    return {
      id,
      name: body.name,
      status: "running",
      created,
      labels: labelsOf(body.labels),
      public_net: {
        ipv4: { ip, blocked: false },
        ipv6: { ip: `2001:db8:${(id % 65535).toString(16)}::/64` },
        floating_ips: [],
        firewalls: Array.isArray(body.firewalls) ? body.firewalls : [],
      },
      server_type: { name: body.server_type },
      location: { name: body.location },
      image: { name: body.image },
      protection: { delete: false, rebuild: false },
    };
  }

  function make(c: Collection, body: Json, created: string): Json {
    const id = nextId++;
    const common = { id, created, labels: labelsOf(body.labels) };
    let item: Json;
    switch (c) {
      case "servers":
        item = serverOf(id, body, created);
        if (typeof body.user_data === "string") {
          userData.set(id, body.user_data);
        }
        break;
      case "firewalls":
        item = {
          ...common,
          name: body.name,
          rules: Array.isArray(body.rules) ? body.rules : [],
          applied_to: [],
        };
        break;
      case "ssh_keys":
        item = {
          ...common,
          name: body.name,
          public_key: body.public_key,
          fingerprint: `fa:ke:${id.toString(16)}`,
        };
        break;
      default:
        // Only what the probes read: the name and the normalised labels.
        item = { ...common, name: body.name };
    }
    items(c).set(id, item);
    return item;
  }

  function plant(fleetId: string): { orphan: number; foreign: number } {
    const other = fleetId === "elsewhere" ? "otherfleet" : "elsewhere";
    const server = (name: string, fleet: string, token: string) =>
      Number(
        make(
          "servers",
          {
            name: `${name}-cf-${fleet}-${token}`,
            server_type: "cx22",
            location: "fsn1",
            image: "ubuntu-24.04",
            labels: { [LABEL_FLEET]: fleet, [LABEL_TOKEN]: token },
          },
          PLANTED_AT,
        ).id,
      );
    return {
      orphan: server("orphan", fleetId, "orphanorphan2345"),
      foreign: server("foreign", other, "foreignforeign23"),
    };
  }

  async function control(req: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    if (req.method === "POST" && path === "/_fake/reset") {
      const body = (await req.json().catch(() => null)) as Json | null;
      const fleetId = body?.fleetId;
      if (typeof fleetId !== "string" || !/^[a-z0-9]{1,16}$/.test(fleetId)) {
        return json({ error: "reset takes { fleetId }" }, 400);
      }
      store.clear();
      userData.clear();
      requests.length = 0;
      return json(plant(fleetId));
    }
    if (req.method === "GET" && path === "/_fake/servers") {
      return json({
        servers: [...items("servers").values()].map((s) => ({
          ...s,
          hasUserData: userData.has(Number(s.id)),
        })),
      });
    }
    if (req.method === "GET" && path === "/_fake/requests") {
      return json({ requests });
    }
    const boot = /^\/_fake\/servers\/(\d+)\/boot$/.exec(path);
    if (req.method === "POST" && boot) {
      const script = userData.get(Number(boot[1])) ?? "";
      const target = BOOTED_URL.exec(script)?.[0];
      const token = BOOT_TOKEN.exec(script)?.[1];
      if (target === undefined || token === undefined) {
        return json({ error: "no booted URL and token in its user_data" }, 404);
      }
      const via = url.searchParams.get("via") ?? "body";
      const res =
        via === "query"
          ? await send(`${target}?t=${token}`, { method: "POST" })
          : via === "bearer"
            ? await send(target, {
                method: "POST",
                headers: { authorization: `Bearer ${token}` },
              })
            : await send(target, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ token }),
              });
      return json({ status: res.status, token });
    }
    return json({ error: `no fake route ${req.method} ${path}` }, 404);
  }

  async function api(req: Request, url: URL): Promise<Response> {
    const path = url.pathname.slice("/v1".length);
    const authorized =
      req.headers.get("authorization") === `Bearer ${options.token}`;
    requests.push({ method: req.method, path, authorized });
    if (!authorized) {
      return apiError(401, "unauthorized", "unable to authenticate");
    }
    const notFound = () =>
      apiError(404, "not_found", `fake: no ${req.method} ${path}`);
    if (req.method === "GET") {
      if (path === "/locations") return page(url, "locations", LOCATIONS);
      if (path === "/server_types") {
        return page(url, "server_types", SERVER_TYPES);
      }
      if (path === "/pricing") {
        return json({ pricing: { currency: "EUR", vat_rate: "19.00" } });
      }
    }
    const m = /^\/([a-z_]+)(?:\/(\d+))?(?:\/actions\/([a-z_]+))?$/.exec(path);
    const c = m?.[1];
    if (!m || c === undefined || !Object.hasOwn(COLLECTIONS, c)) {
      return notFound();
    }
    const coll = c as Collection;
    const one = COLLECTIONS[coll];
    const id = m[2] === undefined ? undefined : Number(m[2]);
    const command = m[3];

    if (id === undefined) {
      if (req.method === "GET") {
        const selector = url.searchParams.get("label_selector");
        const test = selector === null ? () => true : labelSelector(selector);
        if (test === null) {
          return apiError(400, "invalid_input", "unreadable label_selector");
        }
        let list: Json[] = [...items(coll).values()];
        if (coll === "images") {
          const type = url.searchParams.get("type");
          const name = url.searchParams.get("name");
          list =
            type === "system"
              ? SYSTEM_IMAGES.filter((i) => name === null || i.name === name)
              : list;
        }
        return page(
          url,
          coll,
          list.filter((i) => test(labelsOf(i.labels))),
        );
      }
      if (req.method === "POST" && command === undefined) {
        const body = (await req.json().catch(() => null)) as Json | null;
        if (!isObject(body) || typeof body.name !== "string") {
          return apiError(400, "invalid_input", "a create takes a name");
        }
        const taken = [...items(coll).values()].some(
          (i) => i.name === body.name,
        );
        if (taken) {
          return apiError(409, "uniqueness_error", "name is already used");
        }
        const item = make(coll, body, new Date().toISOString());
        const reply: Json = { [one]: item };
        if (coll === "servers") {
          reply.action = action(nextId++, "create_server", {
            id: item.id,
            type: "server",
          });
          reply.next_actions = [];
          reply.root_password = null;
        }
        return json(reply, 201);
      }
      return notFound();
    }

    const item = items(coll).get(id);
    if (!item) return apiError(404, "not_found", `${one} not found`);
    if (command !== undefined) {
      if (req.method !== "POST") return notFound();
      const body = (await req.json().catch(() => ({}))) as Json;
      if (coll === "firewalls" && command === "set_rules") {
        item.rules = Array.isArray(body.rules) ? body.rules : [];
      }
      return json(
        { action: action(nextId++, command, { id, type: one }) },
        201,
      );
    }
    switch (req.method) {
      case "GET":
        return json({ [one]: item });
      case "PUT": {
        const body = (await req.json().catch(() => ({}))) as Json;
        if (isObject(body.labels)) item.labels = labelsOf(body.labels);
        if (typeof body.name === "string") item.name = body.name;
        return json({ [one]: item });
      }
      case "DELETE":
        items(coll).delete(id);
        userData.delete(id);
        return coll === "servers"
          ? json({
              action: action(nextId++, "delete_server", { id, type: one }),
            })
          : new Response(null, { status: 204 });
      default:
        return notFound();
    }
  }

  return {
    async handle(req: Request): Promise<Response> {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/_fake/")) return control(req, url);
      if (url.pathname === "/v1" || url.pathname.startsWith("/v1/")) {
        return api(req, url);
      }
      return json({ error: `no route ${req.method} ${url.pathname}` }, 404);
    },
  };
}

type BunServe = {
  serve(options: {
    hostname: string;
    port: number;
    fetch(req: Request): Promise<Response>;
  }): unknown;
};

// Run as a script (`bun test/fake-provider-server.ts`): serve on PORT
// (default 4010), taking FAKE_HETZNER_TOKEN.
const bun = (globalThis as { Bun?: BunServe }).Bun;
if (bun !== undefined && (import.meta as { main?: boolean }).main) {
  const token = process.env.FAKE_HETZNER_TOKEN;
  if (!token) throw new Error("FAKE_HETZNER_TOKEN is not set");
  const port = Number(process.env.PORT ?? "4010");
  const fake = fakeHetzner({ token });
  bun.serve({ hostname: "0.0.0.0", port, fetch: (req) => fake.handle(req) });
  console.log(`fake Hetzner on :${port}`);
}

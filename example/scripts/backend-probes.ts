/**
 * The self-hosted runtime check: the example app on a real self-hosted
 * Convex backend, with `hetzner-main` sent to a fake Hetzner
 * (`test/fake-provider-server.ts`) through `testEndpoints`. It drives the
 * app's own functions through `bunx --bun convex run` and checks what the
 * register and the fake then hold: a create carrying the carrier, the boot
 * script's POST to the mounted booted route, a delete, a sweep that deletes
 * a planted orphan and reports another fleet's server, and a catalog sync.
 * That is the default runtime's `fetch`, the HTTP mount and the scheduler
 * (Workpool included) on a real backend. Exits 1 if any check fails. CI's
 * `backend` job runs it on every PR; locally:
 *
 *   backend="$(mktemp)"                             # mode 600: the admin key
 *   scripts/convex-up.sh > "$backend"
 *   # Read, never sourced: the key holds a `|`.
 *   while IFS='=' read -r name value; do export "$name=$value"; done < "$backend"
 *   rm "$backend"
 *   scripts/fake-provider-up.sh | while IFS='=' read -r name value; do
 *     bunx --bun convex env set "$name" "$value" < /dev/null
 *   done
 *   bunx --bun convex env set FLEET_ID ci < /dev/null
 *   bunx --bun convex deploy -y
 *   bun example/scripts/backend-probes.ts
 *
 * (`< /dev/null`: a CLI reading stdin would eat the loop's next line,
 * `HETZNER_TEST_ENDPOINT`, and the dummy token would go to real Hetzner.)
 *
 * Env: `CONVEX_SELF_HOSTED_URL` and `CONVEX_SELF_HOSTED_ADMIN_KEY` (the
 * deployment), `FAKE_PROVIDER_URL` (the fake as this script reaches it;
 * default `http://127.0.0.1:3330`) and `BACKEND_CONTAINER` (the backend's
 * container, whose log must not hold the boot token; default `fl-convex`;
 * `docker logs` must be able to read it). The deployment's `FLEET_ID` is read from it.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  CatalogView,
  FleetEvent,
  ResourceInfo,
  SweepReport,
} from "../../src/client/index.js";

const root = resolve(import.meta.dirname, "../..");
const env = process.env;
const url = need("CONVEX_SELF_HOSTED_URL");
const adminKey = need("CONVEX_SELF_HOSTED_ADMIN_KEY");
const fakeUrl = env.FAKE_PROVIDER_URL ?? "http://127.0.0.1:3330";
const container = env.BACKEND_CONTAINER ?? "fl-convex";
const ACCOUNT = "hetzner-main";
const LABEL_FLEET = "convex-fleet/fleet";
const LABEL_TOKEN = "convex-fleet/token";

function need(name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

// The CLI reads the deployment from this file alone, never a .env.local.
// It holds the admin key: the directory goes on any exit.
const dir = mkdtempSync(join(tmpdir(), "backend-probes-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => process.exit(1));
}
const envFile = join(dir, "deployment.env");
writeFileSync(
  envFile,
  `CONVEX_SELF_HOSTED_URL="${url}"\nCONVEX_SELF_HOSTED_ADMIN_KEY="${adminKey}"\n`,
  { mode: 0o600 },
);

/** Runs a `convex` subcommand; its stdout, or throws with its stderr. */
function convex(sub: string, ...args: string[]): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(
      "bunx",
      ["--bun", "convex", sub, "--env-file", envFile, ...args],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("close", (code) =>
      code === 0
        ? done(out)
        : fail(new Error(`convex ${sub} ${args[0] ?? ""}: ${err.trim()}`)),
    );
  });
}

/** Runs an app function (internal ones too: the CLI holds the admin key). */
async function call<T>(fn: string, args: unknown = {}): Promise<T> {
  const out = await convex("run", fn, JSON.stringify(args));
  // The CLI prints nothing for `null`.
  return (out.trim() === "" ? null : JSON.parse(out)) as T;
}

/** A request to the fake (its `/_fake` routes need no token). */
async function fake<T>(method: string, path: string, body?: unknown) {
  const res = await fetch(`${fakeUrl}${path}`, {
    method,
    ...(body === undefined
      ? {}
      : {
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
        }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`fake ${method} ${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** The function log stream since `since` (ms), as text. */
async function functionLogs(since: number): Promise<string> {
  const res = await fetch(`${url}/api/stream_function_logs?cursor=${since}`, {
    headers: { authorization: `Convex ${adminKey}` },
    signal: AbortSignal.timeout(15_000),
  });
  return res.ok ? await res.text() : "";
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls `read` once a second until `done` holds; the last value either way. */
async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  seconds: number,
): Promise<T> {
  let value = await read();
  for (let i = 0; i < seconds && !done(value); i++) {
    await sleep(1000);
    value = await read();
  }
  return value;
}

// ---------------------------------------------------------------------------

type Result = { probe: string; ok: boolean; detail: string };
const results: Result[] = [];

/** Boot tokens the probes have seen: never printed, even spent. */
const secrets: string[] = [];

/** `detail` as one line, with every booted token in it redacted. */
function text(detail: unknown): string {
  let out = typeof detail === "string" ? detail : JSON.stringify(detail);
  for (const s of secrets) out = out.split(s).join("<redacted>");
  return out.replace(/([?&]t=)[A-Za-z0-9_-]{43}/g, "$1<redacted>");
}

function check(probe: string, ok: boolean, detail: unknown): void {
  results.push({ probe, ok, detail: text(detail) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${probe}: ${text(detail)}`);
}

/** A measurement only: logged, never counted. */
function info(probe: string, detail: unknown): void {
  console.log(`INFO  ${probe}: ${text(detail)}`);
}

/** Runs one probe; a throw fails it. */
async function probe(name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (e) {
    check(name, false, e instanceof Error ? e.message : String(e));
  }
}

type FakeServer = {
  id: number;
  name: string;
  labels: Record<string, string>;
  hasUserData: boolean;
};
type FakeRequest = { method: string; path: string; authorized: boolean };

const fakeServers = async () =>
  (await fake<{ servers: FakeServer[] }>("GET", "/_fake/servers")).servers;
const server = (id: string) =>
  call<ResourceInfo | null>("fleet:server", { id });

// ---------------------------------------------------------------------------

const fleetId = (await convex("env", "get", "FLEET_ID")).trim();
if (!/^[a-z0-9]{1,16}$/.test(fleetId)) {
  throw new Error("the deployment's FLEET_ID is not set");
}
const planted = await fake<{ orphan: number; foreign: number }>(
  "POST",
  "/_fake/reset",
  { fleetId },
);
const name = `bp-${Date.now().toString(36)}`;
// The log checks read from here: the whole run, the create phase included.
await sleep(1100);
const runStart = Date.now();
let id = "";
let providerId = "";

await probe("create", async () => {
  // Rows of the declared firewall and key set this backend already holds
  // (a rerun): those are not made again. A fresh backend (CI) holds none.
  const before = {
    firewall: await call<number>("probes:declared", {
      account: ACCOUNT,
      kind: "firewall",
    }),
    sshKey: await call<number>("probes:declared", {
      account: ACCOUNT,
      kind: "sshKey",
    }),
  };
  id = await call<string>("fleet:launch", { name, role: "probe" });
  const row = await until(
    () => server(id),
    (r) =>
      r !== null &&
      ["created", "booted", "failed", "unknown"].includes(r.status),
    90,
  );
  providerId = row?.providerId ?? "";
  check(
    "create: the region launch is created on its first candidate",
    row?.status === "created" &&
      row.account === ACCOUNT &&
      row.location === "fsn1" &&
      providerId !== "",
    {
      status: row?.status,
      account: row?.account,
      location: row?.location,
      providerId,
      failure: row?.failure,
    },
  );
  const made = (await fakeServers()).find((s) => String(s.id) === providerId);
  const token = made?.labels[LABEL_TOKEN] ?? "";
  check(
    "create: the fake recorded the carrier in labels and name, and a boot script",
    made !== undefined &&
      made.labels[LABEL_FLEET] === fleetId &&
      /^[a-z0-9]{16}$/.test(token) &&
      made.name === `${name}-cf-${fleetId}-${token}` &&
      made.hasUserData,
    {
      name: made?.name,
      fleet: made?.labels[LABEL_FLEET],
      tokenLength: token.length,
      hasUserData: made?.hasUserData,
    },
  );
  const { requests } = await fake<{ requests: FakeRequest[] }>(
    "GET",
    "/_fake/requests",
  );
  const creates = requests
    .filter((r) => r.method === "POST" && !r.path.includes("/actions/"))
    .map((r) => r.path);
  const serverAt = creates.indexOf("/servers");
  const needed = [
    ...(before.firewall === 0 ? ["/firewalls"] : []),
    ...(before.sshKey === 0 ? ["/ssh_keys"] : []),
  ];
  check(
    "create: the declared firewall and key set are made first where none is held, every call with the app's token",
    requests.length > 0 &&
      requests.every((r) => r.authorized) &&
      serverAt >= 0 &&
      needed.every((p) => creates.includes(p)) &&
      creates.every((p, i) => p === "/servers" || i < serverAt),
    {
      held: before,
      needed,
      creates,
      unauthorized: requests.filter((r) => !r.authorized).length,
    },
  );
});

await probe("booted", async () => {
  if (providerId === "") throw new Error("no server was created");
  const boot = (via: "body" | "bearer" | "query") =>
    fake<{ status: number; token: string }>(
      "POST",
      `/_fake/servers/${providerId}/boot?via=${via}`,
    );
  // The live token in the query string first: refused, and the row waits.
  const inQuery = await boot("query");
  secrets.push(inQuery.token);
  const waiting = await server(id);
  check(
    "booted: the live token in the query string gets 404, and the row stays created",
    inQuery.status === 404 && waiting?.status === "created",
    { status: inQuery.status, row: waiting?.status },
  );
  const first = await boot("body");
  const row = await until(
    () => server(id),
    (r) => r?.status === "booted",
    30,
  );
  check(
    "booted: the boot script's POST of the token in its body is accepted once",
    first.status === 204 &&
      row?.status === "booted" &&
      row.bootedAt !== undefined,
    { status: first.status, row: row?.status },
  );
  const replay = await boot("body");
  const events = await until(
    () => call<FleetEvent[]>("probes:events", { server: id }),
    (es) => es.some((e) => e.type === "booted"),
    15,
  );
  // The spent token again, as `Authorization: Bearer`: the same 404.
  const bearer = await boot("bearer");
  secrets.push(bearer.token);
  check(
    "booted: a replay gets 404, in the body or as a Bearer header, and onEvent stored booted",
    replay.status === 404 &&
      bearer.status === 404 &&
      events.some((e) => e.type === "booted" && e.id === id),
    {
      replay: replay.status,
      bearer: bearer.status,
      events: events.map((e) => e.type),
    },
  );
  // Neither the backend's function log stream nor its own (access) log may
  // hold the token, over the whole run (the create, which rendered the
  // boot script, included): it never travels in a URL. Only the deliberate
  // `?t=` request above may name it, as an access log records every URL.
  const tokens = [...new Set([inQuery.token, first.token, bearer.token])];
  const deliberate = (line: string) => line.includes("?t=");
  const holding = (lines: string[]) =>
    lines.filter((l) => !deliberate(l) && tokens.some((t) => l.includes(t)))
      .length;
  const streamed = await until(
    () => functionLogs(runStart),
    (t) => t.includes('"identifier":"POST /fleet/booted"'),
    15,
  );
  const streamedLines = streamed.split(/\n|(?<=\}),(?=\{)/);
  check(
    "booted: the function log stream since the run began names the route, never the boot token",
    streamed.includes('"identifier":"POST /fleet/booted"') &&
      streamed.includes("createServer") &&
      holding(streamedLines) === 0,
    {
      bytes: streamed.length,
      coversTheCreate: streamed.includes("createServer"),
      holdingTheToken: holding(streamedLines),
    },
  );
  const logs = spawnSync(
    "docker",
    ["logs", "--since", new Date(runStart).toISOString(), container],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const log = `${logs.stdout ?? ""}${logs.stderr ?? ""}`.split("\n");
  const routeLines = log.filter((l) => l.includes("/fleet/booted")).length;
  check(
    "booted: the backend container's log since the run began never holds the boot token",
    logs.status === 0 && routeLines > 0 && holding(log) === 0,
    logs.status === 0
      ? {
          bootedRouteLines: routeLines,
          deliberateQueryLines: log.filter(deliberate).length,
          holdingTheToken: holding(log),
        }
      : `docker logs ${container} failed`,
  );
});

await probe("delete", async () => {
  if (providerId === "") throw new Error("no server was created");
  await call("fleet:remove", { id });
  const row = await until(
    () => server(id),
    (r) => r?.status === "deleted" || r?.status === "failed",
    60,
  );
  const left = (await fakeServers()).some((s) => String(s.id) === providerId);
  check(
    "delete: the row is deleted and the fake's server is gone",
    row?.status === "deleted" && !left,
    { status: row?.status, failure: row?.failure, atTheFake: left },
  );
});

await probe("sweep", async () => {
  const runIds = await call<string[]>("fleet:sweep");
  const reports = await until(
    () => call<(SweepReport | null)[]>("probes:sweepReports", { runIds }),
    (rs) => rs.every((r) => r?.finishedAt !== undefined),
    120,
  );
  const servers = reports.find(
    (r) => r?.account === ACCOUNT && r.kind === "server",
  );
  const finding = (pid: number) =>
    servers?.findings.find((f) => f.providerId === String(pid));
  const orphan = finding(planted.orphan);
  const foreign = finding(planted.foreign);
  const left = new Set((await fakeServers()).map((s) => s.id));
  // The app's daily sweep cron (03:30 UTC) may run between the reset and
  // this sweep and delete the orphan first: then this run has no finding
  // for it, and the fake's log holds that earlier DELETE. Nothing but a
  // sweep deletes a server no row registers.
  const { requests } = await fake<{ requests: FakeRequest[] }>(
    "GET",
    "/_fake/requests",
  );
  const deletedEarlier =
    orphan === undefined &&
    requests.some(
      (r) => r.method === "DELETE" && r.path === `/servers/${planted.orphan}`,
    );
  check(
    "sweep: the planted orphan is deleted, another fleet's server reported",
    servers?.failure === undefined &&
      ((orphan?.action === "deleted" && orphan.reason.startsWith("orphan")) ||
        deletedEarlier) &&
      !left.has(planted.orphan) &&
      foreign?.action === "reported" &&
      foreign.reason.startsWith("otherFleet") &&
      left.has(planted.foreign),
    {
      orphan: orphan ?? (deletedEarlier ? "deleted by an earlier sweep" : null),
      foreign,
      finished: servers?.finishedAt !== undefined,
    },
  );
  const ours = reports.filter((r) => r?.account === ACCOUNT);
  check(
    `sweep: every ${ACCOUNT} run finished without a failure`,
    ours.length === 5 &&
      ours.every((r) => r?.finishedAt !== undefined && r.failure === undefined),
    ours.map((r) => ({ kind: r?.kind, failure: r?.failure })),
  );
  // aws-main has no credentials here: its runs stop before any call.
  info(
    "sweep: the other runs",
    reports
      .filter((r) => r?.account !== ACCOUNT)
      .map((r) => ({
        account: r?.account,
        kind: r?.kind,
        failure: r?.failure,
      })),
  );
});

await probe("catalog", async () => {
  await call("fleet:syncCatalog");
  const view = await until(
    () => call<CatalogView>("probes:catalog", { account: ACCOUNT }),
    (c) => c.types.length > 0 && c.locations.length > 0,
    60,
  );
  const cx22 = view.types.find((t) => t.type === "cx22");
  const at = (code: string) => cx22?.locations.find((l) => l.code === code);
  check(
    "catalog: locations, a type with net prices and stock, the currency",
    view.locations.map((l) => l.code).join() === "fsn1,nbg1" &&
      cx22?.currency === "EUR" &&
      cx22.pricesComplete &&
      at("fsn1")?.hourly === "0.0060000000" &&
      at("fsn1")?.monthly === "3.7900000000" &&
      at("fsn1")?.available === true &&
      at("nbg1")?.available === false,
    {
      locations: view.locations.map((l) => l.code),
      cx22: cx22 && {
        currency: cx22.currency,
        locations: cx22.locations.map((l) => ({
          code: l.code,
          hourly: l.hourly,
          available: l.available,
        })),
      },
    },
  );
});

const failed = results.filter((r) => !r.ok);
console.log(
  `\n${results.length - failed.length}/${results.length} checks passed${
    failed.length ? `; failed: ${failed.map((f) => f.probe).join(", ")}` : ""
  }`,
);
process.exit(failed.length === 0 ? 0 : 1);

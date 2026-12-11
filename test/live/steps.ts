/**
 * Task 19's steps 1 to 6 for one provider, run end to end through the live
 * app (`test/live/convex`), with every resource deleted at the end whatever
 * happens. One process per provider; several may run at once, each with at
 * most two servers alive. It logs one JSON line per event to the log file
 * (IPv4 addresses redacted to 192.0.2.x) and prints a summary.
 *
 *   FLEET_LIVE_DEPLOYMENT=dev:<name> bun test/live/steps.ts <vultr|linode|aws|digitalocean|gcp> <log file>
 *
 * `FLEET_LIVE_STEPS=<step>[,<step>…]` runs only those steps (`2`, `1+3`, …),
 * with the same inventory before and after.
 *
 * Steps: 1 create and boot (firewall and key set declared), reboot, off;
 * 3 snapshot while off (AWS: copy to eu-west-1, then deregister both),
 * on, delete; 2 a reserved IP kept through a delete and bound again
 * (Vultr: `reserved_ipv4` at create probed on a planted server; Linode:
 * the IP's tags and the tag filter); 4 a planted server found by its token
 * through an imported `unknown` row; 5 the sweep, dry then live, over a
 * planted orphan and another fleet's firewall; 6 a type a location doesn't
 * offer, and a delete while provisioning (AWS: a type over the vCPU quota).
 *
 * GCP (Task 13 of the GCP adapter plan) runs its own list, in Plutarc's
 * production-shared project: the project's own count before and after
 * (every rule of the `default` network reported, never touched); 7 the
 * catalog synced and timed, the adapter's read measured (pages, time) with
 * the price sample, and the quota rows; 1 a server booted through a shell
 * `startup-script` with `cflt-gcpfw` (inbound 22 and 80, `outbound`
 * omitted) and the key set, its rule group checked against the
 * declaration, reboot, off, on, an image of the running server, a server
 * from it, both deleted; deny a server made through the region `cflt-gcp`
 * with `cflt-gcpdeny` (`outbound: []`), whose booted call must fail, then
 * the firewall deleted; 2 a reserved IP bound at create, kept through the
 * delete, bound again, released (timed); 4 as above; 5 the sweep over a
 * planted orphan server and firewall and another fleet's server and
 * firewall; 6 a quota refusal: an `n2-standard-<n>` past the region's CPU
 * headroom, read first (nothing is attempted without it). Left to the
 * orchestrator's manual checks (no harness can do them): the rule groups
 * with `gcloud compute firewall-rules list`, SSH as `fleet` refused from
 * an address outside the rule, the independent `gcloud` counts, the price
 * sample against Google's pricing page, and the IAM close-out.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rulesFor } from "../../src/providers/gcp/firewalls.js";
import { parseCarrier, stripCarrier } from "../../src/shared/tokens.js";
import {
  GCP_FIREWALLS,
  GCP_PRICE_REGIONS,
  GCP_PRICE_SAMPLE,
  GCP_REGION,
} from "./convex/declared.js";
import { liveDeployment } from "./deployment.js";
import { sweepSettled } from "./sweepWait.js";

const ROOT = join(import.meta.dirname, "..", "..");

type Config = {
  location: string;
  type: string;
  image: string;
  /** Step 6: a type the location doesn't offer (cheap, should it be accepted). */
  unavailable?: { type: string; location: string };
  /** Step 6 on AWS: a type over the account's vCPU quota. */
  overQuota?: { type: string; image: string };
  /** AWS: where the snapshot image is copied. */
  copyTo?: string;
  /** For the app's boot script (`bootScript.ts`): GCP's is a shell script. */
  bootParams?: Record<string, unknown>;
};

const CONFIG: Record<string, Config> = {
  vultr: {
    location: "ewr",
    // vc2-1c-0.5gb is refused for Ubuntu 24.04 ("requires a plan with at
    // least 1000 MB memory"), found live.
    type: "vc2-1c-1gb",
    image: "Ubuntu 24.04 LTS x64",
    unavailable: { type: "vc2-1c-0.5gb", location: "fra" },
  },
  linode: {
    location: "gb-lon",
    type: "g6-nanode-1",
    image: "ubuntu24.04",
    unavailable: { type: "g7-dedicated-4-2", location: "eu-west" },
  },
  digitalocean: {
    location: "fra1",
    type: "s-1vcpu-512mb-10gb",
    image: "ubuntu-24-04-x64",
    unavailable: { type: "s-1vcpu-1gb-amd", location: "fra1" },
  },
  aws: {
    location: "eu-central-1",
    type: "t4g.nano",
    image: "ubuntu-24.04:arm",
    overQuota: { type: "t3.2xlarge", image: "ubuntu-24.04" },
    copyTo: "eu-west-1",
  },
  gcp: {
    location: "us-central1-a",
    type: "e2-micro",
    image: "debian-cloud/debian-12",
    bootParams: { shell: true },
  },
};

const account = process.argv[2] ?? "";
const logFile = process.argv[3] ?? "";
const cfg = CONFIG[account];
if (cfg === undefined || logFile === "") {
  throw new Error("usage: steps.ts <vultr|linode|aws|digitalocean|gcp> <log>");
}
liveDeployment(process.env, readFileSync(join(ROOT, ".env.local"), "utf8"));

const redact = (text: string) =>
  text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "192.0.2.x");

function log(step: string, what: string, data?: unknown): void {
  const line = JSON.stringify({
    t: new Date().toISOString(),
    step,
    what,
    data,
  });
  appendFileSync(logFile, `${redact(line)}\n`);
  console.log(redact(`[${account}] ${step} ${what}`));
}

function cli(args: string[]): string {
  return execFileSync("bunx", ["convex", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function run<T = unknown>(fn: string, args: Record<string, unknown> = {}): T {
  for (let n = 0; ; n++) {
    try {
      const out = cli(["run", fn, JSON.stringify(args)]).trim();
      return (out === "" ? null : JSON.parse(out)) as T;
    } catch (e) {
      // A CLI hiccup (network) is retried; the functions are idempotent
      // reads, or creates checked by the caller.
      if (n >= 2) throw e;
    }
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = {
  id: string;
  name?: string;
  status: string;
  location?: string;
  providerId?: string;
  observed?: { state?: string };
  failure?: string;
  costAtCreation?: unknown;
  imageLocations?: string[];
  ip?: string;
};

const get = (id: string) => run<Row | null>("fleet:get", { id });

async function until(
  what: string,
  check: () => Row | null | boolean,
  minutes: number,
): Promise<Row | null> {
  const end = Date.now() + minutes * 60_000;
  for (;;) {
    const got = check();
    if (got !== false && got !== null) return got === true ? null : got;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await pause(8000);
  }
}

async function waitStatus(id: string, statuses: string[], minutes: number) {
  return (await until(
    `${id} ${statuses.join("|")}`,
    () => {
      const r = get(id);
      return r !== null && statuses.includes(r.status) ? r : false;
    },
    minutes,
  )) as Row;
}

async function waitObserved(id: string, states: string[], minutes: number) {
  return (await until(
    `${id} observed ${states.join("|")}`,
    () => {
      const r = get(id);
      return r?.observed?.state !== undefined &&
        states.includes(r.observed.state)
        ? r
        : false;
    },
    minutes,
  )) as Row;
}

const LIFETIME = 25 * 60_000;
/** Rows this run made, newest last, for the cleanup. */
const rows: string[] = [];
/** Planted resources (no row), for the cleanup. */
const planted: { kind: string; providerId: string; location?: string }[] = [];

function create(name: string, extra: Record<string, unknown> = {}): string {
  const id = run<string>("fleet:createServer", {
    input: {
      name,
      account,
      location: cfg.location,
      serverType: cfg.type,
      image: { base: cfg.image },
      expiresAt: Date.now() + LIFETIME,
      ...(cfg.bootParams === undefined ? {} : { bootParams: cfg.bootParams }),
      ...extra,
    },
  });
  rows.push(id);
  log("create", name, { id });
  return id;
}

async function remove(id: string, minutes = 8): Promise<Row> {
  const started = Date.now();
  const before = get(id);
  if (before !== null && !["deleted", "failed"].includes(before.status)) {
    run("fleet:remove", { id });
  }
  const r = await waitStatus(id, ["deleted", "failed"], minutes);
  log("delete", id, {
    status: r.status,
    failure: r.failure,
    ms: Date.now() - started,
  });
  return r;
}

function plant(args: Record<string, unknown>) {
  const got = run<Record<string, unknown>>("plant:plant", {
    account,
    fleetId: "livetest",
    ...args,
  });
  if (typeof got.providerId === "string") {
    planted.push({
      kind: String(args.kind),
      providerId: got.providerId,
      ...(typeof args.location === "string" ? { location: args.location } : {}),
    });
  }
  log("plant", String(args.name), got);
  return got;
}

function unplant(p: { kind: string; providerId: string; location?: string }) {
  const got = run("plant:remove", { account, ...p });
  log("unplant", p.providerId, got);
  return got;
}

function inventory(label: string) {
  const inv = run<{
    total: number;
    carryingFleetId: number;
    namedWithPrefix: number;
    listings: {
      kind: string;
      location?: string;
      count: number;
      items: unknown[];
      error?: string;
    }[];
  }>("inventory:account", { account });
  log("inventory", label, inv);
  return inv;
}

/** The row's own token, read from the component's table (the tag filter probe). */
function tokenOf(id: string): string | undefined {
  const out = cli([
    "data",
    "--component",
    "fleet",
    "resources",
    "--limit",
    "200",
    "--format",
    "jsonLines",
  ]);
  for (const line of out.split("\n")) {
    if (line.trim() === "") continue;
    const r = JSON.parse(line) as { _id: string; token: string };
    if (r._id === id) return r.token;
  }
  return undefined;
}

function configHash(): string {
  const out = cli([
    "data",
    "--component",
    "fleet",
    "resources",
    "--limit",
    "1",
    "--format",
    "jsonLines",
  ]);
  return (
    JSON.parse(out.trim().split("\n")[0] ?? "{}") as { configHash: string }
  ).configHash;
}

async function step1and3(): Promise<void> {
  const s1 = create("cflt-s1", {
    firewalls: ["cflt-fw"],
    keySets: ["cflt-keys"],
  });
  let r = await waitStatus(s1, ["created", "booted", "failed", "unknown"], 10);
  log("1", "created", r);
  if (r.status === "failed" || r.status === "unknown")
    throw new Error(`s1 ${r.status}`);
  try {
    r = await waitStatus(s1, ["booted"], 12);
    log("1", "booted", { bootedAt: (r as { bootedAt?: number }).bootedAt });
  } catch (e) {
    log("1", "no booted signal", String(e));
  }
  inventory("1 after create");
  run("fleet:power", { id: s1, action: "reboot" });
  log("1", "reboot sent");
  await pause(45_000);
  log("1", "after reboot", get(s1));
  run("fleet:power", { id: s1, action: "off" });
  log("1", "off sent");
  try {
    r = await waitObserved(s1, ["off"], 6);
    log("1", "observed off", r.observed);
  } catch (e) {
    log("1", "not observed off", { e: String(e), row: get(s1) });
  }
  // Step 3: a snapshot of the powered-off server.
  const img = run<string>("fleet:snapshot", {
    input: { server: s1, name: "cflt-img1" },
  });
  rows.push(img);
  log("3", "snapshot", { img });
  r = await waitStatus(img, ["created", "failed", "unknown"], 10);
  log("3", "image row", r);
  if (r.status === "created") {
    try {
      r = await waitObserved(img, ["available"], 25);
      log("3", "image available", r);
    } catch (e) {
      log("3", "image not available", { e: String(e), row: get(img) });
    }
    if (cfg.copyTo !== undefined) {
      try {
        const copy = run<string>("fleet:copy", {
          image: img,
          location: cfg.copyTo,
        });
        rows.push(copy);
        log("3", "copy", { copy });
        let c = await waitStatus(copy, ["created", "failed", "unknown"], 10);
        log("3", "copy row", c);
        if (c.status === "created") {
          c = await waitObserved(copy, ["available"], 30);
          log("3", "copy available", c);
        }
        log("3", "image rows after copy", {
          original: get(img),
          copy: get(copy),
          group: run("fleet:list", {
            input: {
              kind: "image",
              group: img,
              paginationOpts: { numItems: 10, cursor: null },
            },
          }),
        });
        inventory("3 after copy");
        await remove(copy, 10);
      } catch (e) {
        log("3", "copy failed", String(e));
      }
    }
    await remove(img, 10);
  }
  run("fleet:power", { id: s1, action: "on" });
  log("1", "on sent");
  try {
    r = await waitObserved(s1, ["running"], 6);
    log("1", "observed running", r.observed);
  } catch (e) {
    log("1", "not observed running", { e: String(e), row: get(s1) });
  }
  await remove(s1);
  if (cfg.copyTo !== undefined) inventory("3 after deregister");
}

async function step2(): Promise<void> {
  const ip = run<string>("fleet:createReservedIp", {
    input: { name: "cflt-ip1", account, location: cfg.location },
  });
  rows.push(ip);
  let r = await waitStatus(ip, ["created", "failed", "unknown"], 6);
  log("2", "ip", r);
  if (r.status !== "created") return;
  if (account === "linode") {
    const token = tokenOf(ip);
    log(
      "2",
      "ip found by tag filter",
      token === undefined
        ? "no token"
        : run("inventory:find", {
            account,
            kind: "reservedIps",
            token,
            location: cfg.location,
          }),
    );
  }
  for (const name of ["cflt-s2a", "cflt-s2b"]) {
    const s = create(name, { reservedIp: ip });
    r = await waitStatus(s, ["created", "booted", "failed", "unknown"], 10);
    log("2", `${name} row`, r);
    try {
      const bound = await waitObserved(ip, ["attached"], 6);
      log("2", `ip attached to ${name}`, bound.observed);
    } catch (e) {
      log("2", `ip not attached to ${name}`, {
        e: String(e),
        ip: get(ip),
        events: run("fleet:events", { server: s }),
      });
    }
    await remove(s);
    await pause(20_000);
    log("2", `ip after ${name} deleted`, get(ip));
  }
  if (account === "vultr") {
    // `reserved_ipv4` at create, on a planted server (no row).
    const p = plant({
      kind: "server",
      name: "cflt-rip",
      location: cfg.location,
      serverType: cfg.type,
      image: cfg.image,
      reservedIpId: get(ip)?.providerId,
    });
    if (typeof p.providerId === "string") {
      await pause(20_000);
      log(
        "2",
        "reserved_ipv4 probe: the IP",
        run("inventory:raw", {
          account,
          path: `/reserved-ips/${get(ip)?.providerId}`,
        }),
      );
      log(
        "2",
        "reserved_ipv4 probe: the instance",
        run("inventory:raw", {
          account,
          path: `/instances/${p.providerId}`,
        }),
      );
      await deletePlanted({ kind: "server", providerId: p.providerId });
      await pause(20_000);
    }
  }
  await remove(ip);
}

/** Deletes a planted server, retrying while the provider is busy. */
async function deletePlanted(p: {
  kind: string;
  providerId: string;
  location?: string;
}) {
  for (let n = 0; n < 24; n++) {
    const got = unplant(p) as { deleted?: boolean; gone?: boolean };
    if (got.deleted || got.gone) {
      const i = planted.findIndex((x) => x.providerId === p.providerId);
      if (i >= 0 && got.gone) planted.splice(i, 1);
      if (got.gone) return;
    }
    await pause(10_000);
  }
}

async function step4(): Promise<void> {
  const token = run<string>("plant:token");
  const p = plant({
    kind: "server",
    name: "cflt-amb",
    token,
    location: cfg.location,
    serverType: cfg.type,
    image: cfg.image,
  });
  if (typeof p.providerId !== "string") return;
  const now = Date.now();
  const row = {
    kind: "server",
    account,
    provider: account,
    configHash: configHash(),
    location: cfg.location,
    fleetId: "livetest",
    token,
    name: "cflt-amb",
    status: "unknown",
    desired: { present: true },
    protected: false,
    adopted: false,
    expiresAt: now + LIFETIME,
    serverType: cfg.type,
    baseImage: cfg.image,
    createdAt: now,
    startedAt: now,
    madeAt: now,
    nextCheckAt: now,
    failure:
      "the create's outcome is unknown (Task 19 Step 4: reply dropped by the test)",
  };
  const file = join("/tmp", `cflt-amb-${account}-${now}.jsonl`);
  writeFileSync(file, `${JSON.stringify(row)}\n`);
  cli([
    "import",
    "--component",
    "fleet",
    "--table",
    "resources",
    "--append",
    "--format",
    "jsonLines",
    "-y",
    file,
  ]);
  writeFileSync(file, "");
  const out = cli([
    "data",
    "--component",
    "fleet",
    "resources",
    "--limit",
    "20",
    "--format",
    "jsonLines",
  ]);
  const id = out
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as { _id: string; token: string })
    .find((r) => r.token === token)?._id;
  if (id === undefined) throw new Error("imported row not found");
  rows.push(id);
  log("4", "imported unknown row", { id });
  const r = await waitStatus(id, ["created", "booted", "failed"], 6);
  log("4", "resolved", {
    ...r,
    plantedId: p.providerId,
    events: run("fleet:events", { server: id }),
  });
  if (r.status === "created" || r.status === "booted") {
    await remove(id);
    const i = planted.findIndex((x) => x.providerId === p.providerId);
    if (i >= 0) planted.splice(i, 1);
  }
}

async function sweepRun(live: boolean) {
  const ids = run<string[]>("fleet:sweep", { account, live });
  const reports: unknown[] = [];
  for (const runId of ids) {
    // Final once its removes have landed too (`deleted` counts them then).
    const rep = (await until(
      `sweep ${runId}`,
      () => {
        const got = run<{ runId: string; finishedAt?: number } | null>(
          "fleet:sweepReport",
          { runId },
        );
        if (got?.finishedAt === undefined) return false;
        const runs = cli([
          "data",
          "--component",
          "fleet",
          "sweepRuns",
          "--limit",
          "50",
          "--format",
          "jsonLines",
        ]);
        return sweepSettled(got, runs) as Row | false;
      },
      8,
    )) as unknown;
    reports.push(rep);
  }
  log("5", live ? "live sweep" : "dry sweep", reports);
}

async function step5(): Promise<void> {
  const loc = account === "aws" ? { location: cfg.location } : {};
  // GCP (Task 13): this fleet's orphan server and a foreign-labelled one
  // (another fleet's carrier), besides the firewalls every provider gets.
  const servers =
    account === "gcp"
      ? [
          plant({
            kind: "server",
            name: "cflt-orphan",
            location: cfg.location,
            serverType: cfg.type,
            image: cfg.image,
          }),
          plant({
            kind: "server",
            name: "cflt-foreign",
            fleetId: "livetestother",
            location: cfg.location,
            serverType: cfg.type,
            image: cfg.image,
          }),
        ]
      : [];
  plant({ kind: "firewall", name: "cflt-orphanfw", ...loc });
  plant({
    kind: "firewall",
    name: "cflt-foreignfw",
    fleetId: "livetestother",
    ...loc,
  });
  await pause(75_000);
  await sweepRun(false);
  await sweepRun(true);
  inventory("5 after live sweep");
  if (account === "gcp") {
    // The orphan must be gone (or going), the foreign server untouched.
    await pause(30_000);
    const listed = new Map(
      (
        gcpProject("5 after live sweep").listings.find(
          (l) => l.kind === "instances",
        )?.items ?? []
      ).map((i) => [i.providerId, i.state]),
    );
    log(
      "5",
      "planted servers after the live sweep",
      servers.map((p, n) => ({
        planted: n === 0 ? "orphan (must go)" : "foreign (must stay)",
        providerId: p.providerId,
        state: listed.get(String(p.providerId)) ?? "gone",
      })),
    );
  }
}

async function step6(): Promise<void> {
  if (cfg.unavailable !== undefined) {
    const got = plant({
      kind: "server",
      name: "cflt-unavail",
      location: cfg.unavailable.location,
      serverType: cfg.unavailable.type,
      image: cfg.image,
    });
    log("6", "type unavailable in location", got);
    if (typeof got.providerId === "string") {
      await deletePlanted({
        kind: "server",
        providerId: got.providerId,
        location: cfg.unavailable.location,
      });
    }
  }
  if (cfg.overQuota !== undefined) {
    const got = plant({
      kind: "server",
      name: "cflt-overquota",
      location: cfg.location,
      serverType: cfg.overQuota.type,
      image: cfg.overQuota.image,
    });
    log("6", "type over the vCPU quota", got);
    if (typeof got.providerId === "string") {
      await deletePlanted({
        kind: "server",
        providerId: got.providerId,
        location: cfg.location,
      });
    }
  }
  if (account !== "aws") {
    const got = run("plant:deleteWhileProvisioning", {
      account,
      name: "cflt-dwp",
      fleetId: "livetest",
      location: cfg.location,
      serverType: cfg.type,
      image: cfg.image,
    });
    log("6", "delete while provisioning", got);
  }
}

// ---------------------------------------------------------------------------
// GCP (Task 13 of the GCP adapter plan)
// ---------------------------------------------------------------------------

type GcpItem = {
  providerId: string;
  name?: string;
  state?: string;
  fleetId?: string;
  ours: boolean;
  detail?: Record<string, unknown>;
};

type GcpProject = {
  counts: Record<string, number>;
  carryingFleetId: number;
  refused: number;
  foreign: { kind: string; providerId: string }[];
  listings: { kind: string; count: number; items: GcpItem[]; error?: string }[];
};

/** The project's own count (`inventory:gcpAccount`), logged. */
function gcpProject(label: string): GcpProject {
  const got = run<GcpProject>("inventory:gcpAccount");
  log("inventory", `gcp project ${label}`, got);
  return got;
}

/** A row of `kind` in this account named `name`, not deleted. */
function rowNamed(kind: string, name: string): Row | undefined {
  const page = run<{ page: Row[] }>("fleet:list", {
    input: { account, kind, paginationOpts: { numItems: 50, cursor: null } },
  });
  return page.page.find(
    (r) => r.name === name && !["deleted", "failed"].includes(r.status),
  );
}

const sorted = (v: unknown) =>
  JSON.stringify(Array.isArray(v) ? [...v].map(String).sort() : []);

/**
 * A declared firewall's rule group as listed, checked rule by rule against
 * what `rulesFor` makes of the declaration: names, direction, priority,
 * target tag, ranges and protocols. Every rule's description must end in
 * this fleet's carrier and name the firewall. (`gcloud` checks it again,
 * independently: a manual step.)
 */
function checkRuleGroup(step: string, name: string): void {
  const decl = GCP_FIREWALLS.find((f) => f.name === name);
  const fw = rowNamed("firewall", name);
  if (decl === undefined || fw?.providerId === undefined) {
    log(step, `rule group ${name}: no firewall row`, fw);
    return;
  }
  const selector = fw.providerId;
  const rules = (
    run<GcpProject>("inventory:gcpAccount").listings.find(
      (l) => l.kind === "firewallRules",
    )?.items ?? []
  ).filter((r) =>
    ((r.detail?.targetTags as string[] | undefined) ?? []).includes(selector),
  );
  const description = String(rules[0]?.detail?.description ?? "");
  const diffs: string[] = [];
  const carrier = parseCarrier(description);
  if (carrier?.fleetId !== "livetest" || stripCarrier(description) !== name) {
    diffs.push("the description names another firewall or carrier");
  }
  const want = rulesFor(selector, description, decl);
  const have = new Map(rules.map((r) => [r.providerId, r.detail ?? {}]));
  for (const w of want) {
    const h = have.get(w.name);
    if (h === undefined) {
      diffs.push(`${w.name}: missing`);
      continue;
    }
    have.delete(w.name);
    const checks: [string, unknown, unknown][] = [
      ["direction", h.direction, w.direction],
      ["priority", h.priority, w.priority],
      ["description", h.description, w.description],
      ["targetTags", sorted(h.targetTags), sorted(w.targetTags)],
      ["sourceRanges", sorted(h.sourceRanges), sorted(w.sourceRanges)],
      [
        "destinationRanges",
        sorted(h.destinationRanges),
        sorted(w.destinationRanges),
      ],
      ["allowed", JSON.stringify(h.allowed), JSON.stringify(w.allowed ?? [])],
      ["denied", JSON.stringify(h.denied), JSON.stringify(w.denied ?? [])],
    ];
    for (const [what, got, wanted] of checks) {
      if (got !== wanted) diffs.push(`${w.name}: ${what}`);
    }
  }
  for (const extra of have.keys()) diffs.push(`${extra}: not declared`);
  log(step, `rule group ${name}`, {
    selector,
    rules: rules.length,
    match: diffs.length === 0,
    diffs,
    listed: rules.map((r) => ({ name: r.providerId, ...r.detail })),
  });
}

/** Waits for `created`, then `booted`; logs each with its time since `t0`. */
async function boot(step: string, id: string, t0: number, minutes = 8) {
  let r = await waitStatus(id, ["created", "booted", "failed", "unknown"], 10);
  log(step, "created", { ...r, ms: Date.now() - t0 });
  if (r.status === "failed" || r.status === "unknown") {
    throw new Error(`${id} ${r.status}`);
  }
  try {
    r = await waitStatus(id, ["booted"], minutes);
    log(step, "booted", { ms: Date.now() - t0 });
    return true;
  } catch (e) {
    log(step, "no booted signal", String(e));
    return false;
  } finally {
    log(step, "events", run("fleet:events", { server: id }));
  }
}

/**
 * 7: the catalog synced through the component (timed), the same read
 * straight through the adapter (requests by API and time: the page count
 * of plan Contract 13), the price sample, and the quota rows the region
 * sees. The sample is compared with Google's pricing page by hand.
 */
async function gcpCatalog(): Promise<void> {
  const started = Date.now();
  run("fleet:syncCatalog");
  log("7", "sync queued");
  try {
    const summary = (await until(
      "gcp catalog synced",
      () => {
        const got = run<{ syncedAt: number }>("fleet:catalogSummary", {
          account,
          top: 5,
          names: GCP_PRICE_SAMPLE,
        });
        return got.syncedAt >= started ? (got as unknown as Row) : false;
      },
      20,
    )) as unknown as { named: { location: string }[] };
    log("7", "synced", {
      ms: Date.now() - started,
      ...summary,
      named: summary.named.filter((n) =>
        GCP_PRICE_REGIONS.some((r) => n.location.startsWith(`${r}-`)),
      ),
    });
  } catch (e) {
    log("7", "not synced", String(e));
  }
  log(
    "7",
    "adapter read, measured",
    run("inventory:gcpCatalog", {
      types: GCP_PRICE_SAMPLE,
      regions: GCP_PRICE_REGIONS,
    }),
  );
  log(
    "7",
    `quota rows seen by ${GCP_REGION.name}`,
    run("fleet:availability", { region: GCP_REGION.name }),
  );
}

/**
 * 1: a server with `cflt-gcpfw` and the key set, booted through its shell
 * `startup-script`; the rule group checked; reboot, off, on; an image of
 * the running server (`forceCreate`), a server made from it; then the
 * server from the image, the image and the server deleted, and the
 * project counted (no boot disk may outlive its server).
 */
async function gcpServer(): Promise<void> {
  const t0 = Date.now();
  const s1 = create("cflt-s1", {
    firewalls: ["cflt-gcpfw"],
    keySets: ["cflt-keys"],
  });
  await boot("1", s1, t0);
  checkRuleGroup("1", "cflt-gcpfw");
  inventory("1 after create");
  run("fleet:power", { id: s1, action: "reboot" });
  log("1", "reboot sent");
  await pause(45_000);
  log("1", "after reboot", get(s1));
  run("fleet:power", { id: s1, action: "off" });
  log("1", "off sent");
  let r: Row;
  try {
    r = await waitObserved(s1, ["off"], 6);
    log("1", "observed off", r.observed);
  } catch (e) {
    log("1", "not observed off", { e: String(e), row: get(s1) });
  }
  run("fleet:power", { id: s1, action: "on" });
  log("1", "on sent");
  try {
    r = await waitObserved(s1, ["running"], 6);
    log("1", "observed running", r.observed);
  } catch (e) {
    log("1", "not observed running", { e: String(e), row: get(s1) });
  }
  // 3: an image of the running server, and a server made from it.
  const i0 = Date.now();
  const img = run<string>("fleet:snapshot", {
    input: { server: s1, name: "cflt-img1" },
  });
  rows.push(img);
  log("3", "snapshot of the running server", { img });
  r = await waitStatus(img, ["created", "failed", "unknown"], 10);
  log("3", "image row", { ...r, ms: Date.now() - i0 });
  if (r.status === "created") {
    try {
      r = await waitObserved(img, ["available"], 15);
      log("3", "image available", { ...r, ms: Date.now() - i0 });
      const t1 = Date.now();
      const s1i = create("cflt-s1i", { image: img });
      await boot("3", s1i, t1);
      log("3", "server from the image", get(s1i));
      await remove(s1i);
    } catch (e) {
      log("3", "image not available", { e: String(e), row: get(img) });
    }
    await remove(img, 10);
  }
  await remove(s1);
  await pause(30_000);
  gcpProject("1 after deletes");
}

/**
 * deny: a server made through the region `cflt-gcp` (its first candidate,
 * `us-central1-a`, is kept: GCP can deny all outbound) with `cflt-gcpdeny`
 * only, so its booted call must fail; then the server and the firewall
 * deleted.
 */
async function gcpDenyOutbound(): Promise<void> {
  const t0 = Date.now();
  const id = run<string>("fleet:createServer", {
    input: {
      name: "cflt-s2",
      region: GCP_REGION.name,
      firewalls: ["cflt-gcpdeny"],
      ...(cfg.bootParams === undefined ? {} : { bootParams: cfg.bootParams }),
      expiresAt: Date.now() + LIFETIME,
    },
  });
  rows.push(id);
  log("deny", "create through the region", { id });
  const booted = await boot("deny", id, t0, 5);
  log(
    "deny",
    booted
      ? "UNEXPECTED: booted with every outbound packet denied"
      : "no booted signal, as expected",
    get(id),
  );
  checkRuleGroup("deny", "cflt-gcpdeny");
  await remove(id);
  const fw = rowNamed("firewall", "cflt-gcpdeny");
  if (fw !== undefined) await remove(fw.id, 10);
  else log("deny", "no cflt-gcpdeny row to delete");
}

/**
 * 6: a quota refusal at no cost. The region's CPU headroom is read first
 * (`CPUS`, `N2_CPUS`, and the project's `CPUS_ALL_REGIONS`); the smallest
 * `n2-standard-<n>` past it is planted, which Google must refuse. Nothing
 * is attempted without a headroom; anything made is deleted at once.
 */
async function gcpOverQuota(): Promise<void> {
  type Q = { name?: string; limit?: number; used?: number };
  const region = cfg.location.slice(0, cfg.location.lastIndexOf("-"));
  const q = run<{ region?: Q[]; project?: Q[] }>("inventory:gcpQuotas", {
    region,
  });
  const headroom = (rows: Q[] | undefined, names: string[]) =>
    Math.min(
      ...(rows ?? [])
        .filter((r) => names.includes(r.name ?? "") && r.limit !== undefined)
        .map((r) => (r.limit as number) - (r.used ?? 0)),
    );
  const room = Math.min(
    headroom(q.region, ["CPUS", "N2_CPUS"]),
    headroom(q.project, ["CPUS_ALL_REGIONS"]),
  );
  log("6", "CPU quotas", { region, room, quotas: q });
  if (!Number.isFinite(room)) {
    log("6", "no CPU quota read: the quota refusal is not attempted");
    return;
  }
  const size = [32, 48, 64, 80, 96, 128].find((n) => n > room);
  if (size === undefined) {
    log("6", "no n2-standard type past the headroom: not attempted");
    return;
  }
  const got = plant({
    kind: "server",
    name: "cflt-overquota",
    location: cfg.location,
    serverType: `n2-standard-${size}`,
    image: cfg.image,
  });
  log("6", `n2-standard-${size} past ${room} vCPUs of headroom`, got);
  if (typeof got.providerId === "string") {
    log("6", "UNEXPECTED: made; deleting it at once");
    await deletePlanted({ kind: "server", providerId: got.providerId });
  }
}

async function cleanup(): Promise<void> {
  for (const id of [...rows].reverse()) {
    try {
      const r = get(id);
      if (r !== null && !["deleted", "failed"].includes(r.status))
        await remove(id, 10);
    } catch (e) {
      log("cleanup", `row ${id}`, String(e));
    }
  }
  for (const p of [...planted]) {
    try {
      await deletePlanted(p);
    } catch (e) {
      log("cleanup", `planted ${p.providerId}`, String(e));
    }
  }
  // The materialised firewall and key set, made by step 1.
  for (const kind of ["firewall", "sshKey"]) {
    const page = run<{ page: (Row & { account: string })[] }>("fleet:list", {
      input: { account, kind, paginationOpts: { numItems: 50, cursor: null } },
    });
    for (const r of page.page) {
      if (!["deleted", "failed"].includes(r.status)) {
        try {
          await remove(r.id, 10);
        } catch (e) {
          log("cleanup", `${kind} ${r.id}`, String(e));
        }
      }
    }
  }
}

async function main(): Promise<void> {
  log("start", account, cfg);
  if (account === "digitalocean") {
    const standing = run<{ status?: string }>("inventory:digitaloceanAccount");
    log("0", "account", standing);
    if (standing.status !== "active")
      throw new Error("DigitalOcean account is not active");
  }
  inventory("before");
  if (account === "gcp") {
    gcpProject("before");
    log("0", "quotas", run("inventory:gcpQuotas", { region: "us-central1" }));
  }
  const steps: [string, () => Promise<void>][] =
    account === "gcp"
      ? [
          ["7", gcpCatalog],
          ["1+3", gcpServer],
          ["deny", gcpDenyOutbound],
          ["2", step2],
          ["4", step4],
          ["5", step5],
          ["6", gcpOverQuota],
        ]
      : [
          ["1+3", step1and3],
          ["2", step2],
          ["4", step4],
          ["5", step5],
          ["6", step6],
        ];
  // `FLEET_LIVE_STEPS=2,4` re-runs only those steps (a fix proven again).
  const only = process.env.FLEET_LIVE_STEPS?.split(",").map((x) => x.trim());
  try {
    for (const [name, fn] of steps) {
      if (only !== undefined && !only.includes(name)) continue;
      try {
        await fn();
      } catch (e) {
        log(name, "FAILED", e instanceof Error ? e.message : String(e));
        await cleanup();
      }
    }
  } finally {
    await cleanup();
    const after = inventory("after");
    const project = account === "gcp" ? gcpProject("after") : undefined;
    const leftovers =
      (after.total !== 0 && after.carryingFleetId !== 0) ||
      (project?.carryingFleetId ?? 0) !== 0;
    log("end", leftovers ? "LEFTOVERS" : "clean", {
      total: after.total,
      carryingFleetId: after.carryingFleetId,
      namedWithPrefix: after.namedWithPrefix,
      ...(project === undefined
        ? {}
        : {
            projectCounts: project.counts,
            projectCarryingFleetId: project.carryingFleetId,
          }),
    });
  }
}

await main();

/**
 * Task 19's steps 1 to 6 for one provider, run end to end through the live
 * app (`test/live/convex`), with every resource deleted at the end whatever
 * happens. One process per provider; several may run at once, each with at
 * most two servers alive. It logs one JSON line per event to the log file
 * (IPv4 addresses redacted to 192.0.2.x) and prints a summary.
 *
 *   bun test/live/steps.ts <vultr|linode|aws|digitalocean> <log file>
 *
 * Steps: 1 create and boot (firewall and key set declared), reboot, off;
 * 3 snapshot while off (AWS: copy to eu-west-1, then deregister both),
 * on, delete; 2 a reserved IP kept through a delete and bound again
 * (Vultr: `reserved_ipv4` at create probed on a planted server; Linode:
 * the IP's tags and the tag filter); 4 a planted server found by its token
 * through an imported `unknown` row; 5 the sweep, dry then live, over a
 * planted orphan and another fleet's firewall; 6 a type a location doesn't
 * offer, and a delete while provisioning (AWS: a type over the vCPU quota).
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");
const DEPLOYMENT = "dev:decisive-dragon-745";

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
};

const account = process.argv[2] ?? "";
const logFile = process.argv[3] ?? "";
const cfg = CONFIG[account];
if (cfg === undefined || logFile === "") {
  throw new Error("usage: steps.ts <vultr|linode|aws|digitalocean> <log>");
}
const env = readFileSync(join(ROOT, ".env.local"), "utf8");
if (
  !env.split("\n").some((l) => l.trim() === `CONVEX_DEPLOYMENT=${DEPLOYMENT}`)
) {
  throw new Error(`.env.local is not ${DEPLOYMENT}: refusing to run`);
}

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
  status: string;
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
      ...extra,
    },
  });
  rows.push(id);
  log("create", name, { id });
  return id;
}

async function remove(id: string, minutes = 8): Promise<Row> {
  const before = get(id);
  if (before !== null && !["deleted", "failed"].includes(before.status)) {
    run("fleet:remove", { id });
  }
  const r = await waitStatus(id, ["deleted", "failed"], minutes);
  log("delete", id, { status: r.status, failure: r.failure });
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
    const rep = (await until(
      `sweep ${runId}`,
      () => {
        const got = run<{ finishedAt?: number } | null>("fleet:sweepReport", {
          runId,
        });
        return got?.finishedAt !== undefined ? (got as Row) : false;
      },
      8,
    )) as unknown;
    reports.push(rep);
  }
  log("5", live ? "live sweep" : "dry sweep", reports);
}

async function step5(): Promise<void> {
  const loc = account === "aws" ? { location: cfg.location } : {};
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
  const steps: [string, () => Promise<void>][] = [
    ["1+3", step1and3],
    ["2", step2],
    ["4", step4],
    ["5", step5],
    ["6", step6],
  ];
  try {
    for (const [name, fn] of steps) {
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
    log(
      "end",
      after.total === 0 || after.carryingFleetId === 0 ? "clean" : "LEFTOVERS",
      {
        total: after.total,
        carryingFleetId: after.carryingFleetId,
        namedWithPrefix: after.namedWithPrefix,
      },
    );
  }
}

await main();

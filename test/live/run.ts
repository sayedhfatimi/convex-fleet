/**
 * Task 19's live-test driver. It runs the live app's functions
 * (`test/live/convex`) on the throwaway `convex-fleet-livetest` dev
 * deployment through `bunx convex run`, and prints JSON. It refuses any
 * other deployment, and never prints a secret: the functions it calls
 * return none.
 *
 * Deploying the app (once per change, from the repo root):
 *   1. point `convex.json`'s `functions` at `test/live/convex` (never
 *      committed: the repo's functions dir stays `example/convex`);
 *   2. `bunx convex dev --once --typecheck enable --tail-logs disable`.
 *
 * Commands:
 *   bun test/live/run.ts inventory <account> [prefix]  every resource the account holds
 *   bun test/live/run.ts inventory-all                 the five accounts' totals
 *   bun test/live/run.ts do-account                    DigitalOcean's account status
 *   bun test/live/run.ts sync                          queue a catalog sync of every account
 *   bun test/live/run.ts catalog <account> [type…]     cheapest types, and the named ones
 *   bun test/live/run.ts aws-catalog                   AWS offerings, prices and quotas
 *   bun test/live/run.ts get <id>                      a row
 *   bun test/live/run.ts events [id]                   events, newest first
 *   bun test/live/run.ts wait <id> <status>[,<status>…] [minutes]
 *                                                      poll a row until it reaches a status
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");
const DEPLOYMENT = "dev:decisive-dragon-745";
const ACCOUNTS = ["hetzner", "vultr", "linode", "digitalocean", "aws"];
const AWS_TYPES = [
  "t4g.nano",
  "t3.nano",
  "t3a.nano",
  "t4g.micro",
  "t3.micro",
  "t3a.micro",
];

/** Refuses to run against anything but the live-test deployment. */
function assertDeployment(): void {
  const env = readFileSync(join(ROOT, ".env.local"), "utf8");
  const line = env.split("\n").find((l) => l.startsWith("CONVEX_DEPLOYMENT="));
  const value = line?.slice("CONVEX_DEPLOYMENT=".length).split("#")[0]?.trim();
  if (value !== DEPLOYMENT) {
    throw new Error(
      `.env.local names ${JSON.stringify(value)}, not ${DEPLOYMENT}: refusing to run`,
    );
  }
}

/** Runs one of the live app's functions and parses its JSON result. */
function run(fn: string, args: Record<string, unknown> = {}): unknown {
  const out = execFileSync(
    "bunx",
    ["convex", "run", fn, JSON.stringify(args)],
    { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  const text = out.trim();
  return text === "" ? null : JSON.parse(text);
}

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(argv: string[]): Promise<void> {
  assertDeployment();
  const [command, ...rest] = argv;
  switch (command) {
    case "inventory":
      print(
        run("inventory:account", {
          account: rest[0],
          ...(rest[1] === undefined ? {} : { prefix: rest[1] }),
        }),
      );
      return;
    case "inventory-all":
      for (const account of ACCOUNTS) {
        const got = run("inventory:account", { account }) as {
          total: number;
          carryingFleetId: number;
          namedWithPrefix: number;
          refused: number;
        };
        print({
          account,
          total: got.total,
          carryingFleetId: got.carryingFleetId,
          namedWithPrefix: got.namedWithPrefix,
          refused: got.refused,
        });
      }
      return;
    case "do-account":
      print(run("inventory:digitaloceanAccount"));
      return;
    case "sync":
      run("fleet:syncCatalog");
      print({ queued: true });
      return;
    case "catalog":
      print(
        run("fleet:catalogSummary", {
          account: rest[0],
          top: 12,
          names: rest.slice(1),
        }),
      );
      return;
    case "aws-catalog":
      print(
        run("inventory:awsCatalog", {
          types: AWS_TYPES,
          locations: ["eu-central-1"],
        }),
      );
      return;
    case "get":
      print(run("fleet:get", { id: rest[0] }));
      return;
    case "events":
      print(
        run("fleet:events", rest[0] === undefined ? {} : { server: rest[0] }),
      );
      return;
    case "wait": {
      const [id, statuses, minutes] = rest;
      if (id === undefined || statuses === undefined) {
        throw new Error("wait <id> <status>[,<status>…] [minutes]");
      }
      const wanted = new Set(statuses.split(","));
      const until = Date.now() + Number(minutes ?? "10") * 60_000;
      for (;;) {
        const row = run("fleet:get", { id }) as { status?: string } | null;
        if (row?.status !== undefined && wanted.has(row.status)) {
          print(row);
          return;
        }
        if (Date.now() > until) {
          print(row);
          throw new Error(`timed out waiting for ${statuses}`);
        }
        await pause(10_000);
      }
    }
    default:
      throw new Error(
        `unknown command ${JSON.stringify(command)}; see the header of test/live/run.ts`,
      );
  }
}

await main(process.argv.slice(2));

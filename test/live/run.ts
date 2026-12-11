/**
 * Task 19's live-test driver. It runs the live app's functions
 * (`test/live/convex`) on a throwaway dev deployment through `bunx convex run`, and prints JSON. It refuses any
 * other deployment, and never prints a secret: the functions it calls
 * return none. `FLEET_LIVE_DEPLOYMENT` names the deployment (`dev:<name>`),
 * and `.env.local` must name the same one.
 *
 * Deploying the app (once per change, from the repo root):
 *   1. point `convex.json`'s `functions` at `test/live/convex` (never
 *      committed: the repo's functions dir stays `example/convex`);
 *   2. `bunx convex dev --once --typecheck enable --tail-logs disable`.
 *
 * Commands:
 *   bun test/live/run.ts inventory <account> [prefix]  every resource the account holds
 *   bun test/live/run.ts inventory-all                 the six accounts' totals
 *   bun test/live/run.ts do-account                    DigitalOcean's account status
 *   bun test/live/run.ts gcp-account                   the GCP project's own count (instances,
 *                                                      disks, addresses, rules, images, snapshots,
 *                                                      project metadata keys)
 *   bun test/live/run.ts gcp-quotas [region]           GCP project and region quotas (us-central1)
 *   bun test/live/run.ts gcp-catalog                   the GCP catalog read and measured, with
 *                                                      Task 13's price sample
 *   bun test/live/run.ts availability <region>         a declared region's candidates and quotas
 *   bun test/live/run.ts sync                          queue a catalog sync of every account
 *   bun test/live/run.ts catalog <account> [type…]     cheapest types, and the named ones
 *   bun test/live/run.ts aws-catalog                   AWS offerings, prices and quotas
 *   bun test/live/run.ts create <name> <account> <location> <type> <image> [json]
 *                                                      a server (base image), expiring in 25 min
 *   bun test/live/run.ts reserve <name> <account> <location>  a reserved IP
 *   bun test/live/run.ts snapshot <server> <name>      an image of a server
 *   bun test/live/run.ts copy <image> <location>       an image copied to a location
 *   bun test/live/run.ts power <id> on|off|reboot
 *   bun test/live/run.ts delete <id>
 *   bun test/live/run.ts rows <kind>                   every row of a kind
 *   bun test/live/run.ts sweep <account> [live]        one account's sweep (dry unless live)
 *   bun test/live/run.ts sweep-report <runId>
 *   bun test/live/run.ts token                         a fresh row token
 *   bun test/live/run.ts plant <json>                  a resource with no row (plant.ts)
 *   bun test/live/run.ts unplant <json>                delete a planted test resource
 *   bun test/live/run.ts raw <account> <path>          one read-only GET of the provider's API
 *                                                      (GCP: under the project, `/zones/…`)
 *   bun test/live/run.ts get <id>                      a row
 *   bun test/live/run.ts events [id]                   events, newest first
 *   bun test/live/run.ts wait <id> <status>[,<status>…] [minutes]
 *                                                      poll a row until it reaches a status
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GCP_PRICE_REGIONS, GCP_PRICE_SAMPLE } from "./convex/declared.js";
import { liveDeployment } from "./deployment.js";

const ROOT = join(import.meta.dirname, "..", "..");
const ACCOUNTS = ["hetzner", "vultr", "linode", "digitalocean", "aws", "gcp"];
/** Every resource the tests make is named with this. */
const PREFIX = "cflt-";
/** A server lives 25 minutes at most, as a backstop (the cost rules allow 30). */
const LIFETIME_MS = 25 * 60_000;

function named(name: string | undefined): string {
  if (name === undefined || !name.startsWith(PREFIX)) {
    throw new Error(`names start with ${PREFIX}`);
  }
  return name;
}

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
  liveDeployment(process.env, readFileSync(join(ROOT, ".env.local"), "utf8"));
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
        if (account === "gcp") {
          // The project's own count: what is no fleet's (the `default`
          // network's rules) is listed, to be seen unchanged.
          const own = run("inventory:gcpAccount") as {
            counts: Record<string, number>;
            carryingFleetId: number;
            refused: number;
            foreign: unknown[];
          };
          print({
            account: "gcp (project)",
            counts: own.counts,
            carryingFleetId: own.carryingFleetId,
            refused: own.refused,
            foreign: own.foreign,
          });
        }
      }
      return;
    case "do-account":
      print(run("inventory:digitaloceanAccount"));
      return;
    case "gcp-account":
      print(run("inventory:gcpAccount"));
      return;
    case "gcp-quotas":
      print(run("inventory:gcpQuotas", { region: rest[0] ?? "us-central1" }));
      return;
    case "gcp-catalog":
      print(
        run("inventory:gcpCatalog", {
          types: GCP_PRICE_SAMPLE,
          regions: GCP_PRICE_REGIONS,
        }),
      );
      return;
    case "availability":
      print(run("fleet:availability", { region: rest[0] }));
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
    case "create": {
      const [name, account, location, serverType, image, extra] = rest;
      print(
        run("fleet:createServer", {
          input: {
            name: named(name),
            account,
            location,
            serverType,
            image: { base: image },
            expiresAt: Date.now() + LIFETIME_MS,
            ...(extra === undefined ? {} : JSON.parse(extra)),
          },
        }),
      );
      return;
    }
    case "reserve": {
      const [name, account, location] = rest;
      print(
        run("fleet:createReservedIp", {
          input: { name: named(name), account, location },
        }),
      );
      return;
    }
    case "snapshot":
      print(
        run("fleet:snapshot", {
          input: { server: rest[0], name: named(rest[1]) },
        }),
      );
      return;
    case "copy":
      print(run("fleet:copy", { image: rest[0], location: rest[1] }));
      return;
    case "power":
      print(run("fleet:power", { id: rest[0], action: rest[1] }));
      return;
    case "delete":
      print(run("fleet:remove", { id: rest[0] }));
      return;
    case "rows": {
      const rows: unknown[] = [];
      let cursor: string | null = null;
      for (;;) {
        const page = run("fleet:list", {
          input: {
            kind: rest[0],
            paginationOpts: { numItems: 100, cursor },
          },
        }) as { page: unknown[]; isDone: boolean; continueCursor: string };
        rows.push(...page.page);
        if (page.isDone) break;
        cursor = page.continueCursor;
      }
      print(rows);
      return;
    }
    case "sweep":
      print(run("fleet:sweep", { account: rest[0], live: rest[1] === "live" }));
      return;
    case "sweep-report":
      print(run("fleet:sweepReport", { runId: rest[0] }));
      return;
    case "token":
      print(run("plant:token"));
      return;
    case "plant": {
      const args = JSON.parse(rest[0] ?? "{}") as { name?: string };
      named(args.name);
      print(run("plant:plant", args));
      return;
    }
    case "unplant":
      print(run("plant:remove", JSON.parse(rest[0] ?? "{}")));
      return;
    case "raw":
      print(run("inventory:raw", { account: rest[0], path: rest[1] }));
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

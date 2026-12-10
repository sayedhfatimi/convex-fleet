import {
  isProviderCallError,
  ProviderCallError,
} from "../../shared/classify.js";
import { carrierToken } from "../../shared/tokens.js";
import type {
  AdapterContext,
  CreateReservedIpInput,
  FleetAdapter,
  ListFilter,
  Page,
  ProviderReservedIp,
} from "../types.js";
import { api, listPage, numericId, orNull, seg } from "./http.js";

/**
 * Reserved IPs carry nothing: the model has only `ip`, `region`,
 * `droplet`, `locked` and `project_id` (the audit). So the carrier is
 * `none`, no token can find one, and a delete needs the row's stored fleet
 * id (`deleteOwned`). The model gives no creation time either.
 */
type RawReservedIp = {
  ip: string;
  region?: { slug?: string } | null;
  droplet?: { id?: number } | null;
};

function toIp(r: RawReservedIp): ProviderReservedIp {
  const ip: ProviderReservedIp = {
    providerId: r.ip,
    ip: r.ip,
    location: r.region?.slug ?? "",
    carrier: null,
  };
  if (typeof r.droplet?.id === "number") ip.serverId = String(r.droplet.id);
  return ip;
}

function getRaw(
  ctx: AdapterContext,
  id: string,
): Promise<{ reserved_ip: RawReservedIp }> {
  return api(ctx, "GET", `/reserved_ips/${seg(id)}`);
}

type RawAction = { action?: { id?: number; status?: string } };

function action(ctx: AdapterContext, id: string, body: object) {
  return api<RawAction>(ctx, "POST", `/reserved_ips/${seg(id)}/actions`, {
    body,
  });
}

/**
 * Waits for a reserved-IP action to complete (`ATTACH_POLL`'s bounds). An
 * `errored` action, or one still running after the last read, is a busy
 * `ProviderCallError`, so the caller's step is retried.
 */
async function settled(
  ctx: AdapterContext,
  id: string,
  started: RawAction,
): Promise<void> {
  let status = started.action?.status;
  const actionId = started.action?.id;
  for (let attempt = 1; status !== "completed"; attempt++) {
    if (status === "errored" || typeof actionId !== "number") {
      throw new ProviderCallError({
        status: 409,
        code: "reserved_ip_action_errored",
        message: `the reserved IP's ${status === "errored" ? "action errored" : "action has no id to follow"}; the delete is retried`,
      });
    }
    if (attempt > ATTACH_POLL.attempts) {
      throw new ProviderCallError({
        status: 409,
        code: "reserved_ip_action_running",
        message: `the reserved IP's action was still running after ${ATTACH_POLL.attempts} checks; the delete is retried`,
      });
    }
    await sleep(ATTACH_POLL.delayMs);
    const read = await api<RawAction>(
      ctx,
      "GET",
      `/reserved_ips/${seg(id)}/actions/${actionId}`,
    );
    status = read.action?.status;
  }
}

/** How long an attach waits for its droplet: the AWS attach's bounds. */
export const ATTACH_POLL = { attempts: 12, delayMs: 5000 };

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Whether the droplet is still `new` (being created; it refuses an assign). */
async function isNew(ctx: AdapterContext, droplet: number): Promise<boolean> {
  const { droplet: d } = await api<{ droplet: { status?: string } }>(
    ctx,
    "GET",
    `/droplets/${droplet}`,
  );
  return d.status === "new";
}

/** Busy (409): the droplet has not left `new`, so the attach is retried. */
function stillNew(reads: number): ProviderCallError {
  return new ProviderCallError({
    status: 409,
    code: "droplet_not_active",
    message: `the droplet was still new after ${reads} checks; the reserved IP is not assigned yet`,
  });
}

export const reservedIps: NonNullable<FleetAdapter["reservedIps"]> = {
  /** Reserved to the region; assigned later with an action (`attach`). */
  async create(ctx: AdapterContext, i: CreateReservedIpInput) {
    // Nothing on the IP can hold the carrier, but the ids are still checked.
    carrierToken(i.fleetId, i.token);
    const { reserved_ip } = await api<{ reserved_ip: RawReservedIp }>(
      ctx,
      "POST",
      "/reserved_ips",
      { body: { region: i.location } },
    );
    return toIp(reserved_ip);
  },

  async get(ctx: AdapterContext, id: string) {
    const got = await orNull(getRaw(ctx, id));
    return got === null ? null : toIp(got.reserved_ip);
  },

  async list(
    ctx: AdapterContext,
    f: ListFilter,
  ): Promise<Page<ProviderReservedIp>> {
    const page = await listPage<RawReservedIp>(
      ctx,
      "/reserved_ips",
      "reserved_ips",
      f.cursor,
    );
    const items = page.items
      .map(toIp)
      .filter((i) => f.location === undefined || i.location === f.location);
    return { ...page, items };
  },

  /** Nothing carries a token, so nothing is found, and nothing is asked. */
  async findByToken() {
    return null;
  },

  /**
   * Unassigns an assigned IP first, and waits for that action to finish:
   * a DELETE sent while it runs is answered 204 and does nothing (found
   * live, Task 19: the IP stayed, and its row went `deleted`). An unassign
   * that errors, or runs past the poll, is `busy`, and no DELETE is sent.
   * After the DELETE the IP is read again: still there is `busy` too, so
   * the delete is retried and a row never goes `deleted` over a live IP.
   */
  async delete(ctx: AdapterContext, id: string) {
    const got = await orNull(getRaw(ctx, id));
    if (got?.reserved_ip.droplet) {
      const reply = await action(ctx, id, { type: "unassign" });
      await settled(ctx, id, reply);
    }
    await api(ctx, "DELETE", `/reserved_ips/${seg(id)}`);
    if ((await orNull(getRaw(ctx, id))) !== null) {
      throw new ProviderCallError({
        status: 409,
        code: "reserved_ip_still_listed",
        message:
          "the reserved IP's delete was accepted, but the IP is still listed; the delete is retried",
      });
    }
  },

  /**
   * `afterReady`: reads the droplet until it has left `new` (bounded, as
   * the AWS attach is), then assigns. Still `new` after the last read is a
   * busy `ProviderCallError`, so the attach step is retried. A 422 on the
   * assign while the droplet is still `new` is busy too; any other 422
   * stands.
   */
  async attach(ctx: AdapterContext, id: string, serverId: string) {
    const n = numericId(serverId, "droplet");
    seg(id); // checked before the first read; `action` builds the path

    for (let attempt = 1; ; attempt++) {
      if (!(await isNew(ctx, n))) break;
      if (attempt >= ATTACH_POLL.attempts) throw stillNew(attempt);
      await sleep(ATTACH_POLL.delayMs);
    }
    try {
      await action(ctx, id, { type: "assign", droplet_id: n });
    } catch (e) {
      if (!(isProviderCallError(e) && e.status === 422)) throw e;
      if (await isNew(ctx, n)) throw stillNew(ATTACH_POLL.attempts);
      throw e;
    }
  },

  async detach(ctx: AdapterContext, id: string) {
    await action(ctx, id, { type: "unassign" });
  },
};

import { isProviderCallError } from "../../shared/classify.js";
import { completeItems } from "../../shared/paging.js";
import { carrierToken } from "../../shared/tokens.js";
import type { AdapterContext, Carrier, ListFilter, Page } from "../types.js";
import {
  call,
  carrierLabels,
  getOrNull,
  isObject,
  type Json,
  labelsOf,
  listPage,
  numericId,
  tokenSelector,
} from "./http.js";

/** What every Hetzner resource maps to: located or not, carrying labels. */
type Mapped = { location?: string; carrier: Carrier | null };

/**
 * One kind of labelled Hetzner resource: its collection path, the reply's
 * key for one (`server`) and for a page (`servers`), how a raw object maps,
 * and any query every listing adds (`type=snapshot`).
 */
export type KindSpec<T extends Mapped> = {
  path: string;
  one: string;
  many: string;
  what: string;
  map(raw: Json): T;
  listQuery?: Record<string, string>;
};

const inLocation = (r: Mapped, location?: string) =>
  location === undefined || r.location === undefined || r.location === location;

/**
 * get, list, findByToken, delete and setCarrier, which every Hetzner kind
 * does the same way: carriers are labels, found with a label selector, and
 * `PUT` replaces all labels, so `setCarrier` reads them first and merges.
 */
export function labelledKind<T extends Mapped>(spec: KindSpec<T>) {
  const itemPath = (id: string) => `${spec.path}/${numericId(id, spec.what)}`;

  async function findByToken(
    ctx: AdapterContext,
    token: string,
    location?: string,
  ): Promise<T | null> {
    const page = await listPage(ctx, spec.path, spec.many, undefined, {
      ...spec.listQuery,
      label_selector: tokenSelector(token),
    });
    for (const raw of page.items) {
      const r = spec.map(raw);
      if (r.carrier?.token === token && inLocation(r, location)) return r;
    }
    // A token is unique, so one page holds it; a page that says more follow
    // is not a whole answer, and "not found" from it would be a guess.
    if (page.cursor !== undefined) {
      completeItems(
        { items: page.items, complete: false },
        `GET ${spec.path} by token`,
      );
    }
    return null;
  }

  return {
    async get(
      ctx: AdapterContext,
      id: string,
      location?: string,
    ): Promise<T | null> {
      const body = await getOrNull(ctx, itemPath(id));
      const raw = body?.[spec.one];
      if (!isObject(raw)) return null;
      const r = spec.map(raw);
      return inLocation(r, location) ? r : null;
    },

    async list(ctx: AdapterContext, f: ListFilter): Promise<Page<T>> {
      const page = await listPage(
        ctx,
        spec.path,
        spec.many,
        f.cursor,
        spec.listQuery,
      );
      const items = page.items
        .map(spec.map)
        .filter((r) => inLocation(r, f.location));
      return page.cursor === undefined
        ? { items }
        : { items, cursor: page.cursor };
    },

    findByToken,

    async delete(ctx: AdapterContext, id: string): Promise<void> {
      await call(ctx, "DELETE", itemPath(id));
    },

    async setCarrier(
      ctx: AdapterContext,
      id: string,
      fleetId: string,
      token: string,
    ): Promise<void> {
      carrierToken(fleetId, token); // validates both before any request
      const path = itemPath(id);
      const raw = (await call(ctx, "GET", path))?.[spec.one];
      const labels = labelsOf(isObject(raw) ? raw.labels : undefined);
      await call(ctx, "PUT", path, {
        body: { labels: { ...labels, ...carrierLabels(fleetId, token) } },
      });
    },

    /**
     * Runs a create; a `409 uniqueness_error` (a name, or a key's
     * fingerprint, already used in the project) is answered by the
     * resource carrying this row's token and fleet id, when there is one:
     * the create already happened. Otherwise the error stands.
     */
    async createOnce(
      ctx: AdapterContext,
      fleetId: string,
      token: string,
      create: () => Promise<T>,
    ): Promise<T> {
      try {
        return await create();
      } catch (e) {
        if (
          isProviderCallError(e) &&
          e.status === 409 &&
          e.code === "uniqueness_error"
        ) {
          const found = await findByToken(ctx, token);
          if (found?.carrier?.fleetId === fleetId) return found;
        }
        throw e;
      }
    },
  };
}

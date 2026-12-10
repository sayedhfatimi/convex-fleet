import { TAG_TOKEN_PREFIX } from "../../shared/tokens.js";
import type { AdapterContext } from "../types.js";
import { call, getOrNull, segment } from "./http.js";

/**
 * Deletes each of `tags` that is a token tag (`convex-fleet-token:`), once
 * Linode lists no object under it: on Linode a tag is an account object,
 * and deleting one strips it from every object still carrying it, so the
 * check comes first, every time. A token tag belongs to one row's
 * resource. The fleet tag is never deleted: every resource of the fleet
 * shares it, and a create landing between the read and the DELETE would
 * lose its carrier (an operator may remove an empty one by hand). Best
 * effort, after a delete that already succeeded: a token tag still
 * listing an object is kept, with a warning (it should list none), and a
 * failure is warned about, never thrown. A token without the
 * account scope can't read or delete tags (401/403, found live in Task
 * 19); the rest are then skipped.
 */
export async function dropEmptyTags(
  ctx: AdapterContext,
  tags: readonly string[],
): Promise<void> {
  for (const tag of tags.filter((t) => t.startsWith(TAG_TOKEN_PREFIX))) {
    const path = `/tags/${segment(tag)}`;
    try {
      const got = await getOrNull<{ data?: unknown[] }>(ctx, path);
      if (got === null) continue;
      const listed = got.data?.length;
      if (listed !== 0) {
        const what =
          listed === undefined
            ? "was not listed as empty"
            : `still lists ${listed} object${listed === 1 ? "" : "s"}`;
        ctx.warn(`the tag ${tag} ${what} after the delete; it was kept`);
        continue;
      }
      await call(ctx, "DELETE", path);
    } catch (e) {
      ctx.warn(
        `the tag ${tag} was not cleaned up: ${e instanceof Error ? e.message : String(e)}`,
      );
      const status = (e as { status?: number }).status;
      if (status === 401 || status === 403) return;
    }
  }
}

import type { AdapterContext } from "../types.js";
import { call, getOrNull, segment } from "./http.js";

/** Only the component's own tags are ever deleted. */
const OWN_TAG = /^convex-fleet-/;

/**
 * Deletes each of `tags` that is one of the component's (`convex-fleet-`),
 * once Linode lists no object under it: on Linode a tag is an account
 * object, and deleting one strips it from every object still carrying it,
 * so the check comes first, every time. Best effort, after a delete that
 * already succeeded: a tag still in use is kept, and a failure is warned
 * about, never thrown. A token without the account scope can't read or
 * delete tags (401/403, found live in Task 19); the rest are then skipped.
 */
export async function dropEmptyTags(
  ctx: AdapterContext,
  tags: readonly string[],
): Promise<void> {
  for (const tag of tags.filter((t) => OWN_TAG.test(t))) {
    const path = `/tags/${segment(tag)}`;
    try {
      const got = await getOrNull<{ data?: unknown[] }>(ctx, path);
      if (got === null || (got.data?.length ?? 1) !== 0) continue;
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

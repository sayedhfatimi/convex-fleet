import type { AdapterContext } from "../types.js";
import { api, orNull, seg } from "./http.js";

/**
 * Reads of a tag's resource count after its resource's delete: a deleted
 * droplet stays counted while it is destroyed (about 16 s live, Task 19).
 */
export const TAG_POLL = { attempts: 6, delayMs: 5000 };

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Deletes each of `tags` that starts with `own`, once DigitalOcean reports
 * no resource left on it (deleting a tag strips it from every resource
 * still carrying it). Best effort, after a delete that already succeeded:
 * a tag still in use after the last read is kept, and a failure is warned
 * about, never thrown (found live, Task 19: every create left a tag
 * behind).
 *
 * `own` names the one kind of tag the deleted resource owns: a droplet's
 * or image's token tag (`convex-fleet-token:`), or a firewall's selector
 * tag (`convex-fleet-fw-`). A droplet also carries its firewalls' selector
 * tags, but a firewall is not a tagged resource, so such a tag counts 0
 * while its firewall still exists: it goes only with the firewall. The
 * fleet tag, and every tag the app put on a resource itself, are never
 * deleted.
 */
export async function dropEmptyTags(
  ctx: AdapterContext,
  tags: readonly string[],
  own: string,
): Promise<void> {
  for (const tag of tags.filter((t) => t.startsWith(own))) {
    try {
      for (let attempt = 1; ; attempt++) {
        const got = await orNull(
          api<{ tag?: { resources?: { count?: number } } }>(
            ctx,
            "GET",
            `/tags/${seg(tag)}`,
          ),
        );
        if (got === null) break;
        if (got.tag?.resources?.count === 0) {
          await api(ctx, "DELETE", `/tags/${seg(tag)}`);
          break;
        }
        if (attempt >= TAG_POLL.attempts) {
          ctx.warn(`the tag ${tag} is still in use; it is kept`);
          break;
        }
        await sleep(TAG_POLL.delayMs);
      }
    } catch (e) {
      ctx.warn(
        `the tag ${tag} was not cleaned up: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

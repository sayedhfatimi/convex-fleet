import { Workpool } from "@convex-dev/workpool";
import type { FunctionReference } from "convex/server";
import type { FleetConfig, FleetEvent, OnEventArgs } from "../shared/types.js";
import { components } from "./_generated/api.js";
import type { MutationCtx } from "./_generated/server.js";

/**
 * The app's `onEvent` runs on its own lane, so a slow or failing handler
 * never holds up a provider call. It gets the event and nothing else: ids
 * and reasons, never a credential, script, token or URL.
 */
const callbacks = new Workpool(components.callbacks, { maxParallelism: 5 });

/** Queues the app's `onEvent` with `{ event }`, if it declared one. */
export async function emit(
  ctx: MutationCtx,
  config: Pick<FleetConfig, "onEvent"> | null,
  event: FleetEvent,
): Promise<void> {
  if (!config?.onEvent) return;
  // The app's handler arrives as a function handle string, which Workpool
  // accepts in place of a reference.
  const handler = config.onEvent as unknown as FunctionReference<
    "mutation",
    "internal",
    OnEventArgs,
    unknown
  >;
  await callbacks.enqueueMutation(ctx, handler, { event });
}

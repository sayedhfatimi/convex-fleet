/// <reference types="vite/client" />
import workpool from "@convex-dev/workpool/test";
import type { GenericSchema, SchemaDefinition } from "convex/server";
import type { TestConvex } from "convex-test";
import type { ComponentApi } from "./component/_generated/component.js";
import schema from "./component/schema.js";

/**
 * The scriptable in-memory provider, for a consumer's `convex-test` suite:
 * `registerAdapter(provider, createFakeAdapter({ provider }))` makes every
 * call the component makes for that provider go to the fake (this module
 * shares its adapter registry with the component modules `register` loads);
 * `resetAdapters()` puts the built-in adapters back.
 */
export {
  createFakeAdapter,
  FAKE_ERRORS,
  type FakeAdapter,
  type FakeAdapterOptions,
  type FakeCall,
  type FakeCapabilities,
  type FakeMethod,
} from "./providers/fake.js";
export { registerAdapter, resetAdapters } from "./providers/registry.js";

const modules = import.meta.glob("./component/**/*.ts");

/**
 * Register the component and its seven Workpools.
 * @param t - The test convex instance, e.g. from calling `convexTest`.
 * @param name - The name of the component, as registered in convex.config.ts.
 * @returns a component api to test via ctx.runMutation.
 */
export function register(
  t: TestConvex<SchemaDefinition<GenericSchema, boolean>>,
  name: string = "fleet",
) {
  workpool.register(t, `${name}/hetzner`);
  workpool.register(t, `${name}/aws`);
  workpool.register(t, `${name}/vultr`);
  workpool.register(t, `${name}/linode`);
  workpool.register(t, `${name}/digitalocean`);
  workpool.register(t, `${name}/gcp`);
  workpool.register(t, `${name}/callbacks`);
  return t.registerComponent(name, schema, modules) as unknown as ComponentApi;
}
export default { register, schema, modules };

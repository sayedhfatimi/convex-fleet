import workpool from "@convex-dev/workpool/convex.config";
import { defineComponent } from "convex/server";

const component = defineComponent("fleet");
// One pool per provider: a pool's `maxParallelism` is per pool, so each
// provider gets its own ceiling. `callbacks` carries the app's handles.
component.use(workpool, { name: "hetzner" });
component.use(workpool, { name: "aws" });
component.use(workpool, { name: "vultr" });
component.use(workpool, { name: "linode" });
component.use(workpool, { name: "digitalocean" });
component.use(workpool, { name: "gcp" });
component.use(workpool, { name: "callbacks" });

export default component;

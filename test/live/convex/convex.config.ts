import { defineApp } from "convex/server";
import fleet from "../../../src/component/convex.config.js";

/**
 * Task 19's live-test app: the component, mounted once, on the throwaway
 * `convex-fleet-livetest` dev deployment only. Deployed by pointing
 * `convex.json` here in the livetest worktree, never committed that way.
 */
const app = defineApp();
app.use(fleet);

export default app;

import { defineApp } from "convex/server";
import fleet from "../../src/component/convex.config.js";

const app = defineApp();
app.use(fleet);

export default app;

import type { ComponentApi } from "../component/_generated/component.js";

/** The fleet client; later tasks add its methods. */
export class Fleet {
  constructor(public component: ComponentApi) {}
}

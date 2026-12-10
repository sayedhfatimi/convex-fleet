/** `o` without its `undefined` fields (Convex values and args take none). */
export function defined<T extends object>(o: T): T {
  return Object.fromEntries(
    Object.entries(o).filter(([, x]) => x !== undefined),
  ) as T;
}

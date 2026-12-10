/**
 * `o`, frozen all the way down (every object reachable from it), so a
 * shared constant can't be changed by whoever holds it.
 */
export function deepFreeze<T>(o: T): T {
  if (typeof o === "object" && o !== null && !Object.isFrozen(o)) {
    for (const value of Object.values(o)) deepFreeze(value);
    Object.freeze(o);
  }
  return o;
}

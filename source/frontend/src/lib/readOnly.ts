/**
 * The platform object as the agent worker sees it (SG-13). Comlink lets the other side SET any property path on
 * an exposed object, `__proto__` included, which would pollute the main thread's prototypes. Through this view
 * nothing can be written, defined or deleted, and `__proto__`, `constructor` and `prototype` read as undefined,
 * at every depth (objects and functions alike). Calls go through unchanged.
 */
const HIDDEN = new Set(["__proto__", "constructor", "prototype"]);

export function readOnly<T extends object>(target: T): T {
  return new Proxy(target, {
    get(t, key, receiver) {
      if (typeof key === "string" && HIDDEN.has(key)) return undefined;
      const v: unknown = Reflect.get(t, key, receiver);
      return (typeof v === "object" && v !== null) || typeof v === "function" ? readOnly(v) : v;
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
    setPrototypeOf: () => false,
  });
}

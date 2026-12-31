import type { Persistence, TransactionReadPort } from "../ports.js";

const boundReads = new WeakSet<object>();

export function isTransactionReadBound(port: object): boolean {
  return boundReads.has(port);
}

/** Share the transaction's connection for reads without rebinding writes. */
export function withTransactionReads<T extends object>(
  port: T,
  persistence: Persistence,
  methods: readonly (keyof T)[],
): T {
  const reads = (port as T & TransactionReadPort<T>).transactionReads?.(
    persistence,
  );
  if (!reads) return port;
  const supplied = methods.filter(
    (method) => typeof reads[method] === "function",
  );
  if (supplied.length === 0) return port;

  const view = new Proxy(port, {
    get(target, key) {
      // A scoped single-key reader may use a different connection or decoder.
      // Never silently switch to a root batch reader in that scope.
      if (key === "getMany" && !supplied.includes(key as keyof T))
        return undefined;
      const source =
        supplied.includes(key as keyof T) &&
        typeof Reflect.get(reads, key) === "function"
          ? reads
          : target;
      const value = Reflect.get(source, key);
      return typeof value === "function" ? value.bind(source) : value;
    },
  });
  boundReads.add(view);
  return view;
}

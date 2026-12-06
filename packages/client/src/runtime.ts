// The few runtime globals the client needs, typed narrowly. The package compiles without DOM or
// Node types so that it stays runtime-neutral; browsers, Node 22 and Workers all provide these.

interface CryptoLike {
  getRandomValues<T extends Uint8Array>(array: T): T;
}

type TimerId = unknown;

interface RuntimeGlobals {
  readonly crypto?: CryptoLike;
  setTimeout(callback: () => void, ms: number): TimerId;
  clearTimeout(id: TimerId): void;
}

const runtime = globalThis as unknown as RuntimeGlobals;

/** Cryptographically random bytes. Throws where no Web Crypto is available. */
export function randomBytes(length: number): Uint8Array {
  if (runtime.crypto === undefined) throw new Error('Web Crypto (crypto.getRandomValues) is required');
  return runtime.crypto.getRandomValues(new Uint8Array(length));
}

/** Resolves to `onTimeout()` after `ms`, unless cancelled first. */
export function timeout<T>(ms: number, onTimeout: () => T): { promise: Promise<T>; cancel: () => void } {
  let id: TimerId;
  const promise = new Promise<T>((resolve) => {
    id = runtime.setTimeout(() => resolve(onTimeout()), ms);
  });
  return { promise, cancel: () => runtime.clearTimeout(id) };
}

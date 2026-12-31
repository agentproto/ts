/** A manually released test barrier compatible with the runtime's TypeScript target. */
export function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(complete => { resolve = complete })
  return { promise, resolve }
}

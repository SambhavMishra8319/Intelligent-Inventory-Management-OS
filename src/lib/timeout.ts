/** Rejects with `message` if `p` has not settled within `ms`. The underlying work is not cancelled, only no longer awaited. */
export function withTimeout<T>(p: PromiseLike<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { const e = new Error(message); e.name = "TimeoutError"; reject(e); }, ms);
  });
  return Promise.race([Promise.resolve(p), deadline]).finally(() => clearTimeout(timer));
}

// Drain both branches before a retry can reuse or close their sessions.
export async function scheduleChecks<T, P>(
  tests: () => Promise<T>,
  providers: () => Promise<P> | P,
  serial: boolean,
): Promise<[T, P]> {
  if (serial) return [await tests(), await providers()];
  const [a, b] = await Promise.allSettled([tests(), providers()]);
  if (a.status === "rejected") throw a.reason;
  if (b.status === "rejected") throw b.reason;
  return [a.value, b.value];
}

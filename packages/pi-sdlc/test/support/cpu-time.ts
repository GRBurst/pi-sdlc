// The time of a "linear, no backtracking" test, as the CPU time of this process: the wall clock also counts the time in
// which a busy machine runs something else, and failed such a test (and the package build) under load.

/** Runs `f`; its value, and the milliseconds of CPU time it took. */
export function cpuTimed<T>(f: () => T): { value: T; ms: number } {
  const before = process.cpuUsage();
  const value = f();
  const { user, system } = process.cpuUsage(before);
  return { value, ms: (user + system) / 1000 };
}

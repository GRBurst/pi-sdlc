// A named pipe for the launch-dir tests (M2.3a review F1). Node has no mkfifo, so this spawns coreutils'
// `mkfifo` and nothing else (git-support.test.ts allows exactly this file and support/git.ts to spawn).
import { spawnSync } from "node:child_process";

/** Whether coreutils' `mkfifo` runs here. */
export const hasMkfifo: boolean = spawnSync("mkfifo", ["--version"], { stdio: "ignore" }).status === 0;

/** Create a FIFO at `path`; throws when `mkfifo` fails. */
export function mkfifo(path: string): void {
  const r = spawnSync("mkfifo", ["--", path], { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
  if (r.status !== 0) throw new Error(`mkfifo ${path}: ${r.error?.message ?? r.stderr}`);
}

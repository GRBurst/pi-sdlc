// The partial branch as a ref that the run and the owner share (follow-ups 0.5, A14), for the simulated runs: it answers the run's three
// commands as git does (`partial-branch-git.test.ts` has them on a real repository), and between them the owner may do anything to it.
import type { Effect, EffectResult } from "../../src/core/types.ts";
import { err, shell } from "./sim.ts";
import type { Rng } from "./sim.ts";

/** The commit of a branch that is the owner's own. */
export const OWNERS = "0e".repeat(20);

/** Whether the effect is one of those that ask for the partial branch. */
export const asksPartial = (e: Effect): e is Extract<Effect, { kind: "shell" }> => e.kind === "shell" && /^(keep|partial|delete-partial):/.test(e.label);

export class SharedRef {
  /** Where the branch is, null: there is none; and whether a worktree of the owner's has it checked out. */
  at: string | null = null;
  held = false;
  /** What happened, for a coverage count. */
  readonly seen = new Set<string>();
  private readonly rng: Rng;
  constructor(rng: Rng) {
    this.rng = rng;
  }

  private owner(): void {
    const { rng } = this;
    if (this.held && rng.chance(0.4)) this.held = false;
    if (this.at === null) {
      if (rng.chance(0.1)) this.at = OWNERS; // somebody's branch has the name
    } else if (!this.held) {
      if (rng.chance(0.2)) this.held = true;
      else if (rng.chance(0.1)) this.at = null;
      else if (rng.chance(0.1)) this.at = OWNERS;
    }
  }

  /** git's answer to one of the run's commands, after what the owner did before it; now and then nobody hears it, whether git did it or not. */
  answer(e: Extract<Effect, { kind: "shell" }>): EffectResult {
    this.owner();
    const lost = this.rng.chance(0.15);
    if (lost && this.rng.chance(0.5)) return this.note("lost, not done", shell(null));
    const r = this.git(e.cmd);
    return lost ? this.note("lost, done", err("SHELL_FAILED", "killed")) : r;
  }

  private git(cmd: string): EffectResult {
    const from = [...cmd.matchAll(/'([0-9a-f]{40})'(?=(?: \| '[0-9a-f]{40}')*\) (?:held && )?git branch -)/g)].map((m) => m[1]);
    const target = / git branch '[^']*' '([0-9a-f]{40})'/.exec(cmd)?.[1] ?? null; // null: the command deletes
    if (this.at === target) return this.note("there", shell(0));
    if (this.at !== null && (this.held || !from.includes(this.at))) {
      return this.note(from.includes(this.at) ? "checked out" : "somebody else's", target === null ? shell(1, `${this.at}\n`) : shell(128, `${this.at}\n?\n`, "fatal: refused\n"));
    }
    this.note(target === null ? "deleted" : this.at === null ? "made" : "moved", null);
    this.at = target;
    return shell(0);
  }

  private note<T>(what: string, x: T): T {
    this.seen.add(what);
    return x;
  }
}

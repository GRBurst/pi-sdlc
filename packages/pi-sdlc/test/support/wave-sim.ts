// A wave of the simulated world (sim.ts): its branches run as `adapter/wave-runner.ts` runs them, the firewall included, but
// without a promise, the effects of the branches interleaved as `pick` says; and what the git commands of a wave leave behind: the
// integration branch, the merges on it, the slices' work on its way to it. Test support only: `machine-wave.test.ts` compares the
// branches' part with the real `executeWave`; the repository part answers by label, as sim.ts does.
import { isAllowedBranchSession } from "../../src/adapter/wave-runner.ts";
import { WAVE_ALLOWED_EFFECT_KINDS } from "../../src/core/types.ts";
import type { Effect, EffectResult, RunWaveEffect, WaveBranchOutcome, WaveBranchSpec, WaveBranchStep, WaveWorktreeInfo } from "../../src/core/types.ts";

export interface InnerStep {
  readonly branch: string;
  readonly effect: Effect;
  readonly result: EffectResult;
}
/** The worktrees a run opened: scope name → what pew answered. */
export type Opened = ReadonlyMap<string, { readonly path: string; readonly branch: string }>;

const isAllowed = (e: Effect): boolean => (WAVE_ALLOWED_EFFECT_KINDS as readonly string[]).includes(e.kind);

/** Why the branch may not ask for `e`, or null: the rules of the wave runner, not its words. */
function breach(e: Effect, b: WaveBranchSpec, ids: readonly string[]): string | null {
  if (!isAllowed(e)) return `a branch may not ask for ${e.kind}`;
  if (e.kind === "evidence") return null;
  if (e.kind === "agent" && e.session !== null) {
    const session = e.session;
    const owner = ids.filter((id) => isAllowedBranchSession(id, session)).sort((x, y) => y.length - x.length)[0];
    if (owner !== b.id) return `agent ${e.label} has the session "${session}", which is not the branch ${b.id}'s`;
  }
  if (e.kind === "writeFiles" && e.target !== "worktree") return `writeFiles to ${e.target}`;
  const named = "worktree" in e ? e.worktree : null;
  return named?.trim() === b.worktree.trim() ? null : `${e.kind} in ${String(named)}: the branch's is ${b.worktree}`;
}

const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** Runs the branches of `e`, one effect at a time: `pick(n)` names the next of the n branches that have not ended. A branch's
 * state goes through JSON at every step. The steps come back in the order they ran. */
export function runBranches(e: RunWaveEffect, opened: Opened, answer: (e: Effect) => EffectResult, pick: (n: number) => number): { result: EffectResult; inner: InnerStep[] } {
  const specs = [...e.branches].sort((a, b) => (a.id < b.id ? -1 : 1));
  const ids = specs.map((b) => b.id);
  if (specs.length === 0 || new Set(ids).size !== ids.length || new Set(specs.map((b) => b.worktree)).size !== ids.length || !Number.isSafeInteger(e.waveIndex) || e.waveIndex < 0) {
    return { result: { ok: false, code: "INVALID_WAVE", message: "the wave may not start" }, inner: [] };
  }
  const inner: InnerStep[] = [];
  const users = new Map<string, Set<string>>();
  const ends = new Map<string, WaveBranchOutcome>();

  interface Live { readonly spec: WaveBranchSpec; step: WaveBranchStep; worktree: WaveWorktreeInfo | null }
  const fail = (b: Live, code: string, message: string): void => void ends.set(b.spec.id, { id: b.spec.id, status: "failed", code, message, payload: null, worktree: b.worktree });

  /** One effect of a branch, or its end. */
  function turn(b: Live): void {
    if (b.step.done) return void ends.set(b.spec.id, plain({ ...b.step.outcome, id: b.spec.id, worktree: b.worktree }));
    const { state, effect } = b.step;
    const why = breach(effect, b.spec, ids);
    if (why !== null) return fail(b, "INVALID_WAVE_EFFECT", why);
    const { worktree: name } = b.spec;
    if (effect.kind !== "evidence" && b.worktree === null) {
      const ref = opened.get(name);
      if (ref === undefined && effect.kind !== "openWorktree") return fail(b, "WORKTREE_NOT_OPENED", `the worktree ${name} was not opened by this run: no openWorktree answered it`);
      b.worktree = { id: b.spec.id, name, path: ref?.path ?? `/runs/r1/${name}`, branch: ref?.branch ?? `pi-extensible-workflows/r1/${name}` };
    }
    if (effect.kind === "agent") {
      const token = effect.session ?? effect.label;
      users.set(token, (users.get(token) ?? new Set()).add(b.spec.id));
    }
    const sent = effect.kind === "agent" ? { ...effect, priority: effect.priority ?? b.spec.priority } : effect;
    const result: EffectResult = effect.kind === "openWorktree" ? { ok: true, value: b.worktree } : answer(sent);
    if (!result.ok && result.code === "CANCELLED") throw new Error("a cancelled run has no answer for its machine");
    inner.push({ branch: b.spec.id, effect: sent, result });
    b.step = b.spec.advance(plain(state), result);
    if (b.step.done) turn(b);
  }

  const live: Live[] = specs.map((spec) => ({ spec, step: spec.start(), worktree: null }));
  while (live.length > 0) {
    const i = pick(live.length);
    const b = live[i];
    turn(b);
    if (ends.has(b.spec.id)) live.splice(i, 1);
  }
  const clash = [...users].filter(([, by]) => by.size > 1).sort(([a], [b]) => (a < b ? -1 : 1));
  const outcomes = ids.map((id): WaveBranchOutcome => {
    const end = ends.get(id) as WaveBranchOutcome;
    const hit = clash.find(([, by]) => by.has(id));
    return hit === undefined ? end : { id, status: "failed", code: "INVALID_WAVE_EFFECT", message: `the agent label or session ${hit[0]} is used by two branches`, payload: null, worktree: end.worktree };
  });
  return { result: { ok: true, value: { waveIndex: e.waveIndex, outcomes } }, inner };
}

// --- the repository ---

const INTEGRATION_REF = "refs/heads/pi-extensible-workflows/r1/integration";
const MERGED_TREE = "3e9e".repeat(10);

/** What the integration branch holds: its tip, the parents of each merge that was made, and every value the tip had. */
export class IntegrationRepo {
  tip: string;
  readonly parents = new Map<string, readonly [string, string]>();
  readonly tips: string[] = [];
  private made = 0;
  constructor(head: string) {
    this.tip = head;
  }

  copy(): IntegrationRepo {
    const repo = new IntegrationRepo(this.tip);
    for (const [merge, parents] of this.parents) repo.parents.set(merge, parents);
    repo.tips.push(...this.tips);
    repo.made = this.made;
    return repo;
  }

  move(to: string): void {
    this.tip = to;
    this.tips.push(to);
  }

  /** Whether the tip holds `commit`: along the merges, then the stack of inline slices (each of which the branch was at once). */
  holds(commit: string): boolean {
    return this.ancestry().includes(commit);
  }

  /** The commits merged into the tip and its first parents, the newest first. */
  ancestry(): string[] {
    const out: string[] = [];
    let at = this.tip;
    for (let p = this.parents.get(at); p !== undefined; p = this.parents.get(at)) {
      out.push(at, p[1]);
      at = p[0];
    }
    return [...out, ...this.tips.slice(0, this.tips.indexOf(at) + 1).reverse()];
  }

  /** The answer to a git command of a wave, by its label; undefined for any other effect. */
  answer(e: Effect): EffectResult | undefined {
    if (e.kind !== "shell") return undefined;
    const said = (exitCode: number, stdout = "", stderr = ""): EffectResult => ({ ok: true, value: { exitCode, stdout, stderr } });
    const oids = [...e.cmd.matchAll(/'([0-9a-f]{40})'/g)].map((m) => m[1]);
    const kind = e.label.split(":")[0];
    switch (kind) {
      case "sync": {
        this.move(oids[0]);
        return said(0);
      }
      case "start":
      case "apply": return oids[0] === this.tip ? said(0) : said(1, "", `the wave starts from ${String(oids[0])}, the tip is ${this.tip}\n`);
      case "carry": return said(0, `${hash(e.label)}\n`);
      case "merge-tree": return oids[1] === this.tip ? said(0, `${MERGED_TREE}\u0000\u0000`) : said(128, "", "fatal: not the tip\n");
      case "merge-commit": {
        const merge = hash(`merge ${String(++this.made)} ${oids[1]} ${oids[2]}`);
        this.parents.set(merge, [oids[1], oids[2]]);
        return said(0, `${merge}\n`);
      }
      case "merge-ref": {
        if (oids[0] === this.tip) return said(0); // the run before a resume has moved it
        if (oids[1] !== this.tip) return said(128, "", "fatal: cannot lock ref\n");
        this.move(oids[0]);
        return said(0);
      }
      case "merge-look": return said(0, `${this.tip}\n`);
      case "merge-attach": return said(0, `${INTEGRATION_REF}\n${[this.tip, ...(this.parents.get(this.tip) ?? [])].join(" ")}\n`);
      case "merge-check":
      case "merge-suite": return said(0, "ok\n");
      case "merge-clean": return said(0);
      default: return undefined;
    }
  }
}

/** Forty hex digits that stand for `text` (FNV-1a, five words). */
function hash(text: string): string {
  let out = "";
  for (let word = 0; word < 5; word++) {
    let h = (0x811c9dc5 ^ word) >>> 0;
    for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
    out += h.toString(16).padStart(8, "0");
  }
  return out;
}

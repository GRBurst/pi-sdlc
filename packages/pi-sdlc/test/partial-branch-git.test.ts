// The partial branch while a run works (follow-ups 0.5, A14), on a real repository: the commands that bring it to the accepted slices and
// delete it again, what the owner may do to it in between, and what the run then knows and says. When the machine asks for them is in
// `machine-partial.test.ts`.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { broughtTo, deletePartial, isOnFeature, partialCommand, partialDeleted } from "../src/core/partial-branch.ts";
import { initialFacts } from "../src/core/state.ts";
import type { RunFacts } from "../src/core/state.ts";
import type { EffectResult } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { gitSandbox } from "./support/git.ts";
import type { GitSandbox } from "./support/git.ts";
import * as sim from "./support/sim.ts";

const NAME = "sdlc/context-flag-partial";
const FEATURE = "sdlc/context-flag";
const REF = `refs/heads/${NAME}`;
const boxes: GitSandbox[] = [];
after(() => boxes.forEach((b) => b.remove()));

/** A shell that has ended. */
type Done = ReturnType<GitSandbox["sh"]>;

/** A run that accepts one slice after the other in a repository whose caller stays on `main`. */
class Live {
  readonly box = gitSandbox("pi-sdlc-partial-");
  readonly git = this.box.git();
  readonly cfg = defaultConfig();
  run: RunFacts;
  constructor() {
    boxes.push(this.box);
    this.git("init", "-q", "-b", "main");
    this.git("commit", "-q", "--allow-empty", "-m", "before the run");
    this.git("commit", "-q", "--allow-empty", "-m", "base");
    this.run = { ...initialFacts(sim.baseInput(), true), launchHead: this.git("rev-parse", "HEAD") };
  }
  /** A slice is accepted: a commit on the last one, on no branch the caller sees. */
  accept(id: string): string {
    const commit = this.commit(this.tip, id);
    this.run = { ...this.run, slices: [...this.run.slices, { id, commit, attempts: 1, finalModel: "m", audited: false, implLines: 1, checks: [] }] };
    return commit;
  }
  commit(on: string, subject: string): string {
    return this.git("commit-tree", `${on}^{tree}`, "-p", on, "-m", subject);
  }
  get tip(): string {
    return this.run.slices.at(-1)?.commit ?? String(this.run.launchHead);
  }
  get command(): string {
    return partialCommand(this.cfg, this.run)?.cmd ?? assert.fail("no command");
  }
  /** The effect: the command, and what the run learns from its answer. */
  keep(answer: (r: Done) => EffectResult = known): Done {
    const r = this.box.sh(this.command);
    this.run = broughtTo(this.cfg, this.run, answer(r));
    return r;
  }
  /** What finalize does before it deletes: the feature branch, at the last slice. */
  finalize(at = this.tip): this {
    this.git("branch", "-f", FEATURE, at);
    return this;
  }
  delete(answer: (r: Done) => EffectResult = known): Done {
    const command = deletePartial(this.cfg, this.run) ?? assert.fail("nothing to delete");
    const r = this.box.sh(command.cmd);
    this.run = partialDeleted(this.cfg, this.run, FEATURE, answer(r));
    return r;
  }
  get at(): string | null {
    const r = this.box.sh(`git rev-parse -q --verify ${REF}`);
    return r.status === 0 ? r.stdout.trim() : null;
  }
  get problem(): string | null {
    return this.run.kept?.problem ?? null;
  }
  /** Where the caller is, what every ref and the tree hold. */
  state(): string[] {
    return [this.git("symbolic-ref", "HEAD"), this.git("rev-parse", "HEAD"), this.git("status", "--porcelain"), this.git("for-each-ref")];
  }
}
const known = (r: Done): EffectResult => sim.shell(r.status, r.stdout, r.stderr);
const SIGNAL = (): EffectResult => sim.shell(null);

describe("the partial branch follows the accepted slices", () => {
  test("it is made with the first one and moved with each later one; the caller's checkout and every other ref stay", () => {
    const l = new Live();
    l.git("tag", NAME, "main"); // a tag of the same name is no branch
    const before = l.state();
    for (const id of ["alpha", "beta", "gamma"]) {
      const tip = l.accept(id);
      assert.deepEqual([l.keep().status, l.at, l.run.kept], [0, tip, { at: [tip], problem: null }], id);
    }
    assert.deepEqual(l.state().slice(0, 3), before.slice(0, 3));
    assert.deepEqual(l.git("for-each-ref").split("\n").filter((x) => !x.endsWith(REF)), before[3].split("\n"));
    assert.equal(l.git("config", "--default", "none", `branch.${NAME}.merge`), "none", "it tracks nothing");
  });

  test("a command run again changes nothing, and one that was cut is made good by the next run of it", () => {
    const l = new Live();
    for (const id of ["alpha", "beta"]) {
      l.accept(id);
      const { command } = l;
      assert.equal(l.box.sh(command).status, 0); // its answer was lost: pew runs it again
      const made = l.state();
      assert.deepEqual([l.keep().status, l.problem], [0, null]);
      assert.deepEqual(l.state(), made);
      assert.equal(l.box.sh(command).status, 0);
      assert.deepEqual(l.state(), made);
    }
  });

  test("a shell that outlived a killed pi writes between the look and the write of the one that runs again: both did it", () => {
    const l = new Live();
    const twice = (cmd: string): Done => l.box.sh(`git() { [ "$1" != branch ] || command git "$@"; command git "$@"; }; ${cmd}`);
    for (const id of ["alpha", "beta"]) {
      const tip = l.accept(id);
      const r = twice(l.command);
      l.run = broughtTo(l.cfg, l.run, known(r));
      assert.deepEqual([r.status, l.at, l.problem], [0, tip, null], r.stderr);
    }
    const gone = twice(String(deletePartial(l.cfg, l.finalize().run)?.cmd));
    assert.deepEqual([gone.status, l.at], [0, null], gone.stderr);
  });

  test("the owner has it checked out where it is to be: nothing to move, nothing said", () => {
    const l = new Live();
    l.accept("alpha");
    l.keep();
    l.git("switch", "-q", NAME);
    const before = l.state();
    assert.deepEqual([l.keep().status, l.problem], [0, null]);
    assert.deepEqual(l.state(), before);
  });

  test("nobody knows whether git did it: the run says so, and the next slice moves the branch from either commit", () => {
    for (const done of [true, false]) {
      const l = new Live();
      const alpha = l.accept("alpha");
      l.keep(SIGNAL);
      assert.equal(l.problem, `it is not known whether partial branch ${NAME} was created: git branch was ended by a signal; commit ${alpha} holds every accepted slice`);
      if (!done) l.git("branch", "-D", NAME);
      const beta = l.accept("beta");
      assert.deepEqual([l.keep(SIGNAL).status, l.at], [0, beta]);
      assert.equal(l.problem, `it is not known whether partial branch ${NAME} was moved to commit ${beta}: git branch was ended by a signal; commit ${beta} holds every accepted slice`);
      if (!done) l.git("branch", "-f", NAME, alpha);
      const gamma = l.accept("gamma");
      assert.deepEqual([l.keep().status, l.at, l.run.kept], [0, gamma, { at: [gamma], problem: null }], `git had ${done ? "" : "not "}done it`);
    }
  });

  test("the owner deletes it: the next slice makes it again", () => {
    const l = new Live();
    l.accept("alpha");
    l.keep();
    l.git("branch", "-D", NAME);
    const beta = l.accept("beta");
    assert.deepEqual([l.keep().status, l.at, l.problem], [0, beta, null]);
  });

  test("a look at it with a detached worktree does not hold it", () => {
    const l = new Live();
    l.accept("alpha");
    l.keep();
    l.git("worktree", "add", "-q", "--detach", join(l.box.base, "look"), NAME);
    const beta = l.accept("beta");
    assert.deepEqual([l.keep().status, l.at, l.problem], [0, beta, null]);
  });
});

describe("a partial branch that is not the run's to move stays, and the run says where it is and what it lacks", () => {
  const lacks = (l: Live, at: string, git: string, slices: string): string =>
    `partial branch ${NAME} ${at}: git branch exited 128: ${git}; it lacks ${slices}; commit ${l.tip} holds every accepted slice`;
  const EXISTS = `fatal: a branch named '${NAME}' already exists`;

  test("the owner has it checked out: in another worktree, in the repository itself, amid a rebase; once it is free the next slice brings it up", () => {
    const places: [string, (l: Live) => string, (l: Live, dir: string) => void][] = [
      ["a worktree", (l) => (l.git("worktree", "add", "-q", join(l.box.base, "look"), NAME), join(l.box.base, "look")), (l, dir) => void l.git("worktree", "remove", dir)],
      ["the repository", (l) => (l.git("switch", "-q", NAME), l.box.dir), (l) => void l.git("switch", "-q", "main")],
      ["a rebase", (l) => {
        const dir = join(l.box.base, "look");
        l.git("worktree", "add", "-q", dir, NAME);
        l.box.sh("git rebase -q --exec false HEAD~1", dir);
        assert.notEqual(l.box.sh("git symbolic-ref -q HEAD", dir).status, 0, "the rebase stands still, HEAD detached");
        return dir;
      }, (l, dir) => void l.git("worktree", "remove", "--force", dir)],
    ];
    for (const [where, checkOut, leave] of places) {
      const l = new Live();
      const alpha = l.accept("alpha");
      l.keep();
      const dir = checkOut(l);
      const before = l.state();
      for (const [id, slices] of [["beta", "slice beta"], ["gamma", "slices beta, gamma"]]) {
        l.accept(id);
        assert.equal(l.keep().status, 128, where);
        assert.equal(l.problem, lacks(l, `is still at commit ${alpha}`, `fatal: cannot force update the branch '${NAME}' used by worktree at '${dir}'`, slices), where);
      }
      assert.deepEqual(l.state(), before, where);
      leave(l, dir);
      const delta = l.accept("delta");
      assert.deepEqual([l.keep().status, l.at, l.run.kept], [0, delta, { at: [delta], problem: null }], where);
    }
  });

  test("the owner checks it out between the look and the write: git refuses all the same, to move it and to delete it", () => {
    const l = new Live();
    const alpha = l.accept("alpha");
    l.keep();
    l.accept("beta");
    l.finalize();
    const amid = (cmd: string): Done =>
      l.box.sh(`git() { [ "$1" != branch ] || [ -e ../look ] || command git worktree add -q ../look ${NAME}; command git "$@"; }; ${cmd}`);
    assert.deepEqual([amid(l.command).status, l.at], [128, alpha]);
    l.git("worktree", "remove", "../look");
    assert.deepEqual([amid(String(deletePartial(l.cfg, l.run)?.cmd)).status, l.at], [1, alpha]);
  });

  test("the owner moved it, on top of a slice or elsewhere", () => {
    for (const [to, slices] of [[(l: Live) => l.commit(l.tip, "mine"), "slice beta"], [() => "main", "slices alpha, beta"]] as const) {
      const l = new Live();
      l.accept("alpha");
      l.keep();
      l.git("branch", "-f", NAME, to(l));
      const mine = String(l.at);
      l.accept("beta");
      assert.equal(l.keep().status, 128);
      assert.equal(l.problem, lacks(l, `is at commit ${mine}, where this run did not put it last, and stays there`, EXISTS, slices));
      assert.equal(l.at, mine);
    }
  });

  test("the owner moved it back to an earlier slice of the run: the run did put it there once, so it says only that it did not last", () => {
    const l = new Live();
    const alpha = l.accept("alpha");
    l.keep();
    l.accept("beta");
    l.keep();
    l.git("branch", "-f", NAME, alpha);
    l.accept("gamma");
    assert.equal(l.keep().status, 128);
    assert.equal(l.problem, lacks(l, `is at commit ${alpha}, where this run did not put it last, and stays there`, EXISTS, "slices beta, gamma"));
    assert.equal(l.finalize().delete().status, 1);
    assert.equal(l.problem, `partial branch ${NAME} was left at commit ${alpha}, where this run did not put it last; feature branch ${FEATURE} holds every accepted slice`);
    assert.equal(l.at, alpha);
  });

  test("the owner's commit on top of the last slice: it lacks nothing, and is not the run's all the same", () => {
    const l = new Live();
    l.accept("alpha");
    l.keep();
    l.git("branch", "-f", NAME, l.commit(l.tip, "mine"));
    l.keep();
    assert.match(String(l.problem), /already exists; it lacks no accepted slice; commit /);
  });

  test("somebody else's, there before the first slice: never moved, however often, until it is gone", () => {
    for (const checkedOut of [false, true]) {
      const l = new Live();
      l.git("branch", NAME, "main~1");
      if (checkedOut) l.git("worktree", "add", "-q", join(l.box.base, "look"), NAME);
      const theirs = String(l.at);
      for (const [id, slices] of [["alpha", "slice alpha"], ["beta", "slices alpha, beta"]]) {
        l.accept(id);
        const r = l.keep();
        const bare = l.box.sh(`git branch ${NAME} ${l.tip}`);
        assert.deepEqual([r.status, r.stderr], [bare.status, bare.stderr], "git's own words and code");
        assert.deepEqual([r.status, l.at, l.run.kept?.at], [128, theirs, []]);
        assert.equal(l.problem, lacks(l, `is at commit ${theirs}, where this run did not put it, and stays there`, EXISTS, slices));
      }
      if (checkedOut) l.git("worktree", "remove", join(l.box.base, "look"));
      l.git("branch", "-D", NAME);
      const gamma = l.accept("gamma");
      assert.deepEqual([l.keep().status, l.at, l.problem], [0, gamma, null]);
    }
  });

  test("a history that has nothing to do with the run's: only the run's own commits are told", () => {
    const l = new Live();
    l.git("branch", NAME, l.git("commit-tree", "main^{tree}", "-m", "an orphan"));
    l.accept("alpha");
    const r = l.keep();
    assert.equal(r.stdout, `${l.at}\n${l.tip}\n`);
    assert.match(String(l.problem), /; it lacks slice alpha; /);
  });

  test("it cannot be made: a branch below the name, one above it, a start that is gone", () => {
    const refused = (l: Live, git: RegExp, more = ""): void => {
      const before = l.state();
      assert.equal(l.keep().status, 128);
      assert.deepEqual([l.state(), l.run.kept?.at], [before, l.run.kept?.at]);
      const said = new RegExp(`^partial branch ${NAME} ${more === "" ? "was not created" : more}: git branch exited 128: (.*); commit ${l.tip} holds every accepted slice$`).exec(String(l.problem));
      assert.match(String(said?.[1]), git);
    };
    const below = new Live();
    below.git("branch", `${NAME}/x`, "main");
    below.accept("alpha");
    refused(below, /^fatal: .*sdlc\/context-flag-partial\/x/);
    const above = new Live();
    above.git("branch", "sdlc", "main");
    above.accept("alpha");
    refused(above, /^fatal: /);
    const gone = new Live();
    gone.accept("alpha");
    gone.keep();
    gone.git("branch", "-D", NAME);
    gone.git("branch", `${NAME}/x`, "main");
    gone.accept("beta");
    refused(gone, /^fatal: /, "is gone and was not created again");
    const lost = new Live();
    lost.accept("alpha");
    lost.run = { ...lost.run, slices: [{ ...lost.run.slices[0], commit: `${"0".repeat(39)}1` }] };
    refused(lost, /^fatal: /);
  });

  test("git cannot even look: nothing is claimed", () => {
    const l = new Live();
    l.accept("alpha");
    l.keep();
    l.accept("beta");
    const r = l.box.sh(l.command, l.box.base); // no repository
    assert.notEqual(r.status, 0);
    l.run = broughtTo(l.cfg, l.run, known(r));
    assert.match(String(l.problem), /^it is not known whether partial branch sdlc\/context-flag-partial was moved to commit [0-9a-f]{40}: git branch exited 128: fatal: not a git repository/);
  });
});

/** pew's record of the run goes on after the step that it was ended at (R5): the facts are those of an earlier point of its life. */
describe("the partial branch at the end of a run that had only begun to replay its record", () => {
  const PLACES = { "after it has told where the branch was then": true, "before it has come to that": false };
  for (const [when, told] of Object.entries(PLACES)) {
    /** Three slices were accepted and kept; the replay has come to the first. */
    const replaying = (): Live & { all: string; first: string } => {
      const l = new Live();
      const first = l.accept("alpha");
      for (const id of ["beta", "gamma"]) {
        l.keep();
        l.accept(id);
      }
      l.keep();
      const { kept: _kept, ...run } = l.run;
      const all = l.tip;
      l.run = { ...run, slices: run.slices.slice(0, 1), behind: true, ...(told ? { kept: { at: [first], problem: null } } : {}) };
      return Object.assign(l, { all, first });
    };

    test(`${when}: the branch is further on by the run's own doing: it holds the slices, stays there, and nothing is said of it`, () => {
      const l = replaying();
      const before = l.state();
      assert.deepEqual([l.keep().status, l.at, l.problem], [0, l.all, null]);
      assert.deepEqual(l.state(), before);
      l.git("worktree", "add", "-q", join(l.box.base, "look"), NAME); // the owner looks at it
      assert.deepEqual([l.keep().status, l.at, l.problem], [0, l.all, null]);
    });

    test(`${when}: the branch is gone: it is made at the slices that are known`, () => {
      const l = replaying();
      l.git("branch", "-D", NAME);
      assert.deepEqual([l.keep().status, l.at, l.problem], [0, l.first, null]);
    });

    test(`${when}: a branch that lacks them stays, and no more is said than that the commit holds the slices before this step`, () => {
      const l = replaying();
      l.git("branch", "-f", NAME, "main");
      const theirs = String(l.at);
      assert.equal(l.keep().status, 128);
      assert.equal(l.problem, `partial branch ${NAME} is at commit ${theirs}, where this run did not put it${told ? " last" : ""}, and stays there: git branch exited 128: fatal: a branch named '${NAME}' already exists; it lacks slice alpha; commit ${l.first} holds every slice accepted before this step`);
      assert.equal(l.at, theirs);
    });
  }

  describe("the feature branch was made", () => {
    /** Two slices were accepted, the replay has come to the first; finalize has made the feature branch at `at` and deleted the partial one. */
    const finalized = (at: (l: Live, beta: string) => string = (_l, beta) => beta): Live => {
      const l = new Live();
      l.accept("alpha");
      l.keep();
      const beta = l.accept("beta");
      l.keep();
      l.finalize(at(l, beta));
      l.delete();
      l.run = { ...l.run, slices: l.run.slices.slice(0, 1), behind: true };
      return l;
    };

    test("it holds the slices: no partial branch is made beside it, and the answer says so", () => {
      for (const at of [undefined, (l: Live, beta: string) => l.commit(beta, "artifacts")]) {
        const l = finalized(at);
        l.run = { ...l.run, kept: { at: [l.tip], problem: "what an earlier refusal said" } };
        const before = l.state();
        const r = l.keep();
        assert.deepEqual([r.status, isOnFeature(known(r)), l.at, l.run.kept], [0, true, null, undefined], r.stderr);
        assert.deepEqual(l.state(), before);
      }
    });

    test("a partial branch that is still there beside it stays as it is", () => {
      const l = finalized();
      l.git("branch", NAME, "main");
      const before = l.state();
      assert.deepEqual([isOnFeature(known(l.keep())), l.state()], [true, before]);
    });

    test("it lacks them, is gone, or is only a tag: the partial branch is made", () => {
      const lacks: [string, (l: Live) => void][] = [
        ["elsewhere", (l) => void l.git("branch", "-f", FEATURE, "main")],
        ["gone", (l) => void l.git("branch", "-D", FEATURE)],
        ["a tag", (l) => (l.git("tag", FEATURE, l.tip), void l.git("branch", "-D", FEATURE))],
      ];
      for (const [what, act] of lacks) {
        const l = finalized();
        act(l);
        const r = l.keep();
        assert.deepEqual([r.status, isOnFeature(known(r)), l.at, l.problem], [0, false, l.tip, null], what);
      }
    });

    test("a run that is not behind its record asks for the partial branch alone: a feature branch of the name is then somebody else's", () => {
      const l = finalized();
      const { behind: _behind, ...run } = l.run;
      l.run = run;
      assert.deepEqual([isOnFeature(known(l.keep())), l.at], [false, l.tip]);
    });
  });

  test("the branch is still at the slice before: it is brought up, never back", () => {
    const l = new Live();
    l.accept("alpha");
    l.keep();
    const beta = l.accept("beta");
    l.run = { ...l.run, behind: true };
    assert.deepEqual([l.keep().status, l.at, l.problem], [0, beta, null]);
  });
});

describe("a branch of the name that is a symbolic ref is not the run's: never moved, never deleted", () => {
  const said = `partial branch ${NAME} is a symbolic ref, which this run neither moves nor deletes`;
  const left = `partial branch ${NAME} was left: it is a symbolic ref, which this run neither moves nor deletes`;
  /** The owner's branch `mine` at `to` (null: it does not exist), and a symbolic ref to it under the run's name. */
  function symref(l: Live, to: string | null): () => string[] {
    if (l.at !== null) l.git("branch", "-D", NAME);
    if (to !== null) l.git("branch", "mine", to);
    l.git("symbolic-ref", REF, "refs/heads/mine");
    return () => [l.git("symbolic-ref", REF), ...l.state()];
  }

  // git writes through a symbolic ref: `git branch -f` would move the owner's branch, `git branch` would make the one it points to
  const points: [string, (l: Live, alpha: string) => string | null][] = [
    ["a branch at the last slice", (l) => l.tip],
    ["a branch where the run had put it", (_l, alpha) => alpha],
    ["a branch of the owner's own", () => "main"],
    ["a branch that does not exist", () => null],
  ];
  for (const [what, to] of points) {
    for (const made of [true, false]) {
      test(`to ${what}, the run ${made ? "having made the branch before" : "never having made it"}`, () => {
        const l = new Live();
        const alpha = l.accept("alpha");
        if (made) l.keep();
        const beta = l.accept("beta");
        const state = symref(l, to(l, alpha));
        const before = state();
        assert.equal(l.keep().status, 1);
        assert.deepEqual([state(), l.run.kept?.at, l.problem], [before, made ? [alpha] : [], `${said}; commit ${beta} holds every accepted slice`]);
        if (!made) return assert.equal(deletePartial(l.cfg, l.run), null);
        l.finalize();
        const then = state();
        assert.equal(l.delete().status, 1);
        assert.deepEqual([state(), l.problem], [then, `${left}; feature branch ${FEATURE} holds every accepted slice`]);
      });
    }
  }

  test("to a branch that is checked out: the owner's checkout stays clean and on it", () => {
    const l = new Live();
    const alpha = l.accept("alpha");
    l.keep();
    const state = symref(l, alpha);
    const dir = join(l.box.base, "look");
    l.git("worktree", "add", "-q", dir, "mine");
    const before = state();
    l.accept("beta");
    l.keep();
    l.finalize().delete();
    assert.deepEqual([state().slice(0, 4), l.box.git(dir)("status", "--porcelain"), l.git("rev-parse", "mine")], [before.slice(0, 4), "", alpha]);
  });
});

describe("the partial branch is deleted once the feature branch is there", () => {
  test("where the run put it, and where it may have put it; again and gone are the same", () => {
    for (const last of [known, SIGNAL]) {
      const l = new Live();
      l.accept("alpha");
      l.keep();
      l.accept("beta");
      l.keep(last);
      l.finalize();
      const command = String(deletePartial(l.cfg, l.run)?.cmd);
      assert.deepEqual([l.delete().status, l.at, l.run.kept], [0, null, undefined]);
      assert.equal(l.box.sh(command).status, 0, "again");
      assert.equal(l.at, null);
    }
  });

  test("a run that never made it deletes nothing, and what it said stands", () => {
    const l = new Live();
    l.git("branch", NAME, "main");
    l.accept("alpha");
    l.keep();
    assert.equal(deletePartial(l.cfg, l.run), null);
    assert.equal(deletePartial(l.cfg, initialFacts(sim.baseInput(), true)), null);
  });

  test("checked out, or moved by the owner: it is left, and the feature branch has all of it", () => {
    const held = new Live();
    const alpha = held.accept("alpha");
    held.finalize().keep();
    const look = join(held.box.base, "look");
    held.git("worktree", "add", "-q", look, NAME);
    assert.deepEqual([held.delete().status, held.at], [1, alpha]);
    assert.equal(held.problem, `partial branch ${NAME} was left at commit ${alpha}: git branch exited 1: error: cannot delete branch '${NAME}' used by worktree at '${look}'; feature branch ${FEATURE} holds every accepted slice`);

    const moved = new Live();
    moved.accept("alpha");
    moved.finalize().keep();
    moved.git("branch", "-f", NAME, moved.commit(moved.tip, "mine"));
    const mine = moved.at;
    assert.deepEqual([moved.delete().status, moved.at], [1, mine]);
    assert.equal(moved.problem, `partial branch ${NAME} was left at commit ${mine}, where this run did not put it last; feature branch ${FEATURE} holds every accepted slice`);
  });

  test("in the shell that deletes it the feature branch is not there or lacks the last slice: it stays, and the warning says why", () => {
    // as after a stop between the two effects, the owner having deleted or moved the feature branch before the resume
    const features: [string, (l: Live, alpha: string) => void][] = [
      ["gone", () => {}],
      ["at the slice before", (l, alpha) => void l.finalize(alpha)],
      ["on another history", (l) => void l.finalize(l.git("commit-tree", "main^{tree}", "-m", "another"))],
      ["a tag only", (l) => void l.git("tag", FEATURE, l.tip)],
    ];
    for (const [what, feature] of features) {
      const l = new Live();
      const alpha = l.accept("alpha");
      l.keep();
      const beta = l.accept("beta");
      l.keep();
      feature(l, alpha);
      const before = l.state();
      assert.notEqual(l.delete().status, 0, what);
      assert.deepEqual([l.state(), l.at], [before, beta], what);
      assert.equal(l.problem, `partial branch ${NAME} was left at commit ${beta}: feature branch ${FEATURE} is not there or does not hold commit ${beta}, which holds every accepted slice`, what);
    }
  });

  test("a feature branch that has gone on beyond the last slice holds it: deleted", () => {
    const l = new Live();
    l.accept("alpha");
    l.keep();
    l.finalize(l.commit(l.tip, "artifacts"));
    assert.deepEqual([l.delete().status, l.at, l.run.kept], [0, null, undefined]);
  });

  test("nobody knows whether it was deleted", () => {
    const l = new Live();
    l.accept("alpha");
    l.finalize().keep();
    l.delete(() => sim.err("SHELL_FAILED", "killed"));
    assert.equal(l.problem, `it is not known whether partial branch ${NAME} was deleted: SHELL_FAILED: killed; feature branch ${FEATURE} holds every accepted slice`);
    const away = new Live();
    away.accept("alpha");
    away.finalize().keep();
    away.run = partialDeleted(away.cfg, away.run, FEATURE, known(away.box.sh(String(deletePartial(away.cfg, away.run)?.cmd), away.box.base)));
    assert.match(String(away.problem), /^it is not known whether partial branch sdlc\/context-flag-partial was deleted: git branch exited 1: fatal: not a git repository/);
  });
});

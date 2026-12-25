// The question about a run that this build cannot continue (0.5, resume.md D3; amendments A5, A6): its texts, and the commands they give
// the owner, on a real repository. Who asks, and when: owner-question.test.ts, resume.test.ts.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { END, KEEP, noConfig, otherStep, otherVersion, ownBranch, whereCommand } from "../src/core/cannot-continue.ts";
import type { Question } from "../src/core/cannot-continue.ts";
import { slugify } from "../src/core/plan.ts";
import { gitSandbox } from "./support/git.ts";
import type { GitSandbox } from "./support/git.ts";

const RUN = { slug: "context-flag", runId: "3f2b8c1e-5d6f-4a7b-8c9d-0e1f2a3b4c5d" };
const LIST = "git branch -lv '*/context-flag*' '*/3f2b8c1e*'";
const FIRST =
  "Look first at the feature branch, which ends in /context-flag: the run makes it last, from all its slices. " +
  "If it is not there, look at the partial branch, which ends in /context-flag-partial, then at the run's own, pi-extensible-workflows/3f2b8c1e….";
/** Where to look: in the dialog, and in one line. */
const LOOK = ["This lists the branches that can hold its accepted slices:", LIST, FIRST];
const LOOK_LINE = `\`${LIST}\` lists the branches that can hold its accepted slices. ${FIRST}`;
const texts = (q: Question): string[] => [q.dialog, q.waiting, q.ended];
const lines = (q: Question): string[] => q.dialog.split("\n");
const isCommand = (line: string): boolean => /^(git |own\(\))/.test(line);

test("the two answers say what they do, whether the run is resumed by a new pi or goes on after a pause", () => {
  assert.equal(KEEP, "Keep it: it waits, nothing is changed, and you can resume it after a restart of pi");
  assert.match(END, /^End it: .*failed.*cannot be resumed/);
});

describe("another version", () => {
  const q = otherVersion({ ...RUN, begun: "0.5.0", installed: "0.5.1" });

  test("the dialog has every fact, one a line, and the command on a line of its own", () => {
    assert.deepEqual(lines(q), [
      "pi-sdlc cannot continue the run context-flag (3f2b8c1e-5d6f-4a7b-8c9d-0e1f2a3b4c5d).",
      "It was begun by pi-sdlc 0.5.0.",
      "pi-sdlc 0.5.1 is installed.",
      "Only the version that began a run can go on with it, because another one may take other steps.",
      "To finish it: keep it, quit pi, install pi-sdlc 0.5.0, start pi in this session again and resume the run.",
      ...LOOK,
      "Ending it changes no branch.",
    ]);
  });

  test("the log says it on one line, and that the run waits; the result says it without the way to finish the run", () => {
    const facts = lines(q);
    assert.equal(q.waiting, [...facts.slice(0, 5), "Until then it waits: nothing runs in it and its record stays as it is.", LOOK_LINE].join(" "));
    assert.equal(q.ended, [...facts.slice(0, 4), LOOK_LINE, "Its end changed no branch."].join(" "));
  });
});

describe("a run of 0.4 or older, whose own version may fail to resume it", () => {
  const q = otherVersion({ ...RUN, begun: null, installed: "0.5.0" });
  const OWN = [
    `own() { git rev-list -1 -E --branches='*/3f2b8c1e*' --grep="$1" --not HEAD; }`,
    `git branch my-3f2b8c1e "$(own '^sdlc[(][^/]*[)]' | grep . || own '^sdlc[(]')"`,
  ];
  const MINE =
    "If the feature branch is not there, these two lines make a branch of your own, my-3f2b8c1e, that holds the slices accepted so far, and amid parallel slices maybe one that is committed but not accepted yet. " +
    "Run them where the run was started, on the branch it was started on:";

  test("the dialog says when, and to make a branch of one's own first, with the lines that make it; no version number is invented", () => {
    assert.deepEqual(lines(q), [
      "pi-sdlc cannot continue the run context-flag (3f2b8c1e-5d6f-4a7b-8c9d-0e1f2a3b4c5d).",
      "It was begun by pi-sdlc 0.4 or older.",
      "pi-sdlc 0.5.0 is installed.",
      "Only the version that began a run can go on with it, because another one may take other steps.",
      "That version may fail to finish it, too: if an agent turn had failed before, or if the run was stopped while finalize removed worktrees.",
      "To finish it: first make a branch of your own from its accepted slices (below), then keep the run, quit pi, install the pi-sdlc that began it, start pi in this session again and resume the run.",
      ...LOOK, MINE, ...OWN,
      "Ending it changes no branch.",
    ]);
  });

  test("the log and the result have the lines too, as one command; the result does not speak of finishing the run", () => {
    const one = `${MINE} \`${OWN.join("; ")}\`.`;
    assert.ok(q.waiting.endsWith(` ${LOOK_LINE} ${one}`), q.waiting);
    assert.ok(q.ended.endsWith(` ${LOOK_LINE} ${one} Its end changed no branch.`), q.ended);
    assert.doesNotMatch(q.ended, /To finish|That version may fail/);
  });

  test("a later version is not doubted, and no branch of one's own is asked for", () => {
    for (const text of texts(otherVersion({ ...RUN, begun: "0.5.0", installed: "0.5.1" }))) assert.doesNotMatch(text, /may fail|of your own|own\(\)/);
  });
});

describe("a configuration that cannot be used", () => {
  const of = (error: string): Question => noConfig({ ...RUN, version: "0.5.0", error });
  const q = of("/home/u/.pi/agent/pi-sdlc/config.json is not valid JSON: Unexpected end of JSON input");

  test("the dialog names the file, what is wrong with it, and how to go on", () => {
    assert.deepEqual(lines(q), [
      "pi-sdlc cannot continue the run context-flag (3f2b8c1e-5d6f-4a7b-8c9d-0e1f2a3b4c5d).",
      "It was begun by pi-sdlc 0.5.0.",
      "pi-sdlc 0.5.0 is installed.",
      "The configuration cannot be used: /home/u/.pi/agent/pi-sdlc/config.json is not valid JSON: Unexpected end of JSON input.",
      "To finish it: keep it, quit pi, repair that file, start pi in this session again and resume the run.",
      ...LOOK,
      "Ending it changes no branch.",
    ]);
  });

  test("the result has the same facts, says where to look and claims no branch", () => {
    assert.match(q.ended, /The configuration cannot be used: \/home\/u\/\S+ is not valid JSON: Unexpected end of JSON input\. /);
    assert.ok(q.ended.endsWith(`${LOOK_LINE} Its end changed no branch.`), q.ended);
    assert.doesNotMatch(q.ended, /To finish/);
  });

  test("a long error on many lines stays one line", () => {
    const long = of(`/c.json is invalid: a\n${"b; ".repeat(9000)}`);
    assert.equal(lines(long).length, 9);
    for (const text of texts(long)) assert.ok(text.length < 3000);
  });
});

describe("another step", () => {
  const differs = "the record has shell check:a:0 where the run now asks for agent implement:a:0";
  const of = (accepted: readonly string[]): Question =>
    otherStep({ ...RUN, version: "0.5.0", differs, accepted, prefix: "sdlc/" });

  test("the dialog names both steps, the change, and what ending the run keeps", () => {
    assert.deepEqual(lines(of(["a", "b"])), [
      "pi-sdlc cannot continue the run context-flag (3f2b8c1e-5d6f-4a7b-8c9d-0e1f2a3b4c5d).",
      "It was begun by pi-sdlc 0.5.0.",
      "pi-sdlc 0.5.0 is installed.",
      "The record has shell check:a:0 where the run now asks for agent implement:a:0.",
      "The configuration or the build changed since the run began.",
      "To finish it: keep it, quit pi, restore the configuration and the build that it began with, start pi in this session again and resume the run.",
      ...LOOK,
      "Ending it brings the slices accepted before this step (a, b) to the partial branch sdlc/context-flag-partial, unless it or the feature branch sdlc/context-flag holds them; the result names the one that does, or has a warning. Another branch of that list may hold more.",
    ]);
  });

  test("the result claims no branch: only that one it names holds the slices accepted before the step", () => {
    const { ended } = of(["a", "b"]);
    assert.match(ended, /The record has shell check:a:0 .* The configuration or the build changed since the run began\./);
    assert.ok(ended.endsWith(`${LOOK_LINE} The feature or partial branch that this result names, if any, holds the slices accepted before this step (a, b), and may hold later ones. Another branch of that list may hold more.`), ended);
    assert.doesNotMatch(ended, /To finish|sdlc\/context-flag/);
  });

  test("without an accepted slice no branch is changed", () => {
    const q = of([]);
    assert.ok(q.dialog.endsWith("\nNo slice was accepted before this step, so ending it changes no branch."), q.dialog);
    assert.ok(q.ended.endsWith(" No slice was accepted before this step, so its end changed no branch."), q.ended);
    assert.doesNotMatch(q.waiting, /ending|its end/);
  });

  test("a step's name cannot break the lines", () => {
    const q = otherStep({ ...RUN, version: "0.5.0", differs: `the record has checkpoint x\ny${"z".repeat(9000)}`, accepted: [], prefix: "sdlc/" });
    assert.equal(lines(q).length, 10);
    for (const text of texts(q)) assert.ok(text.length < 3000);
  });
});

test("no command breaks in pi's dialog at 80 columns, which leaves 78 for a line, also for the longest slug", () => {
  const run = { ...RUN, slug: slugify("a".repeat(99)) };
  const all = [
    otherVersion({ ...run, begun: null, installed: "0.5.0" }), otherVersion({ ...run, begun: "0.5.0", installed: "0.5.1" }), noConfig({ ...run, version: "0.5.0", error: "e" }),
    otherStep({ ...run, version: "0.5.0", differs: "d", accepted: ["a"], prefix: "sdlc/" }),
  ];
  assert.deepEqual(all.map((q) => lines(q).filter(isCommand).length), [3, 1, 1, 1]);
  for (const line of all.flatMap(lines).filter(isCommand)) assert.ok(line.length <= 78, `${String(line.length)}: ${line}`);
});

describe("the commands, on a real repository", () => {
  const boxes: GitSandbox[] = [];
  after(() => boxes.forEach((b) => b.remove()));
  const OTHER_RUN = "4a4a4a4a-5d6f-4a7b-8c9d-0e1f2a3b4c5d";
  const own = (hex: string, run = RUN.runId): string => `pi-extensible-workflows/${run}/${hex.repeat(16)}`;
  /** A repository on `main` with one commit; `commit` adds one on `on`, a second later than the one before, and `branch` a branch. */
  function repository() {
    const box = gitSandbox("pi-sdlc-where-");
    boxes.push(box);
    const git = box.git();
    git("init", "-q", "-b", "main");
    let now = 1_750_000_000;
    const commit = (subject: string, ...on: string[]): string => {
      const date = `${String(now++)} +0000`;
      const tree = git("hash-object", "-t", "tree", "-w", "/dev/null");
      return box.git(box.dir, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })("commit-tree", tree, ...on.flatMap((p) => ["-p", p]), "-m", subject);
    };
    const base = commit("base");
    git("reset", "-q", "--soft", base);
    return { box, git, commit, base, branch: (name: string, at: string) => void git("branch", name, at) };
  }

  const names = [
    { prefix: "sdlc/", slug: "add-a-context-flag" },
    { prefix: "team_a/x-1/", slug: slugify("b".repeat(99)) },
    { prefix: "sdlc/", slug: slugify("Fix 'a' [b]* \\c? {d} $(e) `f`") },
  ];
  for (const { prefix, slug } of names) {
    test(`the list shows the three places of the run ${prefix}${slug} and nobody else's, whatever the owner's git is set to`, () => {
      const { box, git, base, branch } = repository();
      const feature = `${prefix}${slug}`;
      const wanted = [feature, `${feature}-partial`, own("a"), own("b")];
      for (const name of [...wanted, own("c", OTHER_RUN), "sdlc/other", slug === "x" ? "y" : `sdlc/not-${slug}`, slug]) branch(name, base);
      const command = whereCommand({ ...RUN, slug });
      const listed = (): string[] => {
        const r = box.sh(command);
        assert.deepEqual([r.status, r.stderr], [0, ""]);
        return r.stdout.trimEnd().split("\n").map((l) => l.trim().split(/\s+/)[0]);
      };
      assert.deepEqual(listed().sort(), [...wanted].sort());
      assert.match(box.sh(command).stdout, new RegExp(`${git("rev-parse", "--short", base)} base$`, "m"));
      for (const [key, value] of [["column.ui", "always"], ["column.branch", "always"], ["branch.sort", "-committerdate"], ["core.ignorecase", "true"]]) git("config", key, value);
      assert.deepEqual(listed().sort(), [...wanted].sort());
      git("worktree", "add", "-q", "../look", feature); // marked with a plus
      assert.match(box.sh(command).stdout, new RegExp(`^\\+ ${feature} `, "m"));
    });
  }

  describe("the two lines that make a branch of one's own", () => {
    const { commands, name } = ownBranch(RUN.runId);
    type Repository = ReturnType<typeof repository>;
    /** The shells of an owner that this machine has. */
    const shellsOf = ({ box }: Repository): string[] => ["sh", "bash", "zsh -f -o extendedglob"].filter((shell) => box.sh(`command -v ${shell.split(" ")[0]}`).status === 0);
    /** The branch's commit when `shell` reads the lines, or what git said. */
    const made = ({ box, git }: Repository, shell: string, script = commands.join("\n")): string => {
      writeFileSync(join(box.base, "lines"), `${script}\n`);
      const r = box.sh(`${shell} ../lines`);
      assert.equal(r.stdout, "");
      if (r.status !== 0) return r.stderr.trim();
      assert.equal(r.stderr, "");
      const at = git("rev-parse", `refs/heads/${name}`);
      git("branch", "-D", name);
      return at;
    };
    const everywhere = (r: Repository, want: string): void => {
      for (const shell of shellsOf(r)) for (const script of [commands.join("\n"), commands.join("; "), commands.map((l) => ` ${l}  `).join("\n")]) assert.equal(made(r, shell, script), want, shell);
      for (const type of ["basic", "extended", "perl", "fixed"]) {
        r.git("config", "grep.patternType", type);
        assert.equal(made(r, "sh"), want, type);
      }
    };

    test("slices one after the other: the last accepted one, below what the next slice has begun", () => {
      const r = repository();
      const alpha = r.commit("sdlc(add-x/alpha): Do alpha (all of it)", r.base);
      const beta = r.commit("sdlc(add-x/beta): Do beta: merge a, b", r.commit("snapshot", alpha));
      r.branch(own("a"), alpha);
      r.branch(own("b"), beta);
      r.branch(own("c"), r.commit("snapshot", beta));
      everywhere(r, beta);
    });

    test("after a wave: the last merge, not a slice of the next wave that is not accepted yet; the cleanup and the artifacts on top count", () => {
      const r = repository();
      const slices = ["alpha", "beta"].map((id) => r.commit(`sdlc(add-x/${id}): Do ${id}`, r.base));
      const merged = slices.reduce((tip, s) => r.commit("sdlc(add-x): merge it", tip, s), r.base);
      r.branch(own("a"), merged);
      slices.forEach((s, i) => r.branch(own(String(i)), s));
      r.branch(own("c"), r.commit("sdlc(add-x/gamma): Do gamma", merged));
      everywhere(r, merged);
      const artifacts = r.commit("sdlc(add-x): overview, design and plan", r.commit("sdlc(add-x): cleanup", merged));
      r.git("branch", "-f", own("a"), artifacts);
      everywhere(r, artifacts);
    });

    test("an earlier run of the same task that was merged, and another run's branches, are none of it", () => {
      const r = repository();
      const earlier = r.commit("sdlc(add-x): merge it", r.commit("sdlc(add-x/alpha): Do alpha", r.base), r.base);
      r.git("reset", "-q", "--soft", earlier);
      const alpha = r.commit("sdlc(add-x/alpha): Do alpha", earlier);
      r.branch(own("a"), alpha);
      r.branch(own("b", OTHER_RUN), r.commit("sdlc(add-x): merge it", alpha));
      everywhere(r, alpha);
    });

    test("without an accepted slice, or when it is there already: git refuses, and no branch is made or moved", () => {
      const r = repository();
      r.branch(own("a"), r.commit("snapshot", r.base));
      const before = r.git("for-each-ref");
      for (const shell of shellsOf(r)) assert.equal(made(r, shell), "fatal: not a valid object name: ''");
      assert.equal(r.git("for-each-ref"), before);
      r.branch(own("b"), r.commit("sdlc(add-x/alpha): Do alpha", r.base));
      r.branch(name, r.base);
      for (const shell of shellsOf(r)) assert.match(made(r, shell), /^fatal: a branch named 'my-3f2b8c1e' already exists$/);
      assert.equal(r.git("rev-parse", name), r.base);
    });
  });
});

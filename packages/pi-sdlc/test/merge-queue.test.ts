// The pure merge-queue core (spec §2.1–§2.4, amendments): the OID and ref guards, the byte-identical landing
// commands, the strict `-z` parser of `git merge-tree`, and (commit 2) the compact CheckRecord classifiers and
// packPlanWaves. The conformance tests run the emitted command against a real git in a scratch repository.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GIT_TIMEOUT_MS, userCheckCmd } from "../src/core/commands.ts";
import { CHECK_GRACE_MS, MAX_TIMER_MS } from "../src/core/config.ts";
import {
  MAX_FAILURE_SIGNATURE_JSON_BYTES,
  MAX_GATE_ID_JSON_BYTES,
  casUpdateRefCmd,
  checkoutBranchCmd,
  clipJsonBytes,
  commitTreeCmd,
  detachCheckoutCmd,
  gateCmd,
  isGitOid,
  isSafeBranchRef,
  mergeTreeCmd,
  parseCheckout,
  parseMergeTreeResult,
  readRefCmd,
  utf8JsonBytes,
} from "../src/core/merge-queue.ts";
import { classifyMergeTreeCheck, classifyShellGateCheck, packPlanWaves } from "../src/core/merge-queue.ts";
import type { MergeTreeOutcome } from "../src/core/merge-queue.ts";
import { packWaves } from "../src/core/waves.ts";
import type { Slice } from "../src/core/types.ts";
import { gitSandbox } from "./support/git.ts";
import type { GitSandbox } from "./support/git.ts";

const OID40 = "1edf817a5183dfd04d2bbf25075ffac0c6b0ac45";
const OID40_B = "53c1b847e2d11a31fc0ca9710a02e8f03bc4dddd";
const OID64 = "a".repeat(64);
const NUL = "\u0000";
/** pew's own git runs without the repository's hooks; so does the queue's. */
const GIT = "git -c core.hooksPath=/dev/null";
/** After a forced checkout: modified submodules emptied, untracked files gone, and then nothing may differ. */
const CLEANED =
  `{ ${GIT} -c core.quotePath=false diff-files --ignore-submodules=none | while IFS= read -r l; do case $l in ":160000 160000 "*) p="./\${l#*\t}"; rm -rf "$p" && mkdir "$p";; esac; done; :; } && ` +
  `${GIT} clean -ffdq && s=$(${GIT} status --porcelain --untracked-files=normal --ignore-submodules=none) && ` +
  `{ [ -z "$s" ] || { printf '%s\\n' 'not clean:' "$s" | head -n 6 >&2; false; }; }`;

describe("isGitOid", () => {
  test("accepts 40 and 64 lowercase hex digits", () => {
    assert.equal(isGitOid(OID40), true);
    assert.equal(isGitOid(OID64), true);
  });

  test("rejects other lengths, upper case, non-hex and surrounding text", () => {
    for (const bad of ["", "a".repeat(39), "a".repeat(41), "a".repeat(63), "a".repeat(65), "A".repeat(40), "g".repeat(40), ` ${OID40}`, `${OID40}\n`]) {
      assert.equal(isGitOid(bad), false, JSON.stringify(bad));
    }
  });
});

describe("isSafeBranchRef", () => {
  test("accepts a slice integration ref under refs/heads/", () => {
    assert.equal(isSafeBranchRef("refs/heads/pi-extensible-workflows/run-1"), true);
  });

  test("rejects main, master, an empty suffix and any ref outside refs/heads/", () => {
    for (const bad of ["refs/heads/main", "refs/heads/master", "refs/heads/", "refs/tags/v1", "heads/x", "x"]) {
      assert.equal(isSafeBranchRef(bad), false, bad);
    }
  });

  test("rejects the git-invalid forms: .., //, @{, whitespace, control characters, ~ ^ : ? * [ \\", () => {
    for (const bad of ["refs/heads/a..b", "refs/heads/a//b", "refs/heads/a@{b", "refs/heads/a b", "refs/heads/a\u0001b", "refs/heads/a\u007fb", "refs/heads/a\tb", "refs/heads/a~1", "refs/heads/a^", "refs/heads/a:b", "refs/heads/a?", "refs/heads/a*", "refs/heads/a[b", "refs/heads/a\\b"]) {
      assert.equal(isSafeBranchRef(bad), false, JSON.stringify(bad));
    }
  });

  test("rejects a trailing slash or dot, a component starting with a dot, and a component ending with .lock", () => {
    for (const bad of ["refs/heads/a/", "refs/heads/a.", "refs/heads/a/.b", "refs/heads/.a", "refs/heads/a.lock", "refs/heads/a.lock/b", "refs/heads/x/.lock"]) {
      assert.equal(isSafeBranchRef(bad), false, bad);
    }
  });
});

describe("mergeTreeCmd", () => {
  test("emits the byte-identical landing command: attributes pinned to the base, -z, messages, names only", () => {
    const cmd = mergeTreeCmd({ baseCommit: OID40, tipCommit: OID40_B, sliceCommit: OID40 });
    assert.equal(
      cmd.cmd,
      `${GIT} --attr-source='${OID40}' -c core.attributesFile=/dev/null merge-tree --write-tree -z --messages --name-only '${OID40_B}' '${OID40}'`,
    );
    assert.equal(cmd.timeoutMs, GIT_TIMEOUT_MS);
  });

  test("never passes --merge-base", () => {
    assert.equal(mergeTreeCmd({ baseCommit: OID64, tipCommit: OID64, sliceCommit: OID64 }).cmd.includes("--merge-base"), false);
  });

  test("takes OIDs only: a branch can move, and a tag can shadow its name", () => {
    const ok = { baseCommit: OID40, tipCommit: OID40, sliceCommit: OID40 };
    for (const bad of ["", "main", "slice-a", "refs/heads/slice-a", OID40.toUpperCase(), "-x"]) {
      for (const field of ["baseCommit", "tipCommit", "sliceCommit"] as const) {
        assert.throws(() => mergeTreeCmd({ ...ok, [field]: bad }), RangeError, `${field} ${JSON.stringify(bad)}`);
      }
    }
  });
});

describe("commitTreeCmd", () => {
  test("emits commit-tree with the tree and the two parents in order, the message quoted", () => {
    const cmd = commitTreeCmd({ treeOid: OID40, parents: [OID40, OID40_B], message: "merge slice-a" });
    assert.equal(cmd.cmd, `${GIT} commit-tree '${OID40}' -p '${OID40}' -p '${OID40_B}' -m 'merge slice-a'`);
    assert.equal(cmd.timeoutMs, GIT_TIMEOUT_MS);
  });

  test("rejects invalid OIDs and a blank message", () => {
    assert.throws(() => commitTreeCmd({ treeOid: "x", parents: [OID40, OID40], message: "m" }), RangeError);
    assert.throws(() => commitTreeCmd({ treeOid: OID40, parents: [OID40, "x"], message: "m" }), RangeError);
    assert.throws(() => commitTreeCmd({ treeOid: OID40, parents: [OID40, OID40], message: " " }), RangeError);
  });

  test("a NUL in the message is a RangeError (a shell word cannot hold one)", () => {
    assert.throws(() => commitTreeCmd({ treeOid: OID40, parents: [OID40, OID40], message: `a${NUL}b` }), RangeError);
  });
});

describe("the checkouts: detachCheckoutCmd, gateCmd, checkoutBranchCmd", () => {
  test("detach forces the commit by OID, then cleans, nested repositories too, and fails when that does not make it clean", () => {
    assert.equal(detachCheckoutCmd(OID40).cmd, `${GIT} checkout -q --force --detach '${OID40}' && ${CLEANED}`);
    assert.throws(() => detachCheckoutCmd("HEAD"), RangeError);
  });

  test("a gate starts on a clean checkout of its commit, in the same shell; without one the check has not run (125)", () => {
    const check = userCheckCmd("npm test", 1000);
    const gate = gateCmd(OID40, check);
    assert.equal(gate.cmd, `{ ${detachCheckoutCmd(OID40).cmd}; } || exit 125; ${check.cmd}`);
    assert.equal(gate.timeoutMs, 1000 + CHECK_GRACE_MS + GIT_TIMEOUT_MS, "the timer covers the checkout");
  });

  test("a gate's timer stays a valid timer", () => {
    assert.equal(gateCmd(OID40, userCheckCmd("true", MAX_TIMER_MS - CHECK_GRACE_MS)).timeoutMs, MAX_TIMER_MS);
  });

  test("the re-attach forces the branch, prints the branch, HEAD and its parents, and cleans", () => {
    const cmd = checkoutBranchCmd("pew/r1/integration");
    assert.equal(
      cmd.cmd,
      `${GIT} checkout -q --force 'pew/r1/integration' && ${GIT} symbolic-ref HEAD && ${GIT} rev-list --parents -n 1 HEAD && ${CLEANED}`,
    );
    assert.equal(cmd.timeoutMs, GIT_TIMEOUT_MS);
  });

  test("the re-attach refuses a protected branch, a full ref, an option and every unsafe name", () => {
    for (const bad of ["main", "master", "refs/heads/x", "-f", "a..b", "a b", "a\u0001", "x.lock", "", "a/"]) {
      assert.throws(() => checkoutBranchCmd(bad), RangeError, JSON.stringify(bad));
    }
  });
});

describe("parseCheckout", () => {
  test("reads the branch, HEAD and its parents", () => {
    assert.deepEqual(parseCheckout(`refs/heads/x\n${OID40} ${OID40_B} ${OID40}\n`), { ref: "refs/heads/x", head: OID40, parents: [OID40_B, OID40] });
    assert.deepEqual(parseCheckout(`refs/heads/x\n${OID64}\n`), { ref: "refs/heads/x", head: OID64, parents: [] });
  });

  test("any other text is null", () => {
    for (const bad of ["", "refs/heads/x\n", `refs/heads/x\n${OID40}`, `${OID40}\n`, `refs/heads/x\n${OID40} x\n`, `refs/heads/x\n${OID40}\n\n`]) {
      assert.equal(parseCheckout(bad), null, JSON.stringify(bad));
    }
  });
});

describe("casUpdateRefCmd", () => {
  const ok = { ref: "refs/heads/pi-extensible-workflows/run-1", newOid: OID40_B, expectedOldOid: OID40 };

  const cas = (oldOid: string): string =>
    `${GIT} update-ref --no-deref '${ok.ref}' '${OID40_B}' '${oldOid}' || [ "$(${GIT} rev-parse -q --verify '${ok.ref}')" = '${OID40_B}' ]`;

  test("emits update-ref with the ref, the new and the expected old value, or finds the ref at the new value", () => {
    assert.equal(casUpdateRefCmd(ok).cmd, cas(OID40));
  });

  test("the read of a ref prints its value", () => {
    assert.equal(readRefCmd(ok.ref).cmd, `${GIT} rev-parse -q --verify '${ok.ref}'`);
    assert.throws(() => readRefCmd("HEAD"), RangeError);
  });

  test("refuses main, master and every unsafe or non-heads ref", () => {
    for (const ref of ["refs/heads/main", "refs/heads/master", "refs/heads/a..b", "refs/heads/a//b", "refs/heads/x/.y", "refs/heads/a.lock", "refs/heads/a\u0001", "refs/remotes/o/x"]) {
      assert.throws(() => casUpdateRefCmd({ ...ok, ref }), RangeError, JSON.stringify(ref));
    }
  });

  test("refuses invalid new or expected OIDs", () => {
    assert.throws(() => casUpdateRefCmd({ ...ok, newOid: "HEAD" }), RangeError);
    assert.throws(() => casUpdateRefCmd({ ...ok, expectedOldOid: "" }), RangeError);
  });

  test("an all-zero new value (git would delete the ref) is refused, at either length", () => {
    assert.throws(() => casUpdateRefCmd({ ...ok, newOid: "0".repeat(40) }), RangeError);
    assert.throws(() => casUpdateRefCmd({ ...ok, newOid: "0".repeat(64) }), RangeError);
  });

  test("an all-zero expected old value (the ref must not exist yet) is allowed", () => {
    assert.equal(casUpdateRefCmd({ ...ok, expectedOldOid: "0".repeat(40) }).cmd, cas("0".repeat(40)));
    assert.equal(casUpdateRefCmd({ ...ok, expectedOldOid: "0".repeat(64) }).cmd, cas("0".repeat(64)));
  });
});

describe("parseMergeTreeResult: exit 0 (clean)", () => {
  test("a 40-hex tree OID, as git prints it with -z (tree, then the empty section separator), is clean", () => {
    assert.deepEqual(parseMergeTreeResult(0, `${OID40_B}${NUL}${NUL}`, ""), { kind: "clean", treeOid: OID40_B });
  });

  test("a 64-hex tree OID is clean", () => {
    assert.deepEqual(parseMergeTreeResult(0, OID64, ""), { kind: "clean", treeOid: OID64 });
  });

  test("a missing or malformed tree OID fails closed as infra_error", () => {
    const expected = { kind: "infra_error", exitCode: 0, message: "merge-tree exited 0 without a valid toplevel tree OID" };
    assert.deepEqual(parseMergeTreeResult(0, "", ""), expected);
    assert.deepEqual(parseMergeTreeResult(0, `${OID40.toUpperCase()}${NUL}`, ""), expected);
    assert.deepEqual(parseMergeTreeResult(0, "not-an-oid", ""), expected);
  });
});

describe("parseMergeTreeResult: exit 1 without a tree is infra_error, not a conflict", () => {
  test("an unknown ref (empty stdout, git's message on stderr) returns that message", () => {
    assert.deepEqual(parseMergeTreeResult(1, "", "merge-tree: nope - not something we can merge\n"), {
      kind: "infra_error",
      exitCode: 1,
      message: "merge-tree: nope - not something we can merge",
    });
  });

  test("an empty stderr gets a fixed text", () => {
    assert.deepEqual(parseMergeTreeResult(1, "", ""), {
      kind: "infra_error",
      exitCode: 1,
      message: "merge-tree exited 1 without a tree OID",
    });
  });
});

describe("parseMergeTreeResult: exit 1 is always a conflict with its tree", () => {
  test("empty file info (a directory-rename split) is still a conflict, with no paths", () => {
    const stdout = `${OID40}${NUL}${NUL}1${NUL}d${NUL}CONFLICT (directory rename unclear split)${NUL}CONFLICT (directory rename unclear split): Unclear where to rename d to.\n${NUL}`;
    const out = parseMergeTreeResult(1, stdout, "");
    assert.equal(out.kind, "conflict");
    assert.equal(out.kind === "conflict" && out.treeOid, OID40);
    assert.deepEqual(out.kind === "conflict" && out.conflictedPaths, []);
    assert.equal(out.kind === "conflict" && out.messages.length, 1);
    assert.equal(out.kind === "conflict" && out.hasSubmoduleConflict, false);
  });

  test("--name-only paths are deduplicated and sorted in ASCII order (no localeCompare)", () => {
    const stdout = `${OID40}${NUL}z.txt${NUL}B.txt${NUL}z.txt${NUL}a b.txt${NUL}${NUL}`;
    const out = parseMergeTreeResult(1, stdout, "");
    assert.deepEqual(out.kind === "conflict" && out.conflictedPaths, ["B.txt", "a b.txt", "z.txt"]);
  });

  test("default ls-files entries <mode> <oid> <stage><TAB><path> at stages 1 to 3 yield the bare path", () => {
    const stdout =
      `${OID40}${NUL}` +
      `100644 ${OID40} 1\ta b.txt${NUL}` +
      `100644 ${OID40_B} 2\ta b.txt${NUL}` +
      `100644 ${OID64} 3\tc.txt${NUL}${NUL}`;
    const out = parseMergeTreeResult(1, stdout, "");
    assert.deepEqual(out.kind === "conflict" && out.conflictedPaths, ["a b.txt", "c.txt"]);
  });

  test("an ls-files path with a line end is kept whole", () => {
    const out = parseMergeTreeResult(1, `${OID40}${NUL}100644 ${OID40} 1\tzz\nyy${NUL}${NUL}`, "");
    assert.deepEqual(out.kind === "conflict" && out.conflictedPaths, ["zz\nyy"]);
  });

  test("a non-ASCII path arrives raw and is kept whole", () => {
    const out = parseMergeTreeResult(1, `${OID40}${NUL}é é.txt${NUL}${NUL}`, "");
    assert.deepEqual(out.kind === "conflict" && out.conflictedPaths, ["é é.txt"]);
  });

  test("a content conflict's counted records are parsed: paths, conflict type and message", () => {
    const stdout =
      `${OID40}${NUL}a b.txt${NUL}${NUL}` +
      `1${NUL}a b.txt${NUL}Auto-merging${NUL}Auto-merging a b.txt\n${NUL}` +
      `1${NUL}a b.txt${NUL}CONFLICT (contents)${NUL}CONFLICT (content): Merge conflict in a b.txt\n${NUL}`;
    const out = parseMergeTreeResult(1, stdout, "");
    assert.equal(out.kind, "conflict");
    assert.deepEqual(out.kind === "conflict" && out.messages, [
      { paths: ["a b.txt"], conflictType: "Auto-merging", message: "Auto-merging a b.txt\n" },
      { paths: ["a b.txt"], conflictType: "CONFLICT (contents)", message: "CONFLICT (content): Merge conflict in a b.txt\n" },
    ]);
  });

  test("a record with several paths takes exactly its count", () => {
    const stdout = `${OID40}${NUL}${NUL}2${NUL}a${NUL}b${NUL}CONFLICT (rename/rename)${NUL}msg${NUL}`;
    const out = parseMergeTreeResult(1, stdout, "");
    assert.deepEqual(out.kind === "conflict" && out.messages, [{ paths: ["a", "b"], conflictType: "CONFLICT (rename/rename)", message: "msg" }]);
  });

  test("no messages after the file info (--no-messages) yields messages: []", () => {
    assert.deepEqual(parseMergeTreeResult(1, `${OID40}${NUL}a.txt${NUL}`, ""), {
      kind: "conflict",
      treeOid: OID40,
      conflictedPaths: ["a.txt"],
      messages: [],
      hasSubmoduleConflict: false,
    });
  });

  test("a submodule conflict is recognised by its conflict type or its message", () => {
    const byType = `${OID40}${NUL}sub${NUL}${NUL}1${NUL}sub${NUL}CONFLICT (submodule not initialized)${NUL}Failed to merge submodule sub (not checked out)\n${NUL}`;
    const byMessage = `${OID40}${NUL}sub${NUL}${NUL}1${NUL}sub${NUL}CONFLICT (contents)${NUL}Failed to merge submodule sub\n${NUL}`;
    const plain = `${OID40}${NUL}a${NUL}${NUL}1${NUL}a${NUL}CONFLICT (contents)${NUL}CONFLICT (content): x\n${NUL}`;
    const flagged = (stdout: string): boolean => {
      const out = parseMergeTreeResult(1, stdout, "");
      return out.kind === "conflict" && out.hasSubmoduleConflict;
    };
    assert.equal(flagged(byType), true);
    assert.equal(flagged(byMessage), true);
    assert.equal(flagged(plain), false);
  });

  test("truncated or non-numeric framing never throws: the rest becomes one unparsed message", () => {
    const truncated = parseMergeTreeResult(1, `${OID40}${NUL}${NUL}2${NUL}a${NUL}`, "");
    assert.deepEqual(truncated.kind === "conflict" && truncated.messages, [{ paths: [], conflictType: "unparsed", message: "2 a" }]);
    const garbage = parseMergeTreeResult(1, `${OID40}${NUL}${NUL}x${NUL}y${NUL}`, "");
    assert.deepEqual(garbage.kind === "conflict" && garbage.messages, [{ paths: [], conflictType: "unparsed", message: "x y" }]);
  });
});

describe("parseMergeTreeResult: exit 2 and above is infra_error, stdout ignored", () => {
  test("the stderr text is the message", () => {
    assert.deepEqual(parseMergeTreeResult(128, `${OID40}${NUL}a${NUL}`, "fatal: bad object\n"), {
      kind: "infra_error",
      exitCode: 128,
      message: "fatal: bad object",
    });
  });

  test("an empty stderr gets a fixed text with the code", () => {
    assert.deepEqual(parseMergeTreeResult(2, "", " "), {
      kind: "infra_error",
      exitCode: 2,
      message: "git merge-tree failed with exit code 2",
    });
  });
});

describe("conformance with the real git merge-tree", () => {
  /** A scratch repository whose branch is `main`; the caller commits the base. */
  function scratchRepo(prefix: string): GitSandbox {
    const sb = gitSandbox(prefix);
    sb.git()("init", "-q", "-b", "main");
    return sb;
  }

  function commitAll(sb: GitSandbox, message: string): string {
    sb.git()("add", "-A");
    sb.git()("commit", "-q", "-m", message);
    return sb.git()("rev-parse", "HEAD");
  }

  function write(sb: GitSandbox, path: string, text: string): void {
    mkdirSync(dirname(join(sb.dir, path)), { recursive: true });
    writeFileSync(join(sb.dir, path), text);
  }

  /** Runs the landing command through `sh -c` in the repository, as the adapter would, and parses what it resolves. */
  function landing(sb: GitSandbox, base: string, tip: string, branch: string): MergeTreeOutcome {
    return landingOf(sb, base, tip, sb.git()("rev-parse", `refs/heads/${branch}`));
  }

  function landingOf(sb: GitSandbox, base: string, tip: string, sliceCommit: string): MergeTreeOutcome {
    const cmd = mergeTreeCmd({ baseCommit: base, tipCommit: tip, sliceCommit });
    // LC_ALL=C: git's messages are English whatever the host's locale
    const r = sb.sh(`LC_ALL=C ${cmd.cmd}`);
    assert.notEqual(r.status, null, `killed by a signal: ${r.stderr}`);
    return parseMergeTreeResult(r.status ?? -1, r.stdout, r.stderr);
  }

  test("a clean merge yields the tree that git wrote", () => {
    const sb = scratchRepo("mq-clean-");
    try {
      write(sb, "f.txt", "base\n");
      const base = commitAll(sb, "base");
      sb.git()("checkout", "-q", "-b", "s1");
      write(sb, "s.txt", "slice\n");
      commitAll(sb, "s1");
      sb.git()("checkout", "-q", "main");
      write(sb, "m.txt", "main\n");
      const main = commitAll(sb, "main");

      const out = landing(sb, base, main, "s1");
      assert.equal(out.kind, "clean");
      if (out.kind !== "clean") return;
      assert.equal(sb.git()("cat-file", "-t", out.treeOid), "tree");
    } finally {
      sb.remove();
    }
  });

  test("a content conflict on a space-named and a non-ASCII path lists both, sorted, with their messages", () => {
    const sb = scratchRepo("mq-content-");
    try {
      write(sb, "a b.txt", "base\n");
      write(sb, "é é.txt", "base\n");
      const base = commitAll(sb, "base");
      sb.git()("checkout", "-q", "-b", "s1");
      write(sb, "a b.txt", "slice\n");
      write(sb, "é é.txt", "slice\n");
      commitAll(sb, "s1");
      sb.git()("checkout", "-q", "main");
      write(sb, "a b.txt", "main\n");
      write(sb, "é é.txt", "main\n");
      const main = commitAll(sb, "main");

      const out = landing(sb, base, main, "s1");
      assert.equal(out.kind, "conflict");
      if (out.kind !== "conflict") return;
      assert.equal(out.treeOid.length, 40);
      assert.deepEqual(out.conflictedPaths, ["a b.txt", "é é.txt"]);
      assert.ok(out.messages.some((m) => m.conflictType === "CONFLICT (contents)"));
      assert.equal(out.hasSubmoduleConflict, false);
    } finally {
      sb.remove();
    }
  });

  test("a directory-rename split is a conflict with empty file info, which stays a conflict", () => {
    const sb = scratchRepo("mq-dirrename-");
    try {
      for (let i = 1; i <= 6; i++) write(sb, `d/f${i}`, `${i}\n`);
      write(sb, "a.txt", "1\n2\n3\n4\n5\n");
      const base = commitAll(sb, "base");
      sb.git()("checkout", "-q", "-b", "s1");
      write(sb, "d/new", "new\n");
      write(sb, "a.txt", "1\n2\n3\n4\nslice\n");
      commitAll(sb, "s1");
      sb.git()("checkout", "-q", "main");
      // main splits d/ into two directories, so git cannot say where d/new goes; a.txt merges cleanly (line 1 vs line 5)
      write(sb, "a.txt", "main\n2\n3\n4\n5\n");
      for (let i = 1; i <= 3; i++) renameSync(join(sb.dir, `d/f${i}`), join(mkdirAt(sb, "e"), `f${i}`));
      for (let i = 4; i <= 6; i++) renameSync(join(sb.dir, `d/f${i}`), join(mkdirAt(sb, "f"), `f${i}`));
      const main = commitAll(sb, "split");

      const out = landing(sb, base, main, "s1");
      assert.equal(out.kind, "conflict");
      if (out.kind !== "conflict") return;
      assert.deepEqual(out.conflictedPaths, []);
      assert.equal(out.messages[0]?.conflictType, "Auto-merging");
      const split = out.messages.find((m) => m.conflictType.startsWith("CONFLICT"));
      assert.match(split?.conflictType ?? "", /directory rename/);
      const check = classifyMergeTreeCheck({ gateId: "merge-tree", durationMs: 1, artifactSha256: null, outcome: out });
      assert.equal(check.ok && check.value.status, "FAIL_MERGE_CONFLICT");
      assert.equal(check.ok && check.value.failureSignature, `merge-conflict:${split?.conflictType ?? ""}`);
    } finally {
      sb.remove();
    }
  });

  test("a submodule conflict is flagged, its path listed", () => {
    const sb = scratchRepo("mq-submodule-");
    try {
      const tree = sb.sh("git mktree </dev/null").stdout.trim();
      const c1 = sb.sh(`git commit-tree ${tree} -m c1`).stdout.trim();
      const c2 = sb.sh(`git commit-tree ${tree} -m c2`).stdout.trim();
      const c3 = sb.sh(`git commit-tree ${tree} -m c3`).stdout.trim();
      // a gitlink has no checkout here, so `git add -A` would drop it: the commits are made directly
      const gitlink = (oid: string): void => {
        sb.git()("update-index", "--add", "--cacheinfo", `160000,${oid},sub`);
      };
      gitlink(c1);
      sb.git()("commit", "-q", "-m", "base");
      const base = sb.git()("rev-parse", "HEAD");
      sb.git()("checkout", "-q", "-b", "s1");
      gitlink(c2);
      sb.git()("commit", "-q", "-m", "s1");
      sb.git()("checkout", "-q", "main");
      gitlink(c3);
      sb.git()("commit", "-q", "-m", "main");
      const main = sb.git()("rev-parse", "HEAD");

      const out = landing(sb, base, main, "s1");
      assert.equal(out.kind, "conflict");
      if (out.kind !== "conflict") return;
      assert.deepEqual(out.conflictedPaths, ["sub"]);
      assert.equal(out.hasSubmoduleConflict, true);
    } finally {
      sb.remove();
    }
  });

  test("an unknown slice commit is infra_error with exit 1 and git's message, not a conflict", () => {
    const sb = scratchRepo("mq-badref-");
    try {
      write(sb, "f.txt", "base\n");
      const base = commitAll(sb, "base");

      const out = landingOf(sb, base, base, OID40);
      assert.equal(out.kind, "infra_error");
      if (out.kind !== "infra_error") return;
      assert.equal(out.exitCode, 1);
      assert.match(out.message, /not something we can merge/);
    } finally {
      sb.remove();
    }
  });

  test("a branch that is a symbolic ref to main is replaced, and main stays where it was", () => {
    const sb = scratchRepo("mq-symref-");
    try {
      write(sb, "f.txt", "base\n");
      const base = commitAll(sb, "base");
      write(sb, "g.txt", "next\n");
      const main = commitAll(sb, "next");
      sb.git()("symbolic-ref", "refs/heads/integ2", "refs/heads/main");

      const r = sb.sh(casUpdateRefCmd({ ref: "refs/heads/integ2", newOid: base, expectedOldOid: main }).cmd);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(sb.git()("rev-parse", "refs/heads/main"), main);
      assert.equal(sb.git()("rev-parse", "refs/heads/integ2"), base);
      assert.notEqual(sb.sh("git symbolic-ref -q refs/heads/integ2").status, 0);
    } finally {
      sb.remove();
    }
  });
});

describe("the ref update and the re-attach on real git", () => {
  const INTEG = "pew/r1/integration";
  const REF = `refs/heads/${INTEG}`;

  /** The integration branch at `tip`, a slice of it and a merge commit of the two; HEAD is detached at `tip`. */
  function landable(prefix: string): { sb: GitSandbox; tip: string; slice: string; merge: string } {
    const sb = gitSandbox(prefix);
    const git = sb.git();
    git("init", "-q", "-b", "main");
    writeFileSync(join(sb.dir, "f.txt"), "base\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const tip = git("rev-parse", "HEAD");
    git("branch", INTEG);
    writeFileSync(join(sb.dir, "s.txt"), "slice\n");
    git("add", "-A");
    git("commit", "-q", "-m", "s1");
    const slice = git("rev-parse", "HEAD");
    const merge = git("commit-tree", `${slice}^{tree}`, "-p", tip, "-p", slice, "-m", "merge");
    git("checkout", "-q", "--detach", tip);
    return { sb, tip, slice, merge };
  }

  test("the ref update run twice succeeds twice; another writer's value is refused and kept", () => {
    const { sb, tip, slice, merge } = landable("mq-cas-");
    try {
      const { cmd } = casUpdateRefCmd({ ref: REF, newOid: merge, expectedOldOid: tip });
      assert.equal(sb.sh(cmd).status, 0);
      assert.equal(sb.sh(cmd).status, 0, "the run before the resume has moved it");
      assert.equal(sb.git()("rev-parse", REF), merge);

      sb.git()("update-ref", REF, slice);
      const lost = sb.sh(cmd);
      assert.notEqual(lost.status, 0);
      assert.match(lost.stderr, /cannot lock ref/);
      assert.equal(sb.git()("rev-parse", REF), slice);
    } finally {
      sb.remove();
    }
  });

  test("a tag with the branch's name does not win the re-attach, which reads back HEAD and both parents", () => {
    const { sb, tip, slice, merge } = landable("mq-attach-");
    try {
      sb.git()("tag", INTEG, slice);
      sb.git()("update-ref", REF, merge);
      const r = sb.sh(checkoutBranchCmd(INTEG).cmd);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(parseCheckout(r.stdout), { ref: REF, head: merge, parents: [tip, slice] });
      assert.equal(sb.git()("status", "--porcelain"), "");
    } finally {
      sb.remove();
    }
  });
});

/** Creates `<repo>/<name>/` (once) and returns its path. */
function mkdirAt(sb: GitSandbox, name: string): string {
  const path = join(sb.dir, name);
  mkdirSync(path, { recursive: true });
  return path;
}

describe("utf8JsonBytes and clipJsonBytes", () => {
  // the bytes a host counts; the core has no encoder
  const hostBytes = (s: string): number => Buffer.byteLength(JSON.stringify(s), "utf8");
  const LONE = "\ud83d";
  const TEXTS = ["", "abc", 'a"b\\c', "a\nb\u0001\u007f", "é€", "\u{1f600}x", LONE, `a${LONE}b`, "\u2028"];

  test("counts the UTF-8 bytes of the JSON string: quotes, escapes, 2 to 4 byte letters, a lone surrogate", () => {
    for (const s of TEXTS) assert.equal(utf8JsonBytes(s), hostBytes(s), JSON.stringify(s));
    assert.equal(utf8JsonBytes(""), 2);
  });

  test("a text that fits is returned as it is, at the exact bound too", () => {
    for (const s of TEXTS) assert.equal(clipJsonBytes(s, hostBytes(s)), s);
  });

  test("a longer text is cut to its longest prefix of whole code points that fits", () => {
    const text = TEXTS.join("");
    const points = Array.from(text);
    for (let max = 2; max < hostBytes(text); max++) {
      const out = clipJsonBytes(text, max);
      const n = Array.from(out).length;
      assert.equal(out, points.slice(0, n).join(""), `${max}: a prefix of whole code points`);
      assert.ok(hostBytes(out) <= max, `${max}`);
      assert.ok(hostBytes(points.slice(0, n + 1).join("")) > max, `${max}: one more would not fit`);
    }
  });

  test("a bound that cannot hold the two quotes, or is no safe integer, is refused", () => {
    for (const bad of [1, 0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) assert.throws(() => clipJsonBytes("a", bad), RangeError, String(bad));
  });

  test("both classifiers cut the gate id and the signature to their share of the result", () => {
    const long = '"é\u{1f600}'.repeat(100);
    const conflict: MergeTreeOutcome = { kind: "conflict", treeOid: OID40, conflictedPaths: [long], messages: [], hasSubmoduleConflict: false };
    const records = [
      classifyMergeTreeCheck({ gateId: ` ${long}`, durationMs: 0, outcome: conflict }),
      classifyShellGateCheck({ gateId: ` ${long}`, scope: "post_merge", durationMs: 0, exitCode: 1, failureSignature: long }),
    ];
    assert.deepEqual([MAX_GATE_ID_JSON_BYTES, MAX_FAILURE_SIGNATURE_JSON_BYTES], [64, 128]);
    for (const r of records) {
      assert.ok(r.ok);
      assert.equal(r.value.gateId, clipJsonBytes(long, 64));
      const signature = hostBytes(r.value.failureSignature ?? "");
      assert.ok(signature <= 128 && signature > 128 - 4, `cut, not dropped: ${signature}`);
    }
  });
});

describe("classifyMergeTreeCheck", () => {
  const base = { gateId: "merge-tree", durationMs: 12, artifactSha256: null };
  const conflict = (over: Partial<Extract<MergeTreeOutcome, { kind: "conflict" }>>): MergeTreeOutcome => ({
    kind: "conflict",
    treeOid: OID40,
    conflictedPaths: [],
    messages: [],
    hasSubmoduleConflict: false,
    ...over,
  });

  test("a clean merge is a post_merge PASS with exit 0 and no command", () => {
    assert.deepEqual(classifyMergeTreeCheck({ ...base, outcome: { kind: "clean", treeOid: OID40 } }), {
      ok: true,
      value: {
        gateId: "merge-tree",
        scope: "post_merge",
        status: "PASS",
        exitCode: 0,
        durationMs: 12,
        command: null,
        skipReason: null,
        artifactSha256: null,
        failureSignature: null,
      },
    });
  });

  test("a content conflict is FAIL_MERGE_CONFLICT, signed by its first path", () => {
    const out = classifyMergeTreeCheck({ ...base, outcome: conflict({ conflictedPaths: ["a.txt", "b.txt"] }) });
    assert.equal(out.ok && out.value.status, "FAIL_MERGE_CONFLICT");
    assert.equal(out.ok && out.value.exitCode, 1);
    assert.equal(out.ok && out.value.failureSignature, "merge-conflict:a.txt");
  });

  test("a submodule conflict is signed as the submodule, whatever the paths", () => {
    const out = classifyMergeTreeCheck({ ...base, outcome: conflict({ conflictedPaths: ["sub"], hasSubmoduleConflict: true }) });
    assert.equal(out.ok && out.value.failureSignature, "merge-conflict:submodule");
  });

  test("without paths, a directory-rename split is signed by the first CONFLICT message, not a clean auto-merge before it", () => {
    const messages = [
      { paths: ["a.txt"], conflictType: "Auto-merging", message: "Auto-merging a.txt\n" },
      { paths: ["d"], conflictType: "CONFLICT(directory rename unclear split)", message: "m" },
    ];
    const out = classifyMergeTreeCheck({ ...base, outcome: conflict({ messages }) });
    assert.equal(out.ok && out.value.status, "FAIL_MERGE_CONFLICT");
    assert.equal(out.ok && out.value.failureSignature, "merge-conflict:CONFLICT(directory rename unclear split)");
  });

  test("without paths and without a CONFLICT message, the signature is tree", () => {
    const messages = [
      { paths: ["a.txt"], conflictType: "Auto-merging", message: "Auto-merging a.txt\n" },
      { paths: [], conflictType: "unparsed", message: "x" },
    ];
    const out = classifyMergeTreeCheck({ ...base, outcome: conflict({ messages }) });
    assert.equal(out.ok && out.value.failureSignature, "merge-conflict:tree");
  });

  test("a conflict with neither paths nor messages is signed as the tree", () => {
    const out = classifyMergeTreeCheck({ ...base, outcome: conflict({}) });
    assert.equal(out.ok && out.value.failureSignature, "merge-conflict:tree");
  });

  test("an infra_error is INFRA_ERROR with the merge-tree exit code in the signature", () => {
    const out = classifyMergeTreeCheck({ ...base, outcome: { kind: "infra_error", exitCode: 128, message: "fatal" } });
    assert.deepEqual(out.ok && out.value && { s: out.value.status, c: out.value.exitCode, f: out.value.failureSignature }, {
      s: "INFRA_ERROR",
      c: 128,
      f: "merge-tree-infra:128",
    });
  });

  test("the artifact digest is carried; a malformed one, a blank gate id or a bad duration fail closed", () => {
    const sha = "b".repeat(64);
    const ok = classifyMergeTreeCheck({ ...base, artifactSha256: sha, outcome: { kind: "clean", treeOid: OID40 } });
    assert.equal(ok.ok && ok.value.artifactSha256, sha);
    assert.equal(classifyMergeTreeCheck({ ...base, artifactSha256: "XYZ", outcome: { kind: "clean", treeOid: OID40 } }).ok, false);
    assert.equal(classifyMergeTreeCheck({ ...base, gateId: " ", outcome: { kind: "clean", treeOid: OID40 } }).ok, false);
    assert.equal(classifyMergeTreeCheck({ ...base, durationMs: -1, outcome: { kind: "clean", treeOid: OID40 } }).ok, false);
  });
});

describe("classifyShellGateCheck", () => {
  const base = { gateId: "tests", scope: "slice_gate" as const, durationMs: 5 };

  test("exit 0 is PASS with no signature and no command", () => {
    assert.deepEqual(classifyShellGateCheck({ ...base, exitCode: 0 }), {
      ok: true,
      value: {
        gateId: "tests",
        scope: "slice_gate",
        status: "PASS",
        exitCode: 0,
        durationMs: 5,
        command: null,
        skipReason: null,
        artifactSha256: null,
        failureSignature: null,
      },
    });
  });

  test("a timeout is TIMED_OUT before anything else, signed timed-out unless given", () => {
    const out = classifyShellGateCheck({ ...base, exitCode: null, timedOut: true, infraError: true, failureSignature: "t" });
    assert.deepEqual(out.ok && { s: out.value.status, f: out.value.failureSignature, c: out.value.exitCode }, { s: "TIMED_OUT", f: "t", c: null });
    const plain = classifyShellGateCheck({ ...base, exitCode: 0, timedOut: true });
    assert.deepEqual(plain.ok && { s: plain.value.status, f: plain.value.failureSignature }, { s: "TIMED_OUT", f: "timed-out" });
  });

  test("an infra error is INFRA_ERROR (after a timeout), signed infra-error unless given", () => {
    const out = classifyShellGateCheck({ ...base, exitCode: 127, infraError: true });
    assert.deepEqual(out.ok && { s: out.value.status, c: out.value.exitCode, f: out.value.failureSignature }, {
      s: "INFRA_ERROR",
      c: 127,
      f: "infra-error",
    });
  });

  test("a null exit code without a timeout or an infra error is NOT_RUN", () => {
    const out = classifyShellGateCheck({ ...base, exitCode: null });
    assert.deepEqual(out.ok && { s: out.value.status, c: out.value.exitCode, f: out.value.failureSignature }, {
      s: "NOT_RUN",
      c: null,
      f: "no-exit-code",
    });
  });

  test("a non-zero exit is FAIL_CODE in a slice gate and FAIL_INTEGRATION after the merge", () => {
    const slice = classifyShellGateCheck({ ...base, exitCode: 2 });
    assert.deepEqual(slice.ok && { s: slice.value.status, f: slice.value.failureSignature }, { s: "FAIL_CODE", f: "exit-2" });
    const post = classifyShellGateCheck({ ...base, scope: "post_merge", exitCode: 3, failureSignature: "boom" });
    assert.deepEqual(post.ok && { s: post.value.status, c: post.value.exitCode, f: post.value.failureSignature }, {
      s: "FAIL_INTEGRATION",
      c: 3,
      f: "boom",
    });
  });

  test("every record has command null, the scope and gate id given, and the digest carried", () => {
    const sha = "c".repeat(64);
    const out = classifyShellGateCheck({ ...base, scope: "post_merge", exitCode: 0, artifactSha256: sha });
    assert.deepEqual(out.ok && { g: out.value.gateId, sc: out.value.scope, cmd: out.value.command, a: out.value.artifactSha256 }, {
      g: "tests",
      sc: "post_merge",
      cmd: null,
      a: sha,
    });
  });

  test("an invalid duration fails closed", () => {
    assert.equal(classifyShellGateCheck({ ...base, durationMs: 1.5, exitCode: 0 }).ok, false);
  });
});

describe("packPlanWaves", () => {
  const slice = (id: string, over: Partial<Slice> = {}): Slice => ({
    id,
    goal: `goal ${id}`,
    files: [`src/${id}.ts`],
    tests: [`test/${id}.test.ts`],
    check: "true",
    estImplLines: 10,
    covers: ["AC-1"],
    ...over,
  });
  const three = [slice("a"), slice("b"), slice("c", { dependsOn: ["zz"] })];

  test("without acceptedSliceCount it is packWaves, unchanged", () => {
    assert.deepEqual(packPlanWaves(three), packWaves(three));
    assert.deepEqual(packPlanWaves(three, { maxWaveWidth: 1 }), packWaves(three, { maxWaveWidth: 1 }));
  });

  test("trailing adjustment slices depend on every accepted id, in order, and the input is not mutated", () => {
    const before = structuredClone(three);
    const out = packPlanWaves(three, { acceptedSliceCount: 1 });
    assert.deepEqual(out, packWaves([slice("a"), slice("b", { dependsOn: ["a"] }), slice("c", { dependsOn: ["a"] })]));
    assert.deepEqual(three, before);
    assert.equal(out.ok && out.value.waves.length, 2);
    assert.deepEqual(out.ok && out.value.waves.map((w) => w.sliceIds), [["a"], ["b", "c"]]);
  });

  test("the override replaces an earlier dependsOn with all accepted ids", () => {
    const out = packPlanWaves(three, { acceptedSliceCount: 2 });
    assert.deepEqual(out, packWaves([slice("a"), slice("b"), slice("c", { dependsOn: ["a", "b"] })]));
  });

  test("zero accepted slices gives every slice an empty dependsOn; all accepted changes nothing", () => {
    assert.deepEqual(packPlanWaves(three, { acceptedSliceCount: 0 }), packWaves(three.map((s) => ({ ...s, dependsOn: [] }))));
    assert.deepEqual(packPlanWaves(three, { acceptedSliceCount: 3 }), packWaves(three.map((s) => (s.id === "c" ? { ...s, dependsOn: ["zz"] } : s))));
  });

  test("the packer's own options still apply to the normalized slices", () => {
    const out = packPlanWaves(three, { acceptedSliceCount: 1, maxWaveWidth: 1 });
    assert.deepEqual(out.ok && out.value.waves.map((w) => w.sliceIds), [["a"], ["b"], ["c"]]);
  });

  test("an out-of-range, negative, fractional or non-finite count is refused with the range", () => {
    const expected = { ok: false, errors: ["acceptedSliceCount must be a safe integer in 0..3"] };
    for (const n of [-1, 4, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.deepEqual(packPlanWaves(three, { acceptedSliceCount: n }), expected, String(n));
    }
  });

  test("an empty slice list is packWaves' refusal", () => {
    assert.deepEqual(packPlanWaves([], { acceptedSliceCount: 0 }), { ok: false, errors: ["slices must be non-empty"] });
  });
});

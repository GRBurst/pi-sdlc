// `checkpoint` and `writeFiles` of the effect interpreter (M2.2b), against the fake ctx (its `checkpoint` runs
// the `validateCheckpoint` mirror) and real temp dirs. Values are what the core's decoders accept.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeInterpreter } from "../src/adapter/interpreter.ts";
import { makeShowOverview, OVERVIEW_ENTRY } from "../src/adapter/overview-view.ts";
import { adjustCheckpoint, shiftCheckpoint } from "../src/core/proposal.ts";
import { C1_CONTEXT_MAX, TRUNCATION_LINE, c1Checkpoint } from "../src/core/brief.ts";
import { checkpointValue, writeValue } from "../src/core/decode.ts";
import type { Design, Effect } from "../src/core/types.ts";
import { makeFakeCtx } from "./support/fake-ctx.ts";
import type { Respond } from "./support/fake-ctx.ts";

const TIMEOUTS = { agentMs: 1, implementMs: 2, checkMs: 3 };
type Checkpoint = Extract<Effect, { kind: "checkpoint" }>;
type Write = Extract<Effect, { kind: "writeFiles" }>;

async function rig(over: { respond?: Respond; showOverview?: (p: string) => Promise<void>; worktrees?: Record<string, string>; launch?: (root: string) => string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "sdlc-write-"));
  const ctx = makeFakeCtx({ respond: over.respond });
  const interpret = makeInterpreter(ctx, {
    timeouts: TIMEOUTS,
    budgetMarks: { take: () => undefined },
    readUsage: async () => ({ usage: null, usageError: "x" }),
    showOverview: over.showOverview,
    dirs: {
      launch: () => (over.launch === undefined ? join(root, "launch", "nonce") : over.launch(root)),
      archive: () => join(root, "archive"),
      worktree: (name) => (over.worktrees ?? { "slice-a": join(root, "wt") })[name],
    },
  });
  return { root, ctx, interpret, done: () => rm(root, { recursive: true, force: true }) };
}

// ~6 KiB overview full of newlines and quotes (a typical C1 file content).
const OVERVIEW = Array.from({ length: 120 }, (_, i) => `line ${i}: "quoted" and \\ back\tslash`).join("\n");
const cp = (over: Partial<Checkpoint> = {}): Checkpoint => ({
  kind: "checkpoint", name: "design", prompt: "Approve the design? Overview: /x/overview.md", context: ["a", "b"], view: null, ...over,
});

test("checkpoint: view null → no showOverview, value {approved, viewWarning: null}", async () => {
  let shown = 0;
  const r = await rig({ showOverview: async () => void shown++ });
  const res = await r.interpret(cp());
  assert.equal(shown, 0);
  assert.deepEqual(res, { ok: true, value: { approved: true, viewWarning: null } });
  assert.deepEqual(r.ctx.calls, [{ op: "checkpoint", input: { name: "design", prompt: cp().prompt, context: ["a", "b"] } }]);
  await r.done();
});

test("checkpoint: the overview is shown first, then the dialog; the view never reaches pew", async () => {
  const order: string[] = [];
  const r = await rig({
    respond: () => (order.push("dialog"), false),
    showOverview: async (p) => void order.push(`show:${p}`),
  });
  const res = await r.interpret(cp({ view: "/x/overview.md" }));
  assert.deepEqual(order, ["show:/x/overview.md", "dialog"]);
  assert.deepEqual(res, { ok: true, value: { approved: false, viewWarning: null } });
  assert.deepEqual(Object.keys((r.ctx.calls[0] as { input: object }).input), ["name", "prompt", "context"]);
  await r.done();
});

test("checkpoint: a showOverview throw becomes viewWarning; the dialog still runs", async () => {
  const r = await rig({ showOverview: async () => { throw new Error("ENOENT: /x/overview.md"); } });
  const res = await r.interpret(cp({ view: "/x/overview.md" }));
  assert.deepEqual(res, { ok: true, value: { approved: true, viewWarning: "overview: ENOENT: /x/overview.md" } });
  assert.equal(r.ctx.calls.length, 1);
  await r.done();
});

test("checkpoint: no showOverview dep → the view is ignored", async () => {
  const r = await rig();
  const res = await r.interpret(cp({ view: "/x/overview.md" }));
  assert.deepEqual(res, { ok: true, value: { approved: true, viewWarning: null } });
  await r.done();
});

test("checkpoint: the value decodes with the core's checkpointValue", async () => {
  const r = await rig({ showOverview: async () => { throw new Error("boom"); } });
  const res = await r.interpret(cp({ view: "/v" }));
  assert.ok(res.ok);
  assert.deepEqual(checkpointValue(res.value), { approved: true, viewWarning: "overview: boom" });
  await r.done();
});

test("checkpoint: a dialog error is a failed effect with pew's code", async () => {
  const { workflowError } = await import("./support/fake-ctx.ts");
  const r = await rig({ respond: () => { throw workflowError("CANCELLED", "Workflow cancelled"); } });
  assert.deepEqual(await r.interpret(cp()), { ok: false, code: "CANCELLED", message: "Workflow cancelled" });
  await r.done();
});

test("checkpoint: a run that pew has ended already is CANCELLED, as at every other call; the code's other causes stay", async () => {
  const { workflowError } = await import("./support/fake-ctx.ts");
  // pew's texts: host-runtime.ts:74, host.ts:939
  for (const [message, code] of [
    ["Cannot await input for interrupted run", "CANCELLED"],
    ["Cannot await input for stopped run", "CANCELLED"],
    ["Foreground checkpoints require UI", "RESUME_INCOMPATIBLE"],
  ]) {
    const r = await rig({ respond: () => { throw workflowError("RESUME_INCOMPATIBLE", message); } });
    assert.deepEqual(await r.interpret(cp()), { ok: false, code, message });
    await r.done();
  }
});

test("the fake has teeth: a 6 KiB overview as a raw-string context is rejected, the real context is what the core builds", async () => {
  assert.ok(Buffer.byteLength(OVERVIEW) > 4096);
  const r = await rig();
  const bad = await r.interpret(cp({ context: OVERVIEW as unknown as string[] }));
  assert.deepEqual(bad.ok, false);
  assert.equal(bad.ok ? "" : bad.code, "INVALID_METADATA");
  await r.done();
});

const DESIGN: Design = {
  title: "A --context flag",
  summary: "Copy each file into the launch dir.",
  design: "Parse the flags, copy the files.",
  requirements: [{ id: "AC-1", kind: "ac", text: "a" }, { id: "AC-2", kind: "ac", text: "b" }],
  assumptions: [],
  alternatives: [],
  riskSignals: [],
  tier: "standard",
  tierRationale: "The task names no tier.",
};

test("the real c1Checkpoint with a 6 KiB overview passes the interpreter and pew's validation; the context is the capped lines", async () => {
  assert.ok(Buffer.byteLength(OVERVIEW) > 4096);
  const path = "/home/u/.pi/agent/pi-sdlc/launch/n/overview.md";
  const c1 = c1Checkpoint(DESIGN, "standard", path, OVERVIEW);
  const r = await rig({ showOverview: async () => undefined });
  const res = await r.interpret({ kind: "checkpoint", ...c1 });
  assert.deepEqual(res, { ok: true, value: { approved: true, viewWarning: null } });
  const sent = (r.ctx.calls[0] as { input: { context: string[] } }).input.context;
  assert.deepEqual(sent, c1.context);
  assert.ok(Buffer.byteLength(JSON.stringify(sent)) <= C1_CONTEXT_MAX);
  assert.equal(sent.at(-1), TRUNCATION_LINE);
  assert.equal(sent[0], OVERVIEW.split("\n")[0]);
  await r.done();
});

test("writeFiles launch: writes under the launch dir, value {dir, files} absolute", async () => {
  const r = await rig();
  const res = await r.interpret({ kind: "writeFiles", target: "launch", worktree: null, files: { "overview.md": OVERVIEW } } as Write);
  const dir = join(r.root, "launch", "nonce");
  assert.deepEqual(res, { ok: true, value: { dir, files: [join(dir, "overview.md")] } });
  assert.ok(res.ok);
  assert.equal(await readFile(join(dir, "overview.md"), "utf8"), OVERVIEW);
  assert.deepEqual(writeValue(res.value), { dir, files: [join(dir, "overview.md")] });
  await r.done();
});

test("writeFiles archive: nested names create dirs", async () => {
  const r = await rig();
  const res = await r.interpret({ kind: "writeFiles", target: "archive", worktree: null, files: { "report.md": "R", "evidence/a.b.txt": "E" } } as Write);
  const dir = join(r.root, "archive");
  assert.deepEqual(res, { ok: true, value: { dir, files: [join(dir, "report.md"), join(dir, "evidence", "a.b.txt")] } });
  assert.equal(await readFile(join(dir, "evidence", "a.b.txt"), "utf8"), "E");
  await r.done();
});

test("writeFiles worktree: resolves the worktree name to its path", async () => {
  const r = await rig();
  const res = await r.interpret({ kind: "writeFiles", target: "worktree", worktree: "slice-a", files: { "docs/sdlc/s/plan.md": "P" } } as Write);
  const dir = join(r.root, "wt");
  assert.deepEqual(res, { ok: true, value: { dir, files: [join(dir, "docs/sdlc/s/plan.md")] } });
  assert.equal(await readFile(join(dir, "docs/sdlc/s/plan.md"), "utf8"), "P");
  await r.done();
});

test("writeFiles refusals: unknown worktree, no worktree name, escaping or absolute names, no dirs dep", async () => {
  const r = await rig();
  const w = (target: Write["target"], worktree: string | null, files: Record<string, string>) =>
    r.interpret({ kind: "writeFiles", target, worktree, files } as Write);
  for (const res of [
    await w("worktree", "nope", { "a": "x" }),
    await w("worktree", null, { "a": "x" }),
    await w("archive", null, { "../evil": "x" }),
    await w("archive", null, { "/etc/evil": "x" }),
  ]) {
    assert.equal(res.ok, false);
    assert.equal(res.ok ? "" : res.code, "INTERNAL_ERROR");
  }
  const bare = makeInterpreter(makeFakeCtx(), { timeouts: TIMEOUTS, budgetMarks: { take: () => undefined }, readUsage: async () => ({ usage: null, usageError: "x" }) });
  assert.equal((await bare({ kind: "writeFiles", target: "launch", worktree: null, files: { a: "x" } } as Write)).ok, false);
  await r.done();
});

test("writeFiles: a write failure is a failed effect with INTERNAL_ERROR (the node code stays in the message), not a throw", async () => {
  const r = await rig();
  const res = await r.interpret({ kind: "writeFiles", target: "archive", worktree: null, files: { "a/b": "x", a: "y" } } as Write);
  assert.equal(res.ok, false);
  assert.equal(res.ok ? "" : res.code, "INTERNAL_ERROR");
  assert.match(res.ok ? "" : res.message, /^writeFiles: .*(EISDIR|EEXIST|ENOTDIR)/);
  await r.done();
});

test("writeFiles: names are validated before any write (a bad name after a good one writes nothing)", async () => {
  const r = await rig();
  const res = await r.interpret({ kind: "writeFiles", target: "archive", worktree: null, files: { "a.md": "A", "../x": "X" } } as Write);
  assert.equal(res.ok, false);
  await assert.rejects(readFile(join(r.root, "archive", "a.md")), /ENOENT/);
  await assert.rejects(readdir(join(r.root, "archive")), /ENOENT/);
  await r.done();
});

test("writeFiles: names that normalize outside the target or onto it are refused", async () => {
  const r = await rig();
  for (const name of ["a/../../x", "", ".", "a/..", "..", "./"]) {
    const res = await r.interpret({ kind: "writeFiles", target: "archive", worktree: null, files: { [name]: "x" } } as Write);
    assert.equal(res.ok, false, `name ${JSON.stringify(name)}`);
  }
  const fine = await r.interpret({ kind: "writeFiles", target: "archive", worktree: null, files: { "./a/../b.md": "x" } } as Write);
  assert.deepEqual(fine, { ok: true, value: { dir: join(r.root, "archive"), files: [join(r.root, "archive", "b.md")] } });
  await r.done();
});

test("writeFiles: a relative directory from dirs is refused", async () => {
  const r = await rig({ launch: () => "relative/launch" });
  const res = await r.interpret({ kind: "writeFiles", target: "launch", worktree: null, files: { a: "x" } } as Write);
  assert.equal(res.ok, false);
  await r.done();
});

test("writeFiles: the returned dir is normalized and the files lie under it", async () => {
  const r = await rig({ launch: (root) => `${root}//launch/./n/` });
  const res = await r.interpret({ kind: "writeFiles", target: "launch", worktree: null, files: { "overview.md": "O" } } as Write);
  const dir = join(r.root, "launch", "n");
  assert.deepEqual(res, { ok: true, value: { dir, files: [join(dir, "overview.md")] } });
  assert.ok(res.ok);
  assert.deepEqual(writeValue(res.value), { dir, files: [`${dir}/overview.md`] });
  await r.done();
});

test("writeFiles: a planted directory symlink in the target is refused and nothing lands outside", async () => {
  const r = await rig();
  const outside = join(r.root, "outside");
  await mkdir(outside);
  await mkdir(join(r.root, "wt"));
  await symlink(outside, join(r.root, "wt", "docs"));
  const res = await r.interpret({ kind: "writeFiles", target: "worktree", worktree: "slice-a", files: { "docs/sdlc/s/plan.md": "P" } } as Write);
  assert.equal(res.ok, false);
  assert.equal(res.ok ? "" : res.code, "INTERNAL_ERROR");
  assert.match(res.ok ? "" : res.message, /symbolic link/);
  assert.deepEqual(await readdir(outside), []);
  await r.done();
});

test("writeFiles: a planted file symlink is refused and its target stays untouched", async () => {
  const r = await rig();
  const outside = join(r.root, "bashrc");
  await writeFile(outside, "ORIGINAL");
  await mkdir(join(r.root, "wt", "docs"), { recursive: true });
  await symlink(outside, join(r.root, "wt", "docs", "plan.md"));
  const res = await r.interpret({ kind: "writeFiles", target: "worktree", worktree: "slice-a", files: { "docs/plan.md": "P" } } as Write);
  assert.equal(res.ok, false);
  assert.equal(res.ok ? "" : res.code, "INTERNAL_ERROR");
  assert.equal(await readFile(outside, "utf8"), "ORIGINAL");
  await r.done();
});

test("writeFiles: a symlink among several files refuses all of them (nothing written)", async () => {
  const r = await rig();
  const outside = join(r.root, "outside");
  await mkdir(outside);
  await mkdir(join(r.root, "wt"));
  await symlink(outside, join(r.root, "wt", "evil"));
  const res = await r.interpret({ kind: "writeFiles", target: "worktree", worktree: "slice-a", files: { "good.md": "G", "evil/x.md": "X" } } as Write);
  assert.equal(res.ok, false);
  await assert.rejects(readFile(join(r.root, "wt", "good.md")), /ENOENT/);
  assert.deepEqual(await readdir(outside), []);
  await r.done();
});

test("writeFiles: an existing regular file is overwritten", async () => {
  const r = await rig();
  await mkdir(join(r.root, "wt", "docs"), { recursive: true });
  await writeFile(join(r.root, "wt", "docs", "plan.md"), "OLD, longer than the new text");
  const res = await r.interpret({ kind: "writeFiles", target: "worktree", worktree: "slice-a", files: { "docs/plan.md": "NEW" } } as Write);
  assert.ok(res.ok);
  assert.equal(await readFile(join(r.root, "wt", "docs", "plan.md"), "utf8"), "NEW");
  await r.done();
});

// M6.30: the guardian's proposals (`sdlc-shift-q<n>`, `sdlc-adjust`) take the same display path as C1's overview:
// one `sdlc-overview` entry {path, text} before the dialog, only for a foreground attached run; pew sees {name, prompt, context}.
const FG = { mode: "foreground", state: "attached" };
type Delivery = { mode: string; state: string } | null;

function viewRig(delivery: Delivery, files: Record<string, string>, answer = true) {
  const order: string[] = [];
  const entries: { type: string; data: unknown }[] = [];
  const ctx = makeFakeCtx({ respond: () => (order.push("dialog"), answer) });
  const interpret = makeInterpreter(ctx, {
    timeouts: TIMEOUTS,
    budgetMarks: { take: () => undefined },
    readUsage: async () => ({ usage: null, usageError: "x" }),
    showOverview: makeShowOverview({
      pi: { appendEntry: (type, data) => (order.push("entry"), void entries.push({ type, data })) },
      readText: async (p) => files[p] ?? Promise.reject(new Error(`ENOENT: ${p}`)),
      delivery: async () => delivery,
    }),
  });
  return { order, entries, ctx, interpret };
}
const asEffect = (c: ReturnType<typeof shiftCheckpoint>): Checkpoint => ({ kind: "checkpoint", ...c });

test("sdlc-shift-q3: the proposal is appended as an sdlc-overview entry before the dialog; pew gets only {name, prompt, context}", async () => {
  const path = "/home/u/.pi/agent/pi-sdlc/launch/n/proposals/q3.md";
  const md = "# Shift proposal q3\n\nWhy: S3\n";
  const r = viewRig(FG, { [path]: md });
  const c = shiftCheckpoint("q3", 3, "s2", path, md);
  assert.deepEqual(await r.interpret(asEffect(c)), { ok: true, value: { approved: true, viewWarning: null } });
  assert.deepEqual(r.order, ["entry", "dialog"]);
  assert.deepEqual(r.entries, [{ type: OVERVIEW_ENTRY, data: { path, text: md } }]);
  assert.deepEqual(r.ctx.calls, [{ op: "checkpoint", input: { name: "sdlc-shift-q3", prompt: c.prompt, context: c.context } }]);
});

test("sdlc-adjust: the adjustment proposal takes the same path", async () => {
  const path = "/home/u/.pi/agent/pi-sdlc/launch/n/proposals/adjust.md";
  const md = "# Adjustment proposal\n";
  const r = viewRig(FG, { [path]: md });
  const c = adjustCheckpoint(2, path, md);
  assert.deepEqual(await r.interpret(asEffect(c)), { ok: true, value: { approved: true, viewWarning: null } });
  assert.deepEqual(r.order, ["entry", "dialog"]);
  assert.deepEqual(r.entries, [{ type: "sdlc-overview", data: { path, text: md } }]);
  assert.deepEqual(r.ctx.calls, [{ op: "checkpoint", input: { name: "sdlc-adjust", prompt: c.prompt, context: c.context } }]);
});

test("a proposal's display is skipped, the dialog still runs, for a background or detached run", async () => {
  const path = "/l/n/proposals/q1.md";
  for (const delivery of [{ mode: "background", state: "attached" }, { mode: "foreground", state: "detached" }, null]) {
    const r = viewRig(delivery, { [path]: "# q1\n" });
    assert.deepEqual(await r.interpret(asEffect(shiftCheckpoint("q1", 2, "s1", path, "# q1\n"))), { ok: true, value: { approved: true, viewWarning: null } });
    assert.deepEqual(r.order, ["dialog"]);
    assert.deepEqual(r.entries, []);
  }
});

test("an unreadable proposal file is a viewWarning; the dialog still runs and no entry is appended", async () => {
  const path = "/l/n/proposals/q4.md";
  const r = viewRig(FG, {});
  assert.deepEqual(await r.interpret(asEffect(shiftCheckpoint("q4", 2, "s1", path, "# q4\n"))), {
    ok: true,
    value: { approved: true, viewWarning: `overview: ENOENT: ${path}` },
  });
  assert.deepEqual(r.order, ["dialog"]);
  assert.deepEqual(r.entries, []);
});

test("a No on sdlc-shift-q3 is approved: false, after the display", async () => {
  const path = "/l/n/proposals/q3.md";
  const r = viewRig(FG, { [path]: "# q3\n" }, false);
  assert.deepEqual(await r.interpret(asEffect(shiftCheckpoint("q3", 3, "s2", path, "# q3\n"))), { ok: true, value: { approved: false, viewWarning: null } });
  assert.deepEqual(r.order, ["entry", "dialog"]);
});

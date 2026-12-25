// The overview display (M2.2a, U15 candidate (a), docs/runtime-facts.md "Overview display"): `showOverview(path)`
// appends one `sdlc-overview` entry iff the run is foreground and attached; the renderer is
// Box ⊃ Text(name) + Markdown(text) + Markdown(summary) + Text(pointer): the footer (slice footer-render) comes from
// `overviewFooter(text, path)`, so a text taller than the terminal still shows what is being decided above the select.
// Fake pi and fake pi-tui constructors only; the fixtures are `proposalMarkdown` and `adjustProposal`, so a renamed
// heading in proposal.ts breaks a test instead of silently dropping a piece.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeOverviewRenderer, makeShowOverview, OVERVIEW_ENTRY } from "../src/adapter/overview-view.ts";
import { appendOverviewSections, overviewSections } from "../src/core/brief.ts";
import { overviewFooter } from "../src/core/overview-footer.ts";
import { adjustProposal, proposalMarkdown } from "../src/core/proposal.ts";
import type { AdjustItem, ProposalInput } from "../src/core/proposal.ts";
import type { Question, Ruling, Slice } from "../src/core/types.ts";
import { defaultConfig } from "./support/config-fixture.ts";
import { designOf } from "./support/sim.ts";

const TEXT = "# Overview\n\nline with \"quotes\"\n";
const FOREGROUND = { mode: "foreground", state: "attached" };

function setup(over: { delivery?: unknown; read?: (p: string) => Promise<string>; append?: (t: string, d: unknown) => void } = {}) {
  const entries: { type: string; data: unknown }[] = [];
  const show = makeShowOverview({
    pi: { appendEntry: over.append ?? ((type, data) => void entries.push({ type, data })) },
    readText: over.read ?? (async () => TEXT),
    delivery: async () => (over.delivery === undefined ? FOREGROUND : over.delivery) as never,
  });
  return { entries, show };
}

test("the entry type is sdlc-overview", () => assert.equal(OVERVIEW_ENTRY, "sdlc-overview"));

test("a foreground attached run appends {path, text}", async () => {
  const { entries, show } = setup();
  await show("/launch/n/overview.md");
  assert.deepEqual(entries, [{ type: "sdlc-overview", data: { path: "/launch/n/overview.md", text: TEXT } }]);
});

test("any other delivery skips silently, without reading", async () => {
  for (const delivery of [
    { mode: "background", state: "attached" },
    { mode: "foreground", state: "detached" },
    null,
    {},
  ]) {
    let reads = 0;
    const { entries, show } = setup({ delivery, read: async () => (reads++, TEXT) });
    await show("/x/overview.md");
    assert.deepEqual(entries, []);
    assert.equal(reads, 0);
  }
});

test("an unreadable file throws and appends nothing", async () => {
  const { entries, show } = setup({ read: async () => { throw new Error("ENOENT: /x/overview.md"); } });
  await assert.rejects(show("/x/overview.md"), /ENOENT/);
  assert.deepEqual(entries, []);
});

test("a failing appendEntry throws", async () => {
  const { show } = setup({ append: () => { throw new Error("ui gone"); } });
  await assert.rejects(show("/x/overview.md"), /ui gone/);
});

test("a failing delivery probe throws", async () => {
  const show = makeShowOverview({
    pi: { appendEntry: () => undefined },
    readText: async () => TEXT,
    delivery: async () => { throw new Error("store unreadable"); },
  });
  await assert.rejects(show("/x/overview.md"), /store unreadable/);
});

test("the renderer builds Box ⊃ Text(title) + Markdown(text) + Markdown(summary) + Text(pointer)", () => {
  const mk = (cls: string) =>
    class {
      cls = cls;
      args: unknown[];
      children: unknown[] = [];
      constructor(...args: unknown[]) {
        this.args = args;
      }
      addChild(c: unknown) {
        this.children.push(c);
      }
    };
  const mdTheme = { md: true };
  const render = makeOverviewRenderer({
    Box: mk("Box") as never,
    Text: mk("Text") as never,
    Markdown: mk("Markdown") as never,
    getMarkdownTheme: () => mdTheme,
  });
  const box = render({ data: { path: "/a/overview.md", text: TEXT } }, { expanded: false }, { bg: (_k: string, s: string) => s }) as unknown as {
    cls: string;
    children: { cls: string; args: unknown[] }[];
  };
  assert.equal(box.cls, "Box");
  assert.deepEqual(box.children.map((c) => c.cls), ["Text", "Markdown", "Markdown", "Text"]);
  assert.equal(box.children[0].args[0], "overview.md"); // the title is the file's name (spec §8), not the path
  assert.deepEqual(box.children[1].args, [TEXT, 0, 0, mdTheme]);
  const f = overviewFooter(TEXT, "/a/overview.md");
  assert.deepEqual(box.children[2].args, [f.summary, 0, 0, mdTheme]);
  assert.deepEqual(box.children[3].args, [f.pointer, 0, 0]);
});

test("the renderer's Box is padded (1, 1) and its background asks the theme for customMessageBg", () => {
  class Rec {
    args: unknown[];
    constructor(...args: unknown[]) {
      this.args = args;
    }
    addChild() {}
  }
  const asked: string[] = [];
  const render = makeOverviewRenderer({ Box: Rec as never, Text: Rec as never, Markdown: Rec as never, getMarkdownTheme: () => ({}) });
  const box = render({ data: { path: "/p", text: "t" } }, { expanded: true }, { bg: (k: string, s: string) => (asked.push(k), `<${s}>`) }) as unknown as Rec;
  assert.equal(box.args[0], 1);
  assert.equal(box.args[1], 1);
  assert.equal((box.args[2] as (s: string) => string)("x"), "<x>");
  assert.deepEqual(asked, ["customMessageBg"]);
});

test("the renderer without a theme background builds a Box without one", () => {
  class Rec {
    args: unknown[];
    constructor(...args: unknown[]) {
      this.args = args;
    }
    addChild() {}
  }
  const render = makeOverviewRenderer({ Box: Rec as never, Text: Rec as never, Markdown: Rec as never, getMarkdownTheme: () => ({}) });
  const box = render({}, { expanded: false }, {}) as unknown as Rec;
  assert.equal(box.args[2], undefined);
});

test("the title is the file's name for an overview, a proposal and an adjustment, whatever the directory", () => {
  const titles: unknown[] = [];
  class Box {
    n = 0;
    addChild(c: unknown) {
      if (this.n === 0 && c instanceof Text) titles.push(c.args[0]); // the title is the first child; the footer's pointer Text comes later
      this.n++;
    }
  }
  class Text {
    args: unknown[];
    constructor(...args: unknown[]) {
      this.args = args;
    }
  }
  class Md {}
  const render = makeOverviewRenderer({ Box: Box as never, Text: Text as never, Markdown: Md as never, getMarkdownTheme: () => ({}) });
  for (const path of ["/l/n/overview.md", "/l/n/proposals/q3.md", "/l/n/proposals/adjust.md", "q12.md"]) {
    render({ data: { path, text: "t" } }, { expanded: false }, {});
  }
  render({}, { expanded: false }, {});
  assert.deepEqual(titles, ["overview.md", "q3.md", "adjust.md", "q12.md", ""]);
});

// --- the footer (slice footer-render): the fixtures and the fake pi-tui the footer tests share ---

const slice: Slice = { id: "s1", goal: "Parse the flag", files: ["src/a.ts"], tests: ["test/a.test.ts"], check: "npm test", estImplLines: 40, covers: ["R1"] };
const question = (over: Partial<Question> = {}): Question => ({
  id: "w1", blocking: true, kind: "gap", question: "Which unit?", evidence: "docs say ms", proposedDefault: "seconds", ...over,
});
const ruling = (over: Partial<Ruling> = {}): Ruling => ({
  id: "q3", shiftTier: 3,
  flags: { changesAcceptance: true, contradictsOverview: false, raisesRisk: false, changesDesign: false, needsScope: false },
  addPaths: [], baseline: "ms", decision: "seconds", answer: "use seconds", assessment: "[verified: code] fine", escalate: false,
  escalateReason: "", reversibility: "moderate", impactedIds: ["R1", "R2"], options: [], wouldChange: "a new overview", ...over,
});
const input = (over: Partial<ProposalInput> = {}): ProposalInput => ({
  run: "ctx-flag", slice, attempt: 2, turn: "green", qid: "q3", question: question(), ruling: ruling(), shift: 3, tier: "standard",
  cfg: defaultConfig(), ...over,
});
const item = (n: number, over: Partial<AdjustItem> = {}): AdjustItem => ({
  qid: `q${n}`, question: question({ question: `Question ${n}?` }), ruling: ruling({ id: `q${n}` }), shift: 3, route: "owner",
  disposition: "backlog", why: `because ${n}`, slice, ...over,
});

interface Rec {
  cls: string;
  args: unknown[];
  children: { cls: string; args: unknown[] }[];
}

/** The fake pi-tui the footer tests share: each child records its class and constructor args. */
function tuiRec() {
  const mk = (cls: string) =>
    class {
      cls = cls;
      args: unknown[];
      children: Rec["children"] = [];
      constructor(...args: unknown[]) {
        this.args = args;
      }
      addChild(c: Rec["children"][number]) {
        this.children.push(c);
      }
    };
  const mdTheme = { md: true };
  return {
    mdTheme,
    render: makeOverviewRenderer({
      Box: mk("Box") as never,
      Text: mk("Text") as never,
      Markdown: mk("Markdown") as never,
      getMarkdownTheme: () => mdTheme,
    }) as (entry: unknown, options: { expanded: boolean }, theme: unknown) => Rec,
  };
}

test("AC-1: the footer children are overviewFooter's summary and pointer under the full text, at a q<n>.md path", () => {
  const T = proposalMarkdown(input({ qid: "q3", question: question({ question: "Which unit?" }), ruling: ruling({ baseline: "b", decision: "d" }) }));
  const { render, mdTheme } = tuiRec();
  const box = render({ data: { path: "/a/proposals/q3.md", text: T } }, { expanded: false }, {});
  const f = overviewFooter(T, "/a/proposals/q3.md");
  assert.notEqual(f.summary, "", "the fixture proposal has a summary");
  assert.equal(f.pointer, "Full text: /a/proposals/q3.md");
  assert.deepEqual(box.children.map((c) => c.cls), ["Text", "Markdown", "Markdown", "Text"]);
  assert.deepEqual(box.children[0].args, ["q3.md", 0, 0]);
  assert.deepEqual(box.children[1].args, [T, 0, 0, mdTheme]);
  assert.deepEqual(box.children[2].args, [f.summary, 0, 0, mdTheme]);
  assert.deepEqual(box.children[3].args, [f.pointer, 0, 0]);
});

test("the brief and the core's sections of an overview.md are two Markdown components: what a brief leaves open cannot reach the sections", () => {
  const { render, mdTheme } = tuiRec();
  const design = designOf("low");
  const T = appendOverviewSections("# T\n\n<details>\n\n[a", design);
  const box = render({ data: { path: "/a/overview.md", text: T } }, { expanded: false }, {});
  assert.deepEqual(box.children.map((c) => c.cls), ["Text", "Markdown", "Markdown", "Markdown", "Text"]);
  assert.deepEqual(box.children[1].args, ["# T\n\n<details>\n\n[a\n\n", 0, 0, mdTheme]);
  assert.deepEqual(box.children[2].args, [`${overviewSections(design)}\n`, 0, 0, mdTheme]);
  assert.deepEqual(box.children[3].args, [overviewFooter(T, "/a/overview.md").summary, 0, 0, mdTheme]);
  // any other file is one text, whatever it holds
  const other = render({ data: { path: "/a/proposals/q3.md", text: T } }, { expanded: false }, {});
  assert.equal(other.children[1].args[0], T);
});

test("AC-3: a non-string path gives exactly Text(\"\") + Markdown(\"\"); an empty summary or pointer drops its child", () => {
  const { render, mdTheme } = tuiRec();
  // no data at all: no path (not a string) and no text
  const bare = render({}, { expanded: false }, {});
  assert.deepEqual(bare.children.map((c) => c.cls), ["Text", "Markdown"]);
  assert.deepEqual(bare.children[0].args, ["", 0, 0]);
  assert.deepEqual(bare.children[1].args, ["", 0, 0, mdTheme]);
  // a string path, a text with no non-blank line: summary is "", so its Markdown child is left out
  const blank = render({ data: { path: "/a/overview.md", text: "\n \n" } }, { expanded: false }, {});
  assert.deepEqual(blank.children.map((c) => c.cls), ["Text", "Markdown", "Text"]);
  assert.equal(blank.children[2].args[0], "Full text: /a/overview.md");
  // a string but empty path: pointer is "", so its Text child is left out
  const noPath = render({ data: { path: "", text: "# O" } }, { expanded: false }, {});
  const f = overviewFooter("# O", "");
  assert.equal(f.pointer, "");
  assert.notEqual(f.summary, "");
  assert.deepEqual(noPath.children.map((c) => c.cls), ["Text", "Markdown", "Markdown"]);
  assert.deepEqual(noPath.children[2].args, [f.summary, 0, 0, mdTheme]);
});

test("NEG-1: the renderer does not read options.expanded", () => {
  const { render } = tuiRec();
  const snap = (expanded: boolean) =>
    JSON.stringify(render({ data: { path: "/a/proposals/q3.md", text: TEXT } }, { expanded }, {}).children.map((c) => [c.cls, c.args]));
  assert.equal(snap(true), snap(false));
});

test("NEG-2: the body is not cut: the second child is the whole stored text", () => {
  const T = `${Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n")}\n`;
  const { render } = tuiRec();
  const box = render({ data: { path: "/a/overview.md", text: T } }, { expanded: false }, {});
  assert.deepEqual(box.children.map((c) => c.cls), ["Text", "Markdown", "Markdown", "Text"]);
  assert.equal(box.children[1].args[0], T, "the Markdown child holds the whole stored text, uncut");
  const f = overviewFooter(T, "/a/overview.md");
  assert.ok(f.summary.split("\n").length <= 26, "the footer stays short while the body stays whole");
});

test("NEG-3: no I/O: an entry persisted before the footer renders with one, from its data alone", () => {
  const T = adjustProposal({
    run: "r", items: [item(1)], adjustment: { goal: "Close the gap", rationale: "two items belong together", ids: ["q4"] },
    cfg: defaultConfig(), unassessed: ["q9"],
  });
  const { render, mdTheme } = tuiRec();
  // a path that names no file anywhere: the footer can only come from entry.data.text and entry.data.path
  const box = render({ data: { path: "/no/such/dir/adjust.md", text: T } }, { expanded: false }, {});
  const f = overviewFooter(T, "/no/such/dir/adjust.md");
  assert.deepEqual(box.children.map((c) => c.cls), ["Text", "Markdown", "Markdown", "Text"]);
  assert.equal(box.children[3].args[0], f.pointer);
  assert.equal(box.children[3].args[0], "Full text: /no/such/dir/adjust.md");
  assert.deepEqual(box.children[2].args, [f.summary, 0, 0, mdTheme]);
});

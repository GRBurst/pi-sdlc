// The overview display (M2.2a, U15 candidate (a), docs/runtime-facts.md "Overview display"): `showOverview(path)`
// appends one `sdlc-overview` entry iff the run is foreground and attached; the renderer is Box ⊃ Text + Markdown.
// Fake pi and fake pi-tui constructors only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeOverviewRenderer, makeShowOverview, OVERVIEW_ENTRY } from "../src/adapter/overview-view.ts";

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

test("the renderer builds Box ⊃ Text(title) + Markdown(text, 0, 0, theme)", () => {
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
  assert.deepEqual(box.children.map((c) => c.cls), ["Text", "Markdown"]);
  assert.equal(box.children[0].args[0], "overview.md"); // the title is the file's name (spec §8), not the path
  assert.deepEqual(box.children[1].args, [TEXT, 0, 0, mdTheme]);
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
    addChild(c: unknown) {
      if (c instanceof Text) titles.push(c.args[0]);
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

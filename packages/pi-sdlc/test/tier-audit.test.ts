// The tier record and the audit over it (F4): what a run writes to `tier.json`, what the reader
// accepts, and when the question rate is worth a notice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseTierRecord, tierAudit, tierRecord } from "../src/core/tier-audit.ts";
import { decideTier } from "../src/core/tier-question.ts";
import { RISK_SIGNAL_KINDS, TIERS } from "../src/core/types.ts";
import type { Level, RiskSignalKind, Tier, TierQuestion, TierRecord, TierScore } from "../src/core/types.ts";

const LEVELS = Object.fromEntries(RISK_SIGNAL_KINDS.map((k) => [k, k === "high_fan_in" ? 2 : 0])) as Record<RiskSignalKind, Level>;
const BLIND: RiskSignalKind[] = [
  "public_or_wire_contract", "auth_security_trust", "schema_serialization_migration", "concurrency_unsafe_ffi", "destructive_irreversible",
];
const MARKER = "MARKER-src/secret.ts";

const score = (over: Partial<TierScore> = {}): TierScore => ({
  levels: { ...LEVELS },
  witnesses: [{ kind: "high_fan_in", level: 2, path: MARKER, rule: "command", detail: MARKER }],
  score: 4,
  vetoes: [],
  tier: "standard",
  undecided: null,
  unmeasured: [...BLIND],
  ...over,
});

const lowered: TierQuestion = { recommended: "standard", previous: "critical", direction: "lower", approved: true };

const recorded = (over: Partial<Parameters<typeof tierRecord>[0]> = {}): TierRecord =>
  tierRecord({ previous: "critical", floor: undefined, designTier: "critical", tier: "standard", score: score(), question: lowered, ...over });

// --- AC-1: the document ---

test("AC-1: an answered question is recorded with exactly the document's keys", () => {
  assert.deepEqual(recorded(), {
    version: 1,
    tier: "standard",
    design: "critical",
    floor: null,
    score: { tier: "standard", points: 4, undecided: false, levels: LEVELS, unmeasured: BLIND },
    askable: true,
    question: lowered,
  });
});

test("AC-1: a kept tier has question null, and the owner's floor", () => {
  const r = recorded({ previous: "standard", tier: "standard", designTier: "standard", floor: "low", question: null });
  assert.deepEqual([r.floor, r.question], ["low", null]);
  assert.deepEqual(Object.keys(r).sort(), ["askable", "design", "floor", "question", "score", "tier", "version"]);
});

test("AC-1: no path and no free text: a witness's and the undecided reason's marker is not in the record", () => {
  const text = JSON.stringify(recorded({ score: score({ undecided: `git grep ${MARKER} exited 2`, tier: "critical" }) }));
  assert.ok(!text.includes("MARKER"), text);
  assert.equal(recorded({ score: score({ undecided: MARKER }) }).score.undecided, true);
});

test("AC-1: the record shares no object with the score or the question", () => {
  const s = score();
  const r = recorded({ score: s });
  assert.notEqual(r.score.levels, s.levels);
  assert.notEqual(r.score.unmeasured, s.unmeasured);
  assert.notEqual(r.question, lowered);
});

// --- AC-2: askable ---

test("AC-2: askable is false for a critical floor and after an approved C2, else whether some score could make decideTier ask", () => {
  const rank = (t: Tier): number => TIERS.indexOf(t);
  let asked = 0;
  let never = 0;
  for (const previous of TIERS) {
    for (const floor of [undefined, ...TIERS]) {
      for (const designTier of TIERS) {
        const effective = floor === undefined || rank(designTier) >= rank(floor) ? designTier : floor;
        const c2 = previous === "critical" && effective !== "critical";
        const expected = floor === "critical" || c2
          ? false
          : TIERS.some((scored) => decideTier({ previous, scored, floor, designTier }).kind === "ask");
        const got = recorded({ previous, floor, designTier, question: null }).askable;
        assert.equal(got, expected, `previous ${previous}, floor ${floor}, design ${designTier}`);
        if (got) asked++;
        else never++;
      }
    }
  }
  assert.ok(asked > 0 && never > 0, "both answers occur");
});

// --- AC-10: the parser ---

const RECORDS: [string, TierRecord][] = [
  ["answered", recorded()],
  ["rejected", recorded({ question: { ...lowered, approved: false }, tier: "critical" })],
  ["kept with a floor", recorded({ previous: "standard", tier: "standard", designTier: "low", floor: "standard", question: null, score: score({ unmeasured: [] }) })],
  ["the tree not read", recorded({ score: score({ unmeasured: null, undecided: "x" }) })],
  ["undecided, raised", recorded({ previous: "low", tier: "critical", designTier: "low", score: score({ tier: "critical", undecided: "x" }), question: { recommended: "critical", previous: "low", direction: "raise", approved: true } })],
];

test("AC-10: parseTierRecord reads back what tierRecord writes", () => {
  for (const [name, record] of RECORDS) {
    assert.deepEqual(parseTierRecord(JSON.stringify(record, null, 2)), record, name);
  }
});

type Json = Record<string, unknown>;
/** The answered record with `edit` applied to a fresh copy. */
const edited = (edit: (r: Json & { score: Json & { levels: Json; unmeasured: unknown[] }; question: Json }) => void): string => {
  const copy = JSON.parse(JSON.stringify(recorded()));
  edit(copy);
  return JSON.stringify(copy);
};

test("AC-10: every missing key, at every depth, is not a record", () => {
  const r = JSON.parse(JSON.stringify(recorded()));
  const paths = [
    ...Object.keys(r).map((k) => [k]),
    ...Object.keys(r.score).map((k) => ["score", k]),
    ...Object.keys(r.score.levels).map((k) => ["score", "levels", k]),
    ...Object.keys(r.question).map((k) => ["question", k]),
  ];
  for (const path of paths) {
    const text = edited((copy) => {
      const at = path.slice(0, -1).reduce<Json>((o, k) => o[k] as Json, copy);
      delete at[path.at(-1) as string];
    });
    assert.equal(parseTierRecord(text), null, path.join("."));
  }
});

test("AC-10: an unknown key at any depth, another version or a value outside its enum is not a record", () => {
  const bad: [string, string][] = [
    ["extra key", edited((r) => void (r.note = "x"))],
    ["extra score key", edited((r) => void (r.score.note = "x"))],
    ["extra level", edited((r) => void (r.score.levels.other = 0))],
    ["extra question key", edited((r) => void (r.question.note = "x"))],
    ["version 2", edited((r) => void (r.version = 2))],
    ["version as text", edited((r) => void (r.version = "1"))],
    ["tier", edited((r) => void (r.tier = "medium"))],
    ["design", edited((r) => void (r.design = null))],
    ["floor", edited((r) => void (r.floor = "none"))],
    ["score tier", edited((r) => void (r.score.tier = 1))],
    ["points as text", edited((r) => void (r.score.points = "4"))],
    ["negative points", edited((r) => void (r.score.points = -1))],
    ["fractional points", edited((r) => void (r.score.points = 1.5))],
    ["undecided as text", edited((r) => void (r.score.undecided = "x"))],
    ["level 3", edited((r) => void (r.score.levels.high_fan_in = 3))],
    ["unknown kind", edited((r) => void (r.score.unmeasured = ["speed"]))],
    ["unmeasured no list", edited((r) => void (r.score.unmeasured = {} as unknown[]))],
    ["askable as number", edited((r) => void (r.askable = 1))],
    ["recommended", edited((r) => void (r.question.recommended = "x"))],
    ["previous", edited((r) => void (r.question.previous = "x"))],
    ["direction", edited((r) => void (r.question.direction = "sideways"))],
    ["approved", edited((r) => void (r.question.approved = "yes"))],
    ["question as text", edited((r) => void (r.question = "asked" as unknown as Json))],
    ["score null", edited((r) => void (r.score = null as never))],
    ["no JSON", "{"],
    ["empty", ""],
    ["an array", "[]"],
    ["null", "null"],
  ];
  for (const [name, text] of bad) assert.equal(parseTierRecord(text), null, name);
});

// --- AC-11: the audit ---

const askedRecord = (approved = true, unmeasured: RiskSignalKind[] = []): TierRecord =>
  recorded({ question: { ...lowered, approved }, score: score({ unmeasured }) });
const quiet = (): TierRecord => recorded({ previous: "standard", designTier: "standard", question: null });
const unaskable = (): TierRecord => recorded({ floor: "critical", question: null });

/** `asked` asked runs among `n` askable ones, the asked first. */
const runs = (asked: number, n: number): TierRecord[] => [
  ...Array.from({ length: asked }, () => askedRecord()),
  ...Array.from({ length: n - asked }, quiet),
];

test("AC-11: no notice below ten askable runs, however many asked", () => {
  assert.equal(tierAudit([]), null);
  assert.equal(tierAudit(runs(9, 9)), null);
  assert.equal(tierAudit([...runs(9, 9), ...Array.from({ length: 30 }, unaskable)]), null);
});

test("AC-11: a notice only above 20 %", () => {
  assert.equal(tierAudit(runs(2, 10)), null);
  assert.equal(tierAudit(runs(4, 20)), null);
  assert.match(tierAudit(runs(3, 10)) ?? "", /^tier question: asked in 3 of the last 10 runs that could ask \(30 %, target at most 20 %\)\./);
  assert.match(tierAudit(runs(5, 20)) ?? "", /^tier question: asked in 5 of the last 20 runs that could ask \(25 %,/);
  assert.match(tierAudit(runs(3, 14)) ?? "", /asked in 3 of the last 14 runs that could ask \(21 %,/);
});

test("AC-11: only the newest 20 askable runs count, runs that could not ask are passed over", () => {
  const older = Array.from({ length: 20 }, () => askedRecord());
  assert.equal(tierAudit([...runs(4, 20), ...older]), null, "what is older than the 20 does not count");
  const mixed = runs(3, 10).flatMap((r) => [unaskable(), r, unaskable()]);
  assert.match(tierAudit(mixed) ?? "", /asked in 3 of the last 10 runs that could ask/);
});

test("F4b: a question after a tree that was not read says nothing about a manifest", () => {
  const records = [
    ...Array.from({ length: 3 }, () => recorded({ score: score({ unmeasured: null, undecided: "x" }) })),
    ...Array.from({ length: 7 }, quiet),
  ];
  assert.match(tierAudit(records) ?? "", /In 0 of the 3 the repository had neither a surfaces manifest nor a witness command\./);
});

test("AC-11: the notice names the kept old tiers and the questions of partly blind rules, and nothing else", () => {
  const records = [
    askedRecord(false, BLIND), askedRecord(false, BLIND), askedRecord(false), askedRecord(true),
    ...Array.from({ length: 8 }, quiet),
  ];
  assert.equal(
    tierAudit(records),
    "tier question: asked in 4 of the last 12 runs that could ask (33 %, target at most 20 %). " +
      "You kept the old tier in 3 of the 4. In 2 of the 4 the repository had neither a surfaces manifest nor a witness command. See README, \"Tier audit\".",
  );
});

// --- AC-14: the README's example (the package's own nix build has no README: skipped there) ---

const README = join(import.meta.dirname, "..", "..", "..", "README.md");

test("AC-14: the record the README shows is one the parser accepts, and its notice is the audit's text", { skip: existsSync(README) ? false : "no README beside the package" }, () => {
  const section = readFileSync(README, "utf8").split("\n## Tier audit\n")[1]?.split("\n## ")[0] ?? "";
  const shown = /```json\n([\s\S]*?)```/.exec(section)?.[1] ?? "";
  assert.ok(parseTierRecord(shown) !== null, "the README's tier.json");
  const records = [
    askedRecord(false, BLIND), askedRecord(false, BLIND), askedRecord(false), askedRecord(true),
    ...Array.from({ length: 8 }, quiet),
  ];
  const quoted = section.split("\n").filter((l) => l.startsWith("> ")).map((l) => l.slice(2)).join(" ");
  assert.equal(quoted, tierAudit(records));
});

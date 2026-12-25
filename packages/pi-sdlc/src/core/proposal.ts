// The owner channel of the guardian (spec §5.6 Owner channel, §8; plan M6.15). Pure: the proposal files
// `proposals/q<n>.md` and `proposals/adjust.md` as text, and the checkpoints that ask the owner about them. The owner reads
// the text in pi's Markdown view (marked, GFM) and approves on it, so model-written text must not render as markup:
//  - multi-line text is a fenced code block (a backtick fence one longer than the longest backtick run in it, at least
//    three, no info string): inside it no inline markup, heading, list, table, link, image or HTML renders, and it cannot be closed early;
//  - one-line text has a backslash before each character that could begin or end markup, and before no other (`inline`: links, images,
//    HTML, entities, math, emphasis, bare-URL autolinks, heading/list/quote/table starts cannot form), and is a list item when it starts
//    with a bracket (`block`);
//  - identifiers and paths are code spans; the owner's view of control, bidi and line-end characters is `oneLine`'s.
// Leading and trailing blank lines of model text are dropped. Not guaranteed: how a viewer other than pi's and GitHub's parser renders the
// file (checks/inline-render); GitHub links a bare mail address, to itself, whatever is escaped.
import type { SdlcConfig } from "./config.ts";
import { cappedContext, C1_PROMPT_MAX } from "./brief.ts";
import type { C1Checkpoint } from "./brief.ts";
import { withinFileBound } from "./guardian.ts";
import type { Route } from "./guardian.ts";
import { fenceLines, firstLine, inline, oneLine, span, textLines, utf8Bytes } from "./text.ts";
import { tierRank } from "./types.ts";
import type { Adjustment, DispositionKind, LedgerSource, Question, Ruling, ShiftTier, Slice, Tier } from "./types.ts";

/** H3: a ruling whose paths do not fit the file bound says so in its proposal. */
export const MAX_FILES_LINE = "The slice cannot grow past slices.maxFiles: Yes continues without these paths.";
/** The text for an escalation that came without a reason. */
export const NO_REASON = "(no reason given)";
const EMPTY = "(empty)";
const UNTITLED = "(untitled)";

const YES_NO = "Yes = the run continues with this decision; No = the run stops (human_stop), accepted slices stay on the partial branch.";
const YES_NO_ADJUST = "Yes = the run continues with these dispositions; No = the run stops (human_stop), accepted slices stay on the partial branch.";


/** Model text as a block: one line escaped, several lines a fenced code block. One line that starts with `[` or `\[` is a list item: at the
 * start of a paragraph pi reads `\[` as math whatever is escaped, and `[` as a definition when a later line, of any section, has `]:`; what an
 * item holds ends with it. `prefix` indents it under a list item. */
const block = (s: string, prefix = ""): string[] => {
  const l = textLines(s);
  if (l.length === 0) return [`${prefix}${EMPTY}`];
  if (l.length > 1) return fenceLines(l, prefix);
  return [`${prefix}${/^\\?\[/.test(l[0]) ? "- " : ""}${inline(l[0])}`];
};
const section = (title: string, body: readonly string[]): string[] => [`## ${title}`, "", ...body, ""];
const none = (lines: readonly string[]): string[] => (lines.length === 0 ? ["none"] : [...lines]);
const finish = (lines: readonly string[]): string => `${lines.join("\n").replace(/\n+$/, "")}\n`;

const escalation = (r: Pick<Ruling, "escalateReason">): string => `Escalated by the guardian: ${oneLine(r.escalateReason) === "" ? NO_REASON : inline(r.escalateReason)}`;

function addedPaths(r: Pick<Ruling, "addPaths">, exceeds: boolean, label: boolean): string[] {
  if (r.addPaths.length === 0) return [];
  return [...(label ? ["Added paths:", ""] : []), ...r.addPaths.map((p) => `- ${p.role} ${span(p.path)}`), ...(exceeds ? ["", MAX_FILES_LINE] : [])];
}

export interface ProposalInput {
  run: string;
  slice: Pick<Slice, "id" | "goal" | "files" | "mechanical">;
  attempt: number;
  turn: LedgerSource["turn"];
  qid: string;
  question: Question;
  ruling: Ruling;
  shift: ShiftTier; // the effective tier
  tier: Tier; // the run's effective tier
  cfg: SdlcConfig;
}

/** Why the owner, not the guardian, decides (§5.6 route): the tier rule, then the escalation. */
function why(i: Pick<ProposalInput, "shift" | "tier" | "ruling" | "cfg">): string[] {
  const { humanAt } = i.cfg.workflows.hybrid.guardian;
  const at = i.shift === 2 ? humanAt.shift2 : humanAt.shift1;
  const rule = i.shift === 3 ? `S3: the owner always decides a shift of tier 3.`
    : at !== "never" && tierRank(i.tier) >= tierRank(at) ? `S${i.shift}: \`humanAt.shift${i.shift}\` is \`${at}\` and the run's tier is \`${i.tier}\`.`
    : `S${i.shift}: no tier rule asks the owner.`;
  return i.ruling.escalate ? [rule, escalation(i.ruling)] : [rule];
}

/** `proposals/q<n>.md` (§5.6 Owner channel). */
export function proposalMarkdown(i: ProposalInput): string {
  const { question: q, ruling: r } = i;
  const exceeds = r.addPaths.length > 0 && !withinFileBound(r.addPaths, i.slice, i.cfg);
  const paths = addedPaths(r, exceeds, false);
  return finish([
    `# Shift proposal ${i.qid}: ${inline(firstLine(q.question))}`, "",
    ...section("Context", [
      `- Run: ${span(i.run)}`, `- Slice: ${span(i.slice.id)}: ${inline(i.slice.goal)}`, `- Attempt: ${i.attempt}, turn: ${i.turn ?? "-"}`,
    ]),
    ...section("Why the owner is asked", why(i)),
    ...section("Question", [
      ...block(q.question), "",
      ...(oneLine(q.evidence) === "" ? ["Evidence: none"] : ["Evidence:", "", ...block(q.evidence)]), "",
      "The worker's default:", "", ...block(q.proposedDefault),
    ]),
    ...section("Baseline → decision", [`${span(r.baseline)} → ${span(r.decision)}`]),
    ...section("Answer", block(r.answer)),
    ...(paths.length > 0 ? section("Added paths", paths) : []),
    ...section("Assessment", block(r.assessment)),
    ...section("Reversibility", [r.reversibility]),
    ...section("Impacted requirements", none(r.impactedIds.map((id) => `- ${span(id)}`))),
    ...(r.options.length > 0
      ? section("Options", r.options.flatMap((o, k) => [`${k + 1}. **${oneLine(o.title) === "" ? inline(UNTITLED) : inline(o.title)}**`, ...block(o.consequence, "   ")]))
      : []),
    ...section("What would change the decision", oneLine(r.wouldChange) === "" ? ["none"] : block(r.wouldChange)),
    ...section("Decision", [YES_NO]),
  ]);
}

/** One queued question with its ruling, its route and the queue consult's disposition. `slice` is the slice it was asked in: its `addPaths` are checked against the file bound (H3). */
export interface AdjustItem {
  qid: string;
  question: Question;
  ruling: Ruling;
  shift: ShiftTier;
  route: Route;
  disposition: DispositionKind;
  why: string;
  slice: Pick<Slice, "files" | "mechanical">;
}

function itemLines(it: AdjustItem, cfg: SdlcConfig): string[] {
  const exceeds = it.ruling.addPaths.length > 0 && !withinFileBound(it.ruling.addPaths, it.slice, cfg);
  const paths = addedPaths(it.ruling, exceeds, true);
  return [
    `### ${it.qid}: ${inline(firstLine(it.question.question))}`, "",
    `- S${it.shift}, route ${it.route}, disposition ${span(it.disposition)}`, `- Why: ${inline(it.why)}`,
    ...(it.ruling.escalate ? [`- ${escalation(it.ruling)}`] : []), "",
    ...block(it.ruling.answer), "",
    ...(paths.length > 0 ? [...paths, ""] : []),
  ];
}

/** `proposals/adjust.md` (§5.6 Queue resolution (3)): the adjustment, the owner-routed items first, then the others; each group in ledger
 * order. `unassessed`: the ids a batch of the queue consult left without a ruling (it failed twice, §5.6 Guardian failure); one line names
 * them, so that the owner's Yes or No is not given on the rulings alone. */
export function adjustProposal(i: { run: string; items: readonly AdjustItem[]; adjustment: Adjustment | null; cfg: SdlcConfig; unassessed?: readonly string[] }): string {
  const owner = i.items.filter((it) => it.route === "owner");
  const rest = i.items.filter((it) => it.route !== "owner");
  const a = i.adjustment;
  return finish([
    "# Adjustment proposal", "", `- Run: ${span(i.run)}`, "",
    ...((i.unassessed ?? []).length > 0 ? [`Not assessed (the guardian failed): ${(i.unassessed ?? []).map(span).join(", ")}`, ""] : []),
    ...section("Adjustment", a === null ? ["none"] : [
      `- Goal: ${inline(a.goal)}`, `- Rationale: ${inline(a.rationale)}`, `- Items: ${a.ids.map(span).join(", ")}`,
    ]),
    ...(owner.length > 0 ? ["## Owner-routed items", "", ...owner.flatMap((it) => itemLines(it, i.cfg))] : []),
    ...(rest.length > 0 ? ["## Other items", "", ...rest.flatMap((it) => itemLines(it, i.cfg))] : []),
    ...section("Decision", [YES_NO_ADJUST]),
  ]);
}

/** The checkpoint of a proposal: prompt ≤ C1's 1 KiB (the path is never cut: a RangeError when it leaves no room), context the
 * proposal's lines capped as C1's with a closing line naming the file. */
function checkpoint(name: string, prompt: string, path: string, markdown: string): C1Checkpoint {
  if (utf8Bytes(prompt) > C1_PROMPT_MAX) {
    throw new RangeError(`${name}: the proposal path (${utf8Bytes(path)} bytes) leaves no room in the ${C1_PROMPT_MAX}-byte prompt`);
  }
  const file = path.slice(path.lastIndexOf("/") + 1);
  return { name, prompt, context: cappedContext(markdown.replace(/\n$/, ""), `… (truncated, see ${file})`), view: path };
}

/** `sdlc-shift-q<n>` (§5.6): the owner's yes/no on one shift proposal. */
export function shiftCheckpoint(qid: string, shift: ShiftTier, sliceId: string, path: string, markdown: string): C1Checkpoint {
  return checkpoint(`sdlc-shift-${qid}`, `Approve shift proposal ${qid} (S${shift}, slice ${sliceId})? Proposal: ${path}`, path, markdown);
}

/** The checkpoint of an adjustment proposal (§5.6), named after its file: `sdlc-adjust`, the assess-only stage's
 * `sdlc-adjust-assess`. pew keeps an answer by the name, so a run's second question must not have the first one's. */
export const adjustName = (path: string): string => `sdlc-${path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, "")}`;

/** The owner's yes/no on the queue consult's proposal. */
export function adjustCheckpoint(ownerItems: number, path: string, markdown: string): C1Checkpoint {
  const n = `${ownerItems} owner-routed item${ownerItems === 1 ? "" : "s"}`;
  return checkpoint(adjustName(path), `Approve adjustment proposal (${n})? Proposal: ${path}`, path, markdown);
}

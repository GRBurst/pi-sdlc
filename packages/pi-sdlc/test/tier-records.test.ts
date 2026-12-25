// The tier records on the real file system (F4 AC-12): `<agentDir>/pi-sdlc/launch/<nonce>/tier.json`, newest first,
// whatever else lies in the launch directories.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUDIT_WAIT_MS, readTierNotice, readTierRecords } from "../src/adapter/tier-records.ts";
import { AUDIT_WINDOW, tierAudit, tierRecord } from "../src/core/tier-audit.ts";
import { RISK_SIGNAL_KINDS } from "../src/core/types.ts";
import type { Level, RiskSignalKind, TierRecord } from "../src/core/types.ts";
import { hasMkfifo, mkfifo } from "./support/fifo.ts";

const LEVELS = Object.fromEntries(RISK_SIGNAL_KINDS.map((k) => [k, 0])) as Record<RiskSignalKind, Level>;
/** A record told apart by its `points`. */
const record = (points: number, over: { asked?: boolean; askable?: boolean } = {}): TierRecord => ({
  ...tierRecord({
    previous: "critical", floor: over.askable === false ? "critical" : undefined, designTier: "critical", tier: "standard",
    score: { levels: LEVELS, witnesses: [], score: points, vetoes: [], tier: "standard", undecided: null, unmeasured: [] },
    question: over.asked === true ? { recommended: "standard", previous: "critical", direction: "lower", approved: false } : null,
  }),
});
const points = (records: readonly TierRecord[]): number[] => records.map((r) => r.score.points);

function scratch<T>(body: (agentDir: string, launch: string) => Promise<T>): Promise<T> {
  const agentDir = mkdtempSync(join(tmpdir(), "sdlc-tier-"));
  const launch = join(agentDir, "pi-sdlc", "launch");
  mkdirSync(launch, { recursive: true });
  return body(agentDir, launch).finally(() => rmSync(agentDir, { recursive: true, force: true }));
}

/** `<launch>/<name>/tier.json` with `text`, last written at `minute`. */
function put(launch: string, name: string, text: string, minute = 0): string {
  mkdirSync(join(launch, name), { recursive: true });
  const file = join(launch, name, "tier.json");
  writeFileSync(file, text);
  const at = new Date(Date.UTC(2026, 0, 1, 0, minute));
  utimesSync(file, at, at);
  return file;
}
const putRecord = (launch: string, name: string, r: TierRecord, minute: number): string => put(launch, name, JSON.stringify(r, null, 2), minute);

test("AC-12: newest first by the file's mtime, whatever the launch directories are called", () =>
  scratch(async (agentDir, launch) => {
    putRecord(launch, "b", record(2), 20);
    putRecord(launch, "a", record(1), 10);
    putRecord(launch, "c", record(3), 30);
    assert.deepEqual(points(await readTierRecords(agentDir)), [3, 2, 1]);
  }));

test("AC-12: a missing, symlinked, non-regular, oversized or malformed file is skipped, the rest is read", () =>
  scratch(async (agentDir, launch) => {
    putRecord(launch, "good", record(1), 1);
    mkdirSync(join(launch, "no-record"));
    writeFileSync(join(launch, "a-file-among-the-directories"), JSON.stringify(record(9)));
    const elsewhere = putRecord(join(agentDir, "elsewhere"), "x", record(2), 2);
    mkdirSync(join(launch, "linked-file"));
    symlinkSync(elsewhere, join(launch, "linked-file", "tier.json"));
    symlinkSync(join(agentDir, "elsewhere", "x"), join(launch, "linked-dir"));
    mkdirSync(join(launch, "a-directory", "tier.json"), { recursive: true });
    // valid JSON and a valid record, but over 16 KiB; and one of exactly 16 KiB is read
    const padded = (p: number, bytes: number): string => JSON.stringify(record(p)).padEnd(bytes, " ");
    put(launch, "too-big", padded(3, 16 * 1024 + 1), 3);
    put(launch, "at-the-cap", padded(4, 16 * 1024), 4);
    put(launch, "torn", JSON.stringify(record(5)).slice(0, 40), 5);
    put(launch, "foreign", JSON.stringify({ ...record(6), note: "x" }), 6);
    assert.deepEqual(points(await readTierRecords(agentDir)), [4, 1]);
  }));

test("AC-12: a FIFO in a record's place blocks nothing", { skip: !hasMkfifo, timeout: 10_000 }, () =>
  scratch(async (agentDir, launch) => {
    putRecord(launch, "good", record(1), 1);
    mkdirSync(join(launch, "pipe"));
    mkfifo(join(launch, "pipe", "tier.json"));
    assert.deepEqual(points(await readTierRecords(agentDir)), [1]);
  }));

test("AC-12: no launch directory, one that is a file or one that cannot be read gives an empty list", () =>
  scratch(async (agentDir, launch) => {
    assert.deepEqual(await readTierRecords(join(agentDir, "absent")), []);
    rmSync(launch, { recursive: true });
    writeFileSync(launch, "no directory");
    assert.deepEqual(await readTierRecords(agentDir), []);
    rmSync(launch);
    putRecord(launch, "a", record(1), 1);
    chmodSync(launch, 0o000);
    try {
      if (process.getuid?.() !== 0) assert.deepEqual(await readTierRecords(agentDir), []);
    } finally {
      chmodSync(launch, 0o700);
    }
  }));

test("AC-12: a record that cannot be opened is skipped", { skip: process.getuid?.() === 0 }, () =>
  scratch(async (agentDir, launch) => {
    putRecord(launch, "good", record(1), 1);
    chmodSync(putRecord(launch, "denied", record(2), 2), 0o000);
    assert.deepEqual(points(await readTierRecords(agentDir)), [1]);
  }));

test("AC-12: the reader writes nothing", () =>
  scratch(async (agentDir, launch) => {
    putRecord(launch, "a", record(1), 1);
    put(launch, "b", "{", 2);
    const snapshot = (): string[] => readdirSync(agentDir, { recursive: true, encoding: "utf8" }).sort()
      .map((p) => `${p} ${lstatSync(join(agentDir, p)).mtimeMs} ${lstatSync(join(agentDir, p)).size}`);
    const before = snapshot();
    await readTierRecords(agentDir);
    assert.deepEqual(snapshot(), before);
  }));

test("AC-12: reading stops once the runs that could ask fill the audit's window", () =>
  scratch(async (agentDir, launch) => {
    for (let i = 0; i < AUDIT_WINDOW + 5; i++) putRecord(launch, `run-${i}`, record(i), i);
    putRecord(launch, "floor", record(100, { askable: false }), 100);
    const read = await readTierRecords(agentDir);
    assert.deepEqual(points(read), [100, ...Array.from({ length: AUDIT_WINDOW }, (_, i) => AUDIT_WINDOW + 4 - i)]);
  }));

test("the notice is tierAudit over the records read: set above the target, null below it", () =>
  scratch(async (agentDir, launch) => {
    for (let i = 0; i < 10; i++) putRecord(launch, `run-${i}`, record(i, { asked: i < 2 }), i);
    assert.equal(await readTierNotice(agentDir), null);
    putRecord(launch, "run-10", record(10, { asked: true }), 10);
    const notice = await readTierNotice(agentDir);
    assert.equal(notice, tierAudit(await readTierRecords(agentDir)));
    assert.match(notice ?? "", /^tier question: asked in 3 of the last 11 runs that could ask \(27 %/);
  }));

/** A stop that is aborted from its `at`th look on; `looks` counts them. */
function stopAt(at: number) {
  const stop = { looks: 0, get aborted(): boolean { return ++this.looks >= at; } };
  return stop;
}

test("an aborted scan makes no further file call, while it lists the directories or reads the files", () =>
  scratch(async (agentDir, launch) => {
    for (let i = 0; i < 10; i++) putRecord(launch, `run-${i}`, record(i), i);
    const listing = stopAt(4);
    assert.deepEqual(await readTierRecords(agentDir, listing), []);
    assert.equal(listing.looks, 4);
    const reading = stopAt(14); // ten looks while listing, then one before each file
    assert.deepEqual(points(await readTierRecords(agentDir, reading)), [9, 8, 7]);
    assert.equal(reading.looks, 14);
  }));

test("a launch waits for the audit about a second, then gives it up and stops the scan", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let stop: { readonly aborted: boolean } | undefined;
  const hung = readTierNotice("/nowhere", (_agentDir, given) => {
    stop = given;
    return new Promise<TierRecord[]>(() => undefined);
  });
  t.mock.timers.tick(AUDIT_WAIT_MS - 1);
  assert.equal(stop?.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(await hung, null);
  assert.equal(stop?.aborted, true);
  assert.equal(AUDIT_WAIT_MS, 1000);
});

test("a scan that is done within the wait shows its notice", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const records = Array.from({ length: 10 }, (_, i) => record(i, { asked: i < 3 }));
  const quick = readTierNotice("/nowhere", async () => records);
  t.mock.timers.tick(AUDIT_WAIT_MS - 1);
  assert.equal(await quick, tierAudit(records));
});

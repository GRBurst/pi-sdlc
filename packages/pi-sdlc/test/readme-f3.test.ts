// The README's section on witness commands (F3, AC-18) against the code it describes. The package's own nix build has no README: skipped there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { READ_CAP, READ_TIMEOUT_MS } from "../src/core/commands.ts";
import { parseWitnessDoc } from "../src/core/witness-doc.ts";

const PATH = join(import.meta.dirname, "..", "..", "..", "README.md");
const skip = existsSync(PATH) ? false : "no README beside the package";
const readme = (): string => readFileSync(PATH, "utf8");
const section = (): string => /^\*\*Witness commands\.\*\*.*?(?=^#|^\*\*)/ms.exec(readme())?.[0] ?? "";

test("AC-18: the document the README shows is one the parser accepts", { skip }, () => {
  const shown = /```json\n(.*?)```/s.exec(section())?.[1] ?? "";
  const parsed = parseWitnessDoc(shown);
  assert.ok(parsed.ok && parsed.witnesses.length > 0, `${shown}${JSON.stringify(parsed)}`);
});

test("AC-18: the section names the option and the bounds the code has; the scoring section names it as a source; F3 is no follow-up any more", { skip }, () => {
  for (const part of ["`workflows.hybrid.scoring.commands`", `${READ_TIMEOUT_MS / 1000} s`, `${READ_CAP / 1024 / 1024} MiB`]) assert.ok(section().includes(part), part);
  const scoring = /^## Requirements, tier scoring and flags$.*?(?=^## )/ms.exec(readme())?.[0] ?? "";
  assert.ok(scoring.includes("`scoring.commands`"));
  assert.ok(!/F3:|\(F3\)/.test(readme()));
});

test("AC-18: the warning not to change the configuration of a stopped run names the commands beside the limit of parallel slices", { skip }, () => {
  const warning = readme().split("\n\n").find((p) => p.includes("A stopped run reads the configuration again")) ?? "";
  for (const key of ["`slices.maxParallel`", "`scoring.commands`"]) assert.ok(warning.includes(key), key);
});

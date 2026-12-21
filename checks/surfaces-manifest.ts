// The repository's own `.pi-sdlc/surfaces.json` against the real parseSurfaces and globMatch
// (packages/pi-sdlc/src/core/surfaces.ts), run by checks/surfaces-manifest.nix with ROOT (a copy
// of the repository source) and CORE (the core's directory) in the environment. It passes iff
// parseSurfaces accepts the manifest and every entry's glob matches, via globMatch, at least one
// file path under ROOT; on failure it prints each parse error, or
// `.pi-sdlc/surfaces.json: surfaces.<i>.glob: matches no file`, and exits non-zero.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { ROOT, CORE } = process.env;
if (!ROOT || !CORE) throw new Error("ROOT and CORE are required");
const { parseSurfaces, globMatch, SURFACES_PATH } = await import(
  pathToFileURL(`${CORE}/surfaces.ts`).href
);

// Every file path under the source, relative to its toplevel.
const paths: string[] = [];
const walk = (dir: string): void => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else paths.push(p.slice(ROOT.length + 1));
  }
};
walk(ROOT);

const text = readFileSync(join(ROOT, ".pi-sdlc", "surfaces.json"), "utf8");
const result = parseSurfaces(text);
const problems: string[] = [];
if (!result.ok) {
  problems.push(...result.errors);
} else {
  result.entries.forEach((entry, i) => {
    if (!paths.some((p) => globMatch(entry.glob, p))) {
      problems.push(`${SURFACES_PATH}: surfaces.${i}.glob: matches no file`);
    }
  });
}
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
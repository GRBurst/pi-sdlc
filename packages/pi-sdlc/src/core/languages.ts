// Language detection (spec §6, X7): which guides a step's prompt carries. Pure: no node, pi or pew imports.
// The listing itself (`git ls-files -z`) is an effect; this module only reads its output and the config.
import type { LanguageGuide, SdlcConfig } from "./config.ts";
import type { Slice, Step } from "./types.ts";

/** The steps that never get a guide, whatever a guide's `steps` say (§6: recon reads the repository bare, the briefs are
 * the owner's prose, the guardian rules on a question). */
const NO_GUIDE: readonly Step[] = ["recon", "brief", "guardian"];

/** The paths of `git ls-files -z` output: NUL-terminated, so a newline or space stays inside a path. */
export function lsFiles(stdout: string): string[] {
  return stdout.split("\0").filter((p) => p !== "");
}

const lastSegment = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** The extension of the last segment with its dot (".rs"); "" when it has none (a leading dot alone is no extension). */
function extension(path: string): string {
  const name = lastSegment(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : "";
}

const inConfigOrder = (cfg: SdlcConfig, wanted: (g: LanguageGuide) => boolean): string[] =>
  cfg.languages.guides.filter(wanted).map((g) => g.name);

/** The languages of a repository: a path whose last segment is a manifest, or whose extension a guide lists. */
export function repoLanguages(paths: readonly string[], cfg: SdlcConfig): string[] {
  const names = new Set(paths.map(lastSegment));
  const exts = new Set(paths.map(extension));
  return inConfigOrder(cfg, (g) => g.manifests.some((m) => names.has(m)) || g.extensions.some((e) => exts.has(e)));
}

/** The languages of a set of paths that a scope names (the files and tests of a slice, of a plan): extensions only (a
 * manifest name does not count). */
export function pathLanguages(paths: readonly string[], cfg: SdlcConfig): string[] {
  const exts = new Set(paths.map(extension));
  return inConfigOrder(cfg, (g) => g.extensions.some((e) => exts.has(e)));
}

/** The languages of a slice: those of its files and tests. */
export const sliceLanguages = (slice: Pick<Slice, "files" | "tests">, cfg: SdlcConfig): string[] =>
  pathLanguages([...slice.files, ...slice.tests], cfg);

/** The guides for `step`: of `langs`, applying to the step, in config order, at most `languages.max`. */
export function guidesFor(step: Step, langs: readonly string[], cfg: SdlcConfig): string[] {
  if (NO_GUIDE.includes(step)) return [];
  const named = new Set(langs);
  return inConfigOrder(cfg, (g) => named.has(g.name) && g.steps.includes(step)).slice(0, cfg.languages.max);
}

/** The headings of the overview's parts after its title and opening sentences, in their order (written out, not taken from the core). */
export const PARTS = ["Architecture", "Why this way", "What must hold", "What changes for you", "Risks and open points"];

/** An overview in the form the overview gate asks for; `over` replaces a part's text (null: the part is left out). */
export function overviewOf(over: Record<string, string | null> = {}): string {
  const text = (part: string, dflt: string): string | null => (part in over ? over[part] : dflt);
  const lines = [text("title", "# Files for a run"), text("opening", "The command takes files along. A run can read them.")];
  for (const p of PARTS) {
    const body = text(p, "- **The command** (changed): copies the files.");
    if (body !== null) lines.push(`## ${p}`, body);
  }
  return `${lines.filter((l) => l !== null).join("\n\n")}\n`;
}

// The overview and proposal display (M2.2a, M6.30, U15 candidate (a); docs/runtime-facts.md "Overview display"): right before the C1
// dialog the overview is appended as an `sdlc-overview` entry, which the renderer shows as markdown. The entry is no model request; a
// checkpoint's `context` (the overview's lines, capped) is the core's, see runtime-facts. `activate` (M2.9) registers the renderer with pi.
// Adapter: pi and pi-tui come in through injection; no import of either.
import { basename } from "node:path";

export const OVERVIEW_ENTRY = "sdlc-overview";

export interface OverviewDelivery {
  mode?: unknown;
  state?: unknown;
}

export interface ShowOverviewDeps {
  pi: { appendEntry(type: string, data: unknown): void };
  readText(path: string): Promise<string>;
  /** The run's `RunStore.loadStatus().delivery`. */
  delivery(): Promise<OverviewDelivery | null | undefined>;
}

/** Appends the entry iff the run is foreground and attached (a background run would land a passive transcript entry);
 * any other delivery is a silent skip. An unreadable file, a failed probe or a failed append throws. */
export function makeShowOverview(deps: ShowOverviewDeps): (path: string) => Promise<void> {
  return async (path) => {
    const delivery = await deps.delivery();
    if (delivery?.mode !== "foreground" || delivery.state !== "attached") return;
    const text = await deps.readText(path);
    deps.pi.appendEntry(OVERVIEW_ENTRY, { path, text });
  };
}

interface Component {
  addChild(child: unknown): void;
}

export interface TuiConstructors {
  Box: new (paddingX: number, paddingY: number, bg?: (s: string) => string) => Component;
  Text: new (text: string, paddingX: number, paddingY: number) => unknown;
  /** `theme` is pi-tui's own `MarkdownTheme`, opaque here: `any` lets the real class (parameter `MarkdownTheme`) satisfy the seam. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Markdown: new (text: string, paddingX: number, paddingY: number, theme: any) => unknown;
  getMarkdownTheme(): unknown;
}

interface ThemeLike {
  bg?(color: string, text: string): string;
}

/** The entry renderer: Box ⊃ Text(the file's name: overview.md, q3.md, adjust.md; spec §8) + Markdown(text, 0, 0, markdown theme). */
export function makeOverviewRenderer(tui: TuiConstructors) {
  return (entry: { data?: { path?: string; text?: string } }, _options: { expanded: boolean }, theme: ThemeLike): unknown => {
    const bg = theme.bg === undefined ? undefined : (s: string) => theme.bg!("customMessageBg", s);
    const box = new tui.Box(1, 1, bg);
    box.addChild(new tui.Text(basename(entry.data?.path ?? ""), 0, 0));
    box.addChild(new tui.Markdown(entry.data?.text ?? "", 0, 0, tui.getMarkdownTheme()));
    return box;
  };
}

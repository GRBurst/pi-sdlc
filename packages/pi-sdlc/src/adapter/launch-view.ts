// The launch line (v0.2.2, spec §7 (4)): `/sdlc-hybrid` appends one `sdlc-launch` entry right before its launch message;
// the renderer shows the core's one line in a Box. The entry is no model request (runtime-facts U15). Adapter: pi-tui
// comes in through injection, as for the overview.
import { formatLaunchLine } from "../core/launch.ts";
import type { TuiConstructors } from "./overview-view.ts";

interface ThemeLike {
  bg?(color: string, text: string): string;
}

/** The entry renderer: Box ⊃ Text(`formatLaunchLine(entry.data)`). */
export function makeLaunchRenderer(tui: Pick<TuiConstructors, "Box" | "Text">) {
  return (entry: { data?: unknown }, _options: { expanded: boolean }, theme: ThemeLike): unknown => {
    const bg = theme.bg === undefined ? undefined : (s: string) => theme.bg!("customMessageBg", s);
    const box = new tui.Box(1, 0, bg);
    box.addChild(new tui.Text(formatLaunchLine(entry.data), 0, 0));
    return box;
  };
}

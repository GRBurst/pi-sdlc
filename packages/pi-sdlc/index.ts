import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Text } from "@earendil-works/pi-tui";
import { RunStore } from "pi-extensible-workflows/persistence";
import { registerWorkflowExtension } from "pi-extensible-workflows/registry";
import { activate, type ActivatePi } from "./src/adapter/activate.ts";

export default (pi: ActivatePi) => activate(pi, { register: registerWorkflowExtension, RunStore, source: import.meta.url, tui: { Box, Text, Markdown, getMarkdownTheme } });

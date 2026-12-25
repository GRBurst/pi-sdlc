/** Markdown prose without its backslash escapes: what a reader sees of a line that holds no markup. */
export const unescaped = (line: string): string => line.replace(/\\([!-/:-@[-`{-~])/g, "$1");

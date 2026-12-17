# The core's purity (M3.2): every import of src/core/*.ts is a sibling file,
# `./<name>.ts`, so the core takes no host module, no pew, no pi and nothing from
# the adapter. The TypeScript compiler reads the files (core-purity-scan.mjs):
# every import, export-from, `import x = require`, import type and literal
# import()/require() specifier must match ^\./[a-z-]+\.ts$, and any import() or
# require() with a non-literal argument fails.
{
  pkgs,
  modules,
}: let
  scan = "${pkgs.nodejs}/bin/node ${./core-purity-scan.mjs} ${modules}/node_modules/typescript";
  append = line: ''printf '%s\n' ${line} >> packages/pi-sdlc/src/core/audit.ts'';
in {
  check = root:
    pkgs.runCommand "core-purity" {} ''
      ${scan} ${root}/packages/pi-sdlc/src/core
      touch $out
    '';
  plants = {
    # `import "node:fs"` in src/core/audit.ts (plan, planted violations).
    "core-purity-node-fs" = ''sed -i '1i import "node:fs";' packages/pi-sdlc/src/core/audit.ts'';
    "core-purity-adapter" = ''sed -i '1i import { x } from "../adapter/hook.ts";' packages/pi-sdlc/src/core/audit.ts'';
    "core-purity-upper-case" = ''sed -i '1i import type { X } from "./Types.ts";' packages/pi-sdlc/src/core/audit.ts'';
    "core-purity-dynamic" = append "'const m = await import(name);'";
    "core-purity-dynamic-literal" = append "'const m = await import(\"node:fs\");'";
    "core-purity-require" = append "'const m = require(\"node:fs\");'";
    "core-purity-second-statement" = append "'const a = 1; import { z } from \"node:fs\";'";
    "core-purity-after-sibling" = append "'import { a } from \"./a.ts\"; import { b } from \"node:fs\";'";
    "core-purity-from-next-line" = append "'import x' '  from \"node:fs\";'";
    "core-purity-specifier-next-line" = append "'import { a } from' ' \"node:fs\";'";
    "core-purity-block-comment" = append "'/* x */ import fs from \"node:fs\";'";
    "core-purity-bare-package" = ''sed -i '1i import { Box } from "@earendil-works/pi-tui";' packages/pi-sdlc/src/core/audit.ts'';
    # Controls: a re-export from a sibling is as pure as an import.
    "control-core-purity-reexport" = append "'export type { Tier } from \"./types.ts\";'";
  };
}

# What the core makes of a model's text (packages/pi-sdlc/src/core/{text,contained}.ts), rendered by the two
# renderers the owner reads it with: pi's own Markdown component (pi-tui of ./npm) and cmark-gfm,
# GitHub's parser (inline-render/inline-render.test.ts). `root` is the repository under test.
{
  pkgs,
  modules,
}: root:
pkgs.runCommand "inline-render" {nativeBuildInputs = [pkgs.nodejs];} ''
  export HOME=$TMPDIR
  export MODULES=${modules}/node_modules
  export CMARK_GFM=${pkgs.lib.getExe' pkgs.cmark-gfm "cmark-gfm"}
  node --test --test-reporter=spec --experimental-strip-types ${root}/checks/inline-render/inline-render.test.ts
  touch $out
''

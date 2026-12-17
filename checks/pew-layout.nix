# The layout of the pew package that pi-sdlc relies on (M0.2). A runCommand
# over ${pew}: no import-from-derivation, the output is only read by the
# shell. A pew bump that moves any of these paths fails the build.
{
  pkgs,
  pew,
}:
pkgs.runCommand "pew-layout" {
  nativeBuildInputs = [pkgs.jq];
  PEW_VERSION = pew.version;
} ''
  p=${pew}
  fail() {
    echo "pew-layout: $*" >&2
    exit 1
  }
  for f in package.json \
    dist/src/index.js dist/starter/index.js dist/subagents/index.js dist/trajectory/index.js \
    dist/src/registry.js dist/src/persistence.js \
    node_modules/acorn node_modules/minimatch; do
    test -e "$p/$f" || fail "missing $f"
  done
  # pi provides typebox and @earendil-works/*; a copy here would bypass its mapping.
  for d in node_modules/typebox node_modules/@earendil-works; do
    test -e "$p/$d" && fail "$d is bundled; pi must provide it"
  done
  jq -e --arg v "$PEW_VERSION" \
    '.name == "pi-extensible-workflows" and .version == $v' "$p/package.json" >/dev/null ||
    fail "package.json is not pi-extensible-workflows $PEW_VERSION"
  jq -e '(.peerDependencies // {}) | keys | all(. == "typebox" or startswith("@earendil-works/"))' \
    "$p/package.json" >/dev/null || fail "peerDependencies outside typebox and @earendil-works/*"
  touch $out
''

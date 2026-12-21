# The repository's own `.pi-sdlc/surfaces.json` against the real parseSurfaces and globMatch
# (packages/pi-sdlc/src/core/surfaces.ts), run by node on the repository source
# (surfaces-manifest.ts). It passes iff parseSurfaces accepts the file and every entry's glob
# matches, via globMatch, at least one file path under the source; on failure it prints each
# parse error, or `.pi-sdlc/surfaces.json: surfaces.<i>.glob: matches no file`, and exits
# non-zero. `root` is the repository source the checks see (checks/default.nix); the plants run
# this over a planted copy.
{
  pkgs,
  root,
}:
pkgs.runCommand "surfaces-manifest" {
  nativeBuildInputs = [pkgs.nodejs];
} ''
  export ROOT=${root}
  export CORE=${root}/packages/pi-sdlc/src/core
  node --experimental-strip-types ${./surfaces-manifest.ts}
  touch $out
''

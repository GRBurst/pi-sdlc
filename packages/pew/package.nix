# pi-extensible-workflows (pew), pinned by package-lock.json. The output is
# pew's package root (package.json, dist/, src/) with every other package of
# the lock in node_modules/, so that dist/'s external imports (acorn,
# minimatch and its dependencies) resolve upward from the package root.
# typebox and @earendil-works/* are pew's peers: pi maps them when it loads
# an extension, and a copy here would bypass that mapping. The lock is made
# with --legacy-peer-deps, so it holds none of them. After a change of
# package.json, relock in this directory with:
#   nix shell nixpkgs#nodejs -c npm install --package-lock-only \
#     --legacy-peer-deps --ignore-scripts
{
  lib,
  importNpmLock,
  nodejs,
  runCommand,
}: let
  name = "pi-extensible-workflows";
  lock = lib.importJSON ./package-lock.json;
  inherit (lock.packages."node_modules/${name}") version;
  wanted = (lib.importJSON ./package.json).dependencies.${name};
  nodeModules = importNpmLock.buildNodeModules {
    npmRoot = ./.;
    inherit nodejs;
    derivationArgs = {
      pname = "${name}-node-modules";
      inherit version;
      npmFlags = ["--legacy-peer-deps"];
    };
  };
in
  assert lib.assertMsg (wanted == version)
  "packages/pew: package.json wants ${name} ${wanted}, the lock holds ${version}; relock";
    runCommand "${name}-${version}" {
      inherit version;
      passthru = {inherit nodeModules;};
    } ''
      nm=${nodeModules}/node_modules
      cp -r "$nm/${name}" "$out"
      chmod -R u+w "$out"
      mkdir -p "$out/node_modules"
      # Every other installed package. The glob skips dot entries, among them
      # .package-lock.json, which holds the tarballs' store paths.
      for p in "$nm"/*; do
        [ "''${p##*/}" = ${name} ] && continue
        cp -r "$p" "$out/node_modules/"
      done
    ''

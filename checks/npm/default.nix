# The type check's toolchain (spec §8.1): typescript, @types/node and pi's own
# packages at the version pi ships, from ./package.json and ./package-lock.json
# (after a change of package.json, relock here with
# `nix shell nixpkgs#nodejs -c npm install --package-lock-only --ignore-scripts`;
# set npmDepsHash to lib.fakeHash, build and copy the hash from the error).
{
  lib,
  pkgs,
  pew,
}: rec {
  nodeModules = pkgs.buildNpmPackage {
    pname = "pi-sdlc-check-deps";
    version = "0";
    src = lib.fileset.toSource {
      root = ./.;
      fileset = lib.fileset.unions [./package.json ./package-lock.json];
    };
    npmDepsHash = "sha256-cWkyhIOqeByyKGTK04kk2I2FGz+UepfoK4kR9ucKwSk=";
    dontNpmBuild = true;
    installPhase = ''
      runHook preInstall
      mkdir -p $out
      cp -r node_modules $out/node_modules
      runHook postInstall
    '';
  };

  # node_modules of the checks plus pew as `pi-extensible-workflows`: a copy,
  # not a link, so that pew's .d.ts resolve typebox and pi's packages from
  # this directory (pew bundles neither, pi provides them).
  withPew = pkgs.runCommand "pi-sdlc-check-modules" {} ''
    mkdir -p $out/node_modules
    for d in ${nodeModules}/node_modules/* ${nodeModules}/node_modules/.bin; do
      ln -s "$d" $out/node_modules/
    done
    cp -r ${pew} $out/node_modules/pi-extensible-workflows
    chmod -R u+w $out/node_modules/pi-extensible-workflows
  '';

  # The declared pins are what the lock installed.
  check = let
    declared = (lib.importJSON ./package.json).devDependencies;
  in
    pkgs.runCommand "npm-deps" {nativeBuildInputs = [pkgs.jq];} ''
      set -euo pipefail
      ${lib.concatMapStrings (name: ''
        got=$(jq -r .version ${nodeModules}/node_modules/${name}/package.json)
        if [ "$got" != ${lib.escapeShellArg declared.${name}} ]; then
          echo "FAIL ${name}: installed $got, package.json declares ${declared.${name}}" >&2
          exit 1
        fi
        echo "ok ${name} $got"
      '') (lib.attrNames declared)}
      touch $out
    '';
}

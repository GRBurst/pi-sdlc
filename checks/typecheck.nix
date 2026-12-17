# The type check (M3.1): tsc, strict, over the package's core, adapter,
# index.ts and tests, with pi's types at pi's version and pew's .d.ts
# (checks/npm). Its own tsconfig; the package's tsconfig.core.json stays the dev
# shell's check of the core alone. `pkgDir` is a copy of packages/pi-sdlc.
{
  pkgs,
  modules,
}: pkgDir:
pkgs.runCommand "typecheck" {nativeBuildInputs = [pkgs.nodejs];} ''
  cp -r ${pkgDir} work
  chmod -R u+w work
  cd work
  cp ${./tsconfig.typecheck.json} tsconfig.typecheck.json
  ln -s ${modules}/node_modules node_modules
  node node_modules/typescript/bin/tsc -p tsconfig.typecheck.json
  touch $out
''

# The tests' mirror of pew's checkpoint validation agrees with pew's own dist
# (M1.10b F3): the same verdict, error and value on one list of cases
# (pew-validation-agree.ts). `root` is the repository whose mirror is under test.
{
  pkgs,
  modules,
}: root:
pkgs.runCommand "pew-validation" {nativeBuildInputs = [pkgs.nodejs];} ''
  export PEW=${modules}/node_modules/pi-extensible-workflows
  export MIRROR=${root}/packages/pi-sdlc/test/support/pew-validation.ts
  node --experimental-strip-types ${./pew-validation-agree.ts}
  touch $out
''

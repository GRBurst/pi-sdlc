{
  lib,
  stdenvNoCC,
  nodejs,
  git,
  coreutils,
  pew,
}:
stdenvNoCC.mkDerivation {
  pname = "pi-sdlc";
  version = (builtins.fromJSON (builtins.readFile ./package.json)).version;
  src = ./.;

  dontBuild = true;
  doCheck = true;
  nativeCheckInputs = [nodejs git coreutils];

  # pi-extensible-workflows/registry resolves from this link, in the tests too.
  preCheck = ''
    mkdir -p node_modules
    ln -sfn ${pew} node_modules/pi-extensible-workflows
  '';

  checkPhase = ''
    runHook preCheck
    export HOME=$TMPDIR
    export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.invalid
    export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.invalid
    files=$( (find test -name '*.test.ts' 2>/dev/null || true) | sort)
    if [ -z "$files" ]; then
      echo "pi-sdlc: no test files under test/" >&2
      exit 1
    fi
    node --test --experimental-strip-types $files
    runHook postCheck
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p $out
    cp -r index.ts steps lang package.json $out/
    if [ -d src ]; then cp -r src $out/; fi
    mkdir -p $out/node_modules
    ln -sfn ${pew} $out/node_modules/pi-extensible-workflows
    runHook postInstall
  '';

  meta = {
    description = "A test-driven development workflow for pi on pi-extensible-workflows";
    license = lib.licenses.mit;
  };
}

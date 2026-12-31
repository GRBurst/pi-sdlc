# The boundary check (M3.2; the shape of pi-task-router's checks/boundary): what
# this public repository must not name. Fixed strings, case-insensitive, per
# line (grep); this file, the only place that names them, is excepted.
#
# 1. Over the whole repository, docs/ and README.md included, content and file
#    names: the public install names of the setups' extensions, each spelled
#    with a hyphen, an underscore or none. A consumer's own extensions are the
#    consumer's business; private names and the search extension are scanned by
#    the consumers' own checks, and a term here would be their hit.
#    Tool names such as web_search are not install names and pass.
# 2. Over shipped code and tests, the vendor terms: no model id and no provider
#    in the code (spec §13). Paths, relative to the root: packages/pi-sdlc/{src,
#    test,steps,lang,index.ts,package.json}, modules/, checks/**/*.{nix,ts} (not checks/npm) and flake.nix.
#    docs/ and README.md hold neutral placeholders by rule, not by this scan.
# 3. Over the whole repository, a home directory of a real user: only the
#    fixtures' /home/u and /home/user may be written.
#
# Skipped by all: .git, node_modules, .worktrees and lock files (flake.lock,
# checks/npm/package-lock.json, which holds pi's vendor SDKs).
{
  lib,
  pkgs,
}: let
  words = [["claude" "auth"] ["token" "meter"] ["quota" "wait"] ["infinite" "context"]];
  names = lib.concatMap (w: map (sep: lib.concatStringsSep sep w) ["-" "_" ""]) words;
  vendor = ["anthropic" "claude" "sonnet" "opus" "qwen" "llama"];
  args = ts: lib.concatMapStringsSep " " (t: "-e ${lib.escapeShellArg t}") ts;

  scan = pkgs.writeShellApplication {
    name = "pi-sdlc-boundary-scan";
    runtimeInputs = [pkgs.gnugrep pkgs.findutils pkgs.coreutils];
    text = ''
      root=''${1:?usage: pi-sdlc-boundary-scan <repository root>}
      cd "$root"
      if [ ! -d packages/pi-sdlc/src ]; then
        echo "pi-sdlc-boundary-scan: no packages/pi-sdlc/src under $root" >&2
        exit 2
      fi
      skip=(--exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.worktrees --exclude=flake.lock --exclude=package-lock.json)
      own='checks/boundary.nix'
      # grep exits 1 on no match, 2 on an error; -a reads a binary file as text.
      hits() {
        local out rc=0
        out=$(grep -rnai "''${skip[@]}" "$@" | tr -d '\000') || rc=$?
        [ "$rc" -le 1 ] || { echo "pi-sdlc-boundary-scan: grep failed ($rc)" >&2; exit 2; }
        printf '%s\n' "$out" | grep -vE "^(\./)?$own:" | grep -v '^$' || true
      }
      found=$(hits -F ${args names} -- .)
      # The names of files and directories (find's own output, not the content).
      rc=0
      byname=$(find . \( -name .git -o -name node_modules -o -name .worktrees \) -prune -o -print |
        grep -iF ${args names} | grep -vxF "./$own" | sed 's/$/ (name)/') || rc=$?
      [ "$rc" -le 1 ] || { echo "pi-sdlc-boundary-scan: name scan failed ($rc)" >&2; exit 2; }
      found=$(printf '%s\n%s\n' "$found" "$byname" | grep -v '^$' || true)
      if [ -n "$found" ]; then
        printf '%s\n' "$found"
        echo "pi-sdlc-boundary-scan: a public install name is spelled out (lines above)" >&2
        exit 1
      fi
      found=$(hits -P -e '/(home|Users)/(?!(u|user)(?![A-Za-z0-9._-]))[A-Za-z0-9._-]' -- .)
      if [ -n "$found" ]; then
        printf '%s\n' "$found"
        echo "pi-sdlc-boundary-scan: the home directory of a real user (lines above): write /home/u" >&2
        exit 1
      fi
      paths=(packages/pi-sdlc/src packages/pi-sdlc/test packages/pi-sdlc/steps packages/pi-sdlc/lang packages/pi-sdlc/index.ts \
        packages/pi-sdlc/package.json flake.nix)
      [ ! -d modules ] || paths+=(modules)
      mapfile -t top < <(find checks -type f \( -name '*.nix' -o -name '*.ts' \) -not -path 'checks/npm/*' | LC_ALL=C sort)
      found=$(hits -F ${args vendor} -- "''${paths[@]}" "''${top[@]}")
      if [ -n "$found" ]; then
        printf '%s\n' "$found"
        echo "pi-sdlc-boundary-scan: a vendor term is in shipped code or tests (lines above)" >&2
        exit 1
      fi
    '';
  };
in {
  check = root:
    pkgs.runCommand "boundary" {} ''
      ${lib.getExe scan} ${root}
      touch $out
    '';

  # Edits of a copy of the repository: each must fail the scan, a control
  # (`control-` prefix) must pass it.
  plants = {
    "boundary-install-name-step" = "echo 'load claude-auth first' >> packages/pi-sdlc/steps/design.md";
    "boundary-install-name-underscore" = "echo '// token_meter' >> packages/pi-sdlc/src/adapter/hook.ts";
    "boundary-install-name-camel-readme" = "echo 'needs QuotaWait' >> README.md";
    "boundary-install-name-docs" = "echo 'Infinite_Context' >> docs/runtime-facts.md";
    "boundary-install-name-file-name" = "mkdir -p docs && : > docs/claude-auth.md";
    "boundary-home-docs" = "echo 'in /home/someone/projects' >> docs/runtime-facts.md";
    "boundary-home-prefix" = "echo '// /home/user2' >> packages/pi-sdlc/test/steps.test.ts";
    "control-home-fixture" = "echo '/home/u/x, /home/user/x and /home/user' >> docs/runtime-facts.md";
    "boundary-vendor-routing" = "echo '// qwen' >> packages/pi-sdlc/src/core/routing.ts";
    "boundary-vendor-module" = "mkdir -p modules && echo '# Anthropic' > modules/pi-sdlc.nix";
    "boundary-vendor-test" = "echo '// sonnet' >> packages/pi-sdlc/test/steps.test.ts";
    "boundary-vendor-checks" = "echo '# llama' > checks/module-eval.nix";
    "boundary-vendor-checks-ts" = "echo '// qwen' >> checks/config-parse.ts";
    "boundary-vendor-checks-lib" = "echo '# llama' >> checks/lib/hm-eval.nix";
    "boundary-vendor-steps" = "echo 'use gemma-sonnet' >> packages/pi-sdlc/steps/design.md";
    "boundary-vendor-lang" = "echo 'use claude' >> packages/pi-sdlc/lang/rust.md";
    "boundary-install-name-lang" = "echo 'load token-meter' >> packages/pi-sdlc/lang/nix.md";
    "boundary-install-name-guardian" = "echo 'token-meter' >> packages/pi-sdlc/steps/guardian.md";
    "control-tool-name-guardian" = "echo 'web_search' >> packages/pi-sdlc/steps/guardian.md";
    "boundary-vendor-package-json" = "echo 'Anthropic' >> packages/pi-sdlc/package.json";
    "boundary-vendor-flake" = "echo '# Opus' >> flake.nix";
    "control-tool-name" = "echo '// tool: web_search' >> packages/pi-sdlc/src/core/steps.ts";
    "control-vendor-in-readme" = "echo 'anthropic' >> README.md";
    "control-vendor-in-docs" = "echo 'claude sonnet' >> docs/runtime-facts.md";
    "control-vendor-in-lock" = "echo 'anthropic' >> checks/npm/package-lock.json";
    "control-vendor-in-own-file" = "echo '# anthropic claude-auth' >> checks/boundary.nix";
  };
}

# The record of a run on pew's own `withWorkflowFunctions` and `RunStore`, with
# real worktrees and shells (pew-record.test.ts). `root` is the repository whose
# record is under test.
{
  pkgs,
  modules,
}: root:
pkgs.runCommand "pew-record" {nativeBuildInputs = [pkgs.nodejs pkgs.git];} ''
  export HOME=$TMPDIR
  export MODULES=${modules}/node_modules
  timeout -k 30 600 node --test --test-reporter=spec --experimental-strip-types ${root}/checks/pew-record.test.ts
  touch $out
''

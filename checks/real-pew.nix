# Whole runs under the pinned pi and pew themselves: parallel slices, one of the
# runs killed and resumed seven times (real-pew/real-pew.test.ts), what a resume
# keeps (real-pew/resume.test.ts), a run that this build cannot continue
# (real-pew/question.test.ts), what quitting pi and Esc do to a run
# (real-pew/quit.test.ts, real-pew/esc.test.ts), and the repository's own check at
# launch (real-pew/checks.test.ts); `script` gives the last four a terminal. The models
# are a server in the test, on the loopback device. `root` is the repository whose extension is under test. The
# test fails a run that hangs, with its log; the timeout here is for a test that
# cannot.
{
  pkgs,
  modules,
}: root:
pkgs.runCommand "real-pew" {nativeBuildInputs = [pkgs.nodejs pkgs.git pkgs.util-linux];} ''
  export HOME=$TMPDIR
  export TERMINAL=1
  export MODULES=${modules}/node_modules
  timeout -k 30 1800 node --test --test-reporter=spec --experimental-strip-types ${root}/checks/real-pew/*.test.ts
  touch $out
''

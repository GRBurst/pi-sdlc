# Whole runs with parallel slices under the pinned pi and pew themselves, one of
# them killed and resumed six times (real-pew/real-pew.test.ts); the models are a
# server in the test, on the loopback device. `root` is the repository whose
# extension is under test. The test fails a run that hangs, with its log; the
# timeout here is for a test that cannot.
{
  pkgs,
  modules,
}: root:
pkgs.runCommand "real-pew" {nativeBuildInputs = [pkgs.nodejs pkgs.git];} ''
  export HOME=$TMPDIR
  export MODULES=${modules}/node_modules
  timeout -k 30 1800 node --test --test-reporter=spec --experimental-strip-types ${root}/checks/real-pew/real-pew.test.ts
  touch $out
''

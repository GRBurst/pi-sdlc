# The module's rendered config.json against the real parseConfig (spec §14.2, plan M3.4, AC13),
# run by node in a derivation (config-parse.ts), and Home Manager's verdicts beside it:
#   accepted:  fixtures whose assertions pass; parseConfig accepts their config.json (the fixture
#              slots and neutral names, with and without the requirement {cloud = "auth-ext"},
#              the second final gate at critical on finalReview2, every key set);
#   rejected:  fixtures that an assertion rejects; parseConfig rejects their config.json too
#              (the build-time mirrors of its rules);
#   agreement: the option types that mirror a parseConfig rule give its verdict, value by value.
# `hm` evaluates Home Manager with the module under test (checks/lib/hm-eval.nix); `core` is
# packages/pi-sdlc/src/core; `modelsFile` is the resolver whose verdicts on refs are compared (the plants
# pass a mutated copy). The rendered text is read without its string context, so no
# package is built.
{
  pkgs,
  hm,
  core,
  modelsFile ? ../modules/lib/models.nix,
}: let
  inherit (pkgs) lib;
  slots = {
    localFast = "local/fast";
    localDeep = "local/deep";
    cloudMid = "cloud/mid";
    cloudTop = "cloud/top";
  };
  tm = low: standard: critical: {inherit low standard critical;};
  fixturePkg = derivation {
    name = "pi-sdlc-fixture";
    system = "x86_64-linux";
    builder = "/bin/sh";
  };
  fixturePew = derivation {
    name = "pew-fixture";
    system = "x86_64-linux";
    builder = "/bin/sh";
  };
  on = {
    enable = true;
    inherit slots;
    package = fixturePkg;
    pew.package = fixturePew;
  };
  gate = name: step: role: when: sample: {inherit name step role when sample;};
  preGate = gate "pre_review" "pre_review" "preReview" "first_attempt" 1;
  finalGate = gate "final_review" "final_review" "finalReview" "every_attempt" 1;
  final2Gate = gate "final2" "final_review" "finalReview2" "every_attempt" 1;

  render = name: settings: let
    c = hm.eval {
      programs.pi.enable = true;
      programs.piSdlc = settings;
    };
    text = c.home.file.".pi/agent/pi-sdlc/config.json".text or null;
  in {
    inherit name;
    failed = map (a: builtins.unsafeDiscardStringContext a.message) (builtins.filter (a: !a.assertion) c.assertions);
    config =
      if text == null
      then null
      else builtins.fromJSON (builtins.unsafeDiscardStringContext text);
  };
  # no local slots: every cell and rung on cloud slots, the local providers set
  cloudOnly =
    on
    // {
      slots = {inherit (slots) cloudMid cloudTop;};
      localProviders = ["none"];
      workflows.hybrid = {
        models = {
          recon = "cloudMid:high";
          implement = "cloudMid:high";
          preReview = "cloudMid:high";
          cleanup = "cloudMid:low";
          finalReview = tm "cloudMid:medium" "cloudMid:medium" "cloudTop:high";
        };
        ladder = ["cloudMid:medium" "cloudTop:high"];
      };
    };
  lowGates = gs: on // {workflows.hybrid.reviews.low = gs;};

  accepted = lib.mapAttrsToList render {
    "fixture slots" = on;
    "fixture slots with the requirement {cloud = auth-ext}" =
      on
      // {
        childExtensions = {
          base = ["auth-ext" "meter-ext"];
          research = ["search-ext"];
        };
        providerRequirements.cloud = "auth-ext";
      };
    "a home without local slots (cloud slots only, localProviders set)" = cloudOnly;
    "AC13: a second final gate at critical on finalReview2" =
      on
      // {
        workflows.hybrid = {
          models.finalReview2 = tm "localDeep:xhigh" "cloudMid:medium" "cloudTop:high";
          reviews.critical = [preGate finalGate final2Gate];
        };
      };
    "every key set" =
      on
      // {
        extensionLinkDir = "pi/x";
        localProviders = ["local" "lan"];
        localHealthUrl = "http://localhost:8080/health";
        gitDotDirs = ["/dots"];
        featureBranchPrefix = "a/b/";
        artifacts = {
          commit = true;
          dir = "x/y";
          archiveDir = "/archive";
        };
        maxSlices = 50;
        slices = {
          maxFiles = 1;
          maxImplLines = 1;
          mechanicalFactor = 1;
          onExceed = "reject";
        };
        review = {
          chunkLines = 20;
          testPathMarkers = ["t/"];
          testKeep = [];
        };
        budget.implementTurns = 1;
        timeouts = {
          agentMs = 2147483647;
          implementMs = 1;
          checkMs = 2147453647;
        };
        steps = {
          recon.instructions = "/x/recon.md";
          brief.skills = ["overview"];
          audit.contextFiles = ["global" "project" "cwd"];
        };
        childExtensions.base = ["auth-ext"];
        providerRequirements.local = "auth-ext";
        workflows.hybrid = {
          models.cleanup = tm "localFast:low" "localFast:low" "localFast:high";
          ladder = tm ["localDeep:xhigh"] ["cloudMid:medium"] (lib.genList (_: "cloudTop:xhigh") 8);
          reviews = {
            low = [];
            standard = lib.genList (i: gate "g${toString i}" "audit" "audit" "every_attempt" 0) 8;
          };
          localRetryCap = 8;
          planReviewRounds = 5;
          askRaiseToCritical = false;
          finalizeCleanup = false;
        };
      };
  };
  # a rejected fixture names its cause on both sides: a prefix of an HM message and the path of a
  # parseConfig error, so that a second cause in a fixture cannot hide a dropped rule
  reject = name: hmPrefix: tsPath: settings: render name settings // {inherit hmPrefix tsPath;};
  hybridAt = "programs.piSdlc.workflows.hybrid";
  rejected = [
    (reject "bare enable (no slots)" "programs.piSdlc.localProviders is empty" "localProviders" {
      enable = true;
      package = fixturePkg;
      pew.package = fixturePew;
    })
    (reject "a gate's role is not a key of models" "${hybridAt}.reviews.critical: gate final2 names role finalReview2" "workflows.hybrid.reviews.critical.2.role" (on // {workflows.hybrid.reviews.critical = [preGate finalGate final2Gate];}))
    (reject "a required extension is not in base" "programs.piSdlc.providerRequirements.cloud = " "providerRequirements.cloud" (on // {providerRequirements.cloud = "auth-ext";}))
    (reject "nine gates in a tier" "${hybridAt}.reviews.low: 9 gates, at most 8" "workflows.hybrid.reviews.low" (lowGates (map (i: gate "g${toString i}" "pre_review" "preReview" "first_attempt" 1) (lib.range 1 9))))
    (reject "a duplicate gate name" "${hybridAt}.reviews.low: gate name pre_review occurs more than once" "workflows.hybrid.reviews.low.1.name" (lowGates [preGate preGate]))
    (reject "a gate named after another step" "${hybridAt}.reviews.low: gate audit is named after step audit" "workflows.hybrid.reviews.low.0.name" (lowGates [(gate "audit" "final_review" "finalReview" "every_attempt" 1)]))
    (reject "an empty localProviders" "programs.piSdlc.localProviders is empty" "localProviders" (on // {localProviders = [];}))
  ];

  # the option types' verdicts on values that parseConfig judges at the same path
  opts = (hm.options {}).programs.piSdlc;
  agree = path: values: {
    inherit path;
    values =
      map (value: {
        inherit value;
        nix = (lib.attrByPath path null opts).type.check value;
      })
      values;
  };
  agreement = [
    (agree ["localHealthUrl"] [null "http://localhost:8080/health" "https://h/" "http://h:8080/a/b?c=d" "https://[::1]:80/x" "http://localhost:8080" "host" "http://:80/x" "http:///x" "ftp://h/x" "http://h/a b" "http://h/x\n" "http://h/\tx" "HTTP://h/x" ""])
    (agree ["featureBranchPrefix"] ["sdlc/" "a/b-c_d/" "a_b/" "0/" "Sdlc/" "sdlc" "sdlc//" "/sdlc/" "a//b/" "-a/" "a/-/" ""])
    (agree ["artifacts" "dir"] ["docs/sdlc" "..docs/x" "a//b" "/docs" "" "a/../b" "./docs" "docs/." "docs/.."])
    (agree ["artifacts" "archiveDir"] [null "/archive" "archive" ""])
    # both edges of every numeric bound, and one value beyond each
    (agree ["maxSlices"] [0 1 50 51])
    (agree ["workflows" "hybrid" "localRetryCap"] [0 1 8 9])
    (agree ["workflows" "hybrid" "planReviewRounds"] [0 1 5 6])
    (agree ["slices" "maxFiles"] [0 1])
    (agree ["slices" "maxImplLines"] [0 1])
    (agree ["slices" "mechanicalFactor"] [0 0.99 1 1.5])
    (agree ["review" "chunkLines"] [0 19 20 21])
    (agree ["budget" "implementTurns"] [0 1])
    (agree ["timeouts" "agentMs"] [0 1 2147483647 2147483648])
    (agree ["timeouts" "implementMs"] [0 1 2147483647 2147483648])
    (agree ["timeouts" "checkMs"] [0 1 2147453647 2147453648])
  ];
  # the resolver's verdict on a physical ref (a slash before the thinking level) against model-ref.ts
  resolver = import modelsFile {inherit lib;};
  refs =
    map (ref: {
      inherit ref;
      nix = (resolver.resolveCell {} ref).ok;
    }) (
      map (l: "a/b:${l}") ["off" "minimal" "low" "medium" "high" "xhigh" "max"]
      ++ ["a/b:ultra" "a/b:" "a/b" "a/b:High" "a/b c:high" "a /b:high" "a/b/c:high" "a:b/c:high" "/m:high" "a/:high" "a/b:high:xhigh" "a/b:xhigh:high" "a/b::high"]
    );

  cases = builtins.toJSON {
    inherit accepted rejected agreement refs;
    base = (render "base" on).config;
  };
in
  pkgs.runCommand "config-parse" {
    nativeBuildInputs = [pkgs.nodejs];
    inherit cases;
    passAsFile = ["cases"];
  } ''
    export CORE=${core}
    export CASES=$casesPath
    node --experimental-strip-types ${./config-parse.ts}
    touch $out
  ''

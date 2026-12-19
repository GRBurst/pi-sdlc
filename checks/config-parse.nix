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
  # v0.2.0 (spec §14.1): risk-floor rules, language guides, review markers
  rule = when: tier: {inherit when tier;};
  kinds = ["high_fan_in" "public_or_wire_contract" "auth_security_trust" "schema_serialization_migration" "concurrency_unsafe_ffi" "thin_or_missing_tests"];
  floor = rs: on // {workflows.hybrid.riskFloor = rs;};
  guides = gs: on // {languages.guides = gs;};
  markers = n: lib.genList (i: "m${toString i}") n;
  goGuide = {
    name = "go";
    guide = "/own/go.md";
    manifests = ["go.mod"];
  };
  # a guide given as a Nix path renders as its store path
  csGuide = {
    name = "c-sharp";
    guide = ../packages/pi-sdlc/lang/nix.md;
    extensions = [".cs"];
    steps = ["implement" "guardian"];
  };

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
    "the guardian off" = on // {workflows.hybrid.guardian.enable = false;};
    "tamper = fail" = on // {review.tamper = "fail";};
    "startAtCloud = true" = on // {workflows.hybrid.startAtCloud = true;};
    "custom guides (one a Nix path)" =
      on
      // {
        languages = {
          max = 8;
          guides = [goGuide csGuide];
        };
      };
    "no risk floor, no guides, no markers, no token rotation" =
      on
      // {
        workflows.hybrid = {
          riskFloor = [];
          guardian.rotateAtTokens = null;
        };
        languages = {
          max = 0;
          guides = [];
        };
        review = {
          hygieneMarkers = [];
          skipMarkers = [];
        };
      };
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
          hygieneMarkers = markers 64;
          skipMarkers = markers 64;
          tamper = "fail";
        };
        budget = {
          implementTurns = 1;
          guardianTurns = 100;
        };
        languages = {
          max = 8;
          guides = [goGuide csGuide (goGuide // {name = "go2";})];
        };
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
          startAtCloud = true;
          riskFloor = lib.genList (_: rule kinds "critical") 16;
          guardian = {
            enable = false;
            humanAt = {
              shift1 = "critical";
              shift2 = "never";
            };
            rotateAfterSends = 50;
            rotateAtTokens = 10000;
            seedLedgerBytes = 65536;
            inForceBytes = 32768;
            maxRoundsPerTurn = 5;
            maxConsults = 100;
            maxAddedPaths = 8;
            queueMax = 50;
            adjustment = false;
          };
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
    # M6.4 review F5: guardian is a step since v0.2.0
    (reject "a gate named guardian" "${hybridAt}.reviews.low: gate guardian is named after step guardian" "workflows.hybrid.reviews.low.0.name" (lowGates [(gate "guardian" "final_review" "finalReview" "every_attempt" 1)]))
    # v0.2.0: spec §14.2 (d), (e) and the list bounds
    (reject "two guides named nix" "programs.piSdlc.languages.guides: guide name nix occurs more than once" "languages.guides.1.name" (guides [(goGuide // {name = "nix";}) (csGuide // {name = "nix";})]))
    (reject "a guide without manifest and extension" "programs.piSdlc.languages.guides.0: guide go has no manifest and no extension" "languages.guides.0.manifests" (guides [(removeAttrs goGuide ["manifests"])]))
    (reject "a risk-floor rule without kinds" "${hybridAt}.riskFloor.0.when is empty" "workflows.hybrid.riskFloor.0.when" (floor [(rule [] "critical")]))
    (reject "a risk-floor rule that repeats a kind" "${hybridAt}.riskFloor.1.when: kind high_fan_in occurs more than once" "workflows.hybrid.riskFloor.1.when" (floor [(rule ["high_fan_in"] "low") (rule ["high_fan_in" "auth_security_trust" "high_fan_in"] "critical")]))
    (reject "17 risk-floor rules" "${hybridAt}.riskFloor: 17 rules, at most 16" "workflows.hybrid.riskFloor" (floor (lib.genList (_: rule ["high_fan_in"] "low") 17)))
    (reject "65 hygiene markers" "programs.piSdlc.review.hygieneMarkers: 65 markers, at most 64" "review.hygieneMarkers" (on // {review.hygieneMarkers = markers 65;}))
    (reject "65 skip markers" "programs.piSdlc.review.skipMarkers: 65 markers, at most 64" "review.skipMarkers" (on // {review.skipMarkers = markers 65;}))
  ];

  # the option types' verdicts on values that parseConfig judges at the same path
  opts = (hm.options {}).programs.piSdlc;
  agreeWith = path: type: values: {
    inherit path;
    values =
      map (value: {
        inherit value;
        nix = type.check value;
      })
      values;
  };
  agree = path: agreeWith path (lib.attrByPath path null opts).type;
  # a list option's entries (a list's check reads only that it is a list), a submodule entry's fields
  elemOf = o: o.type.nestedTypes.elemType;
  ruleOpts = (elemOf opts.workflows.hybrid.riskFloor).getSubOptions [];
  guideOpts = (elemOf opts.languages.guides).getSubOptions [];
  guardianAt = key: ["workflows" "hybrid" "guardian"] ++ key;
  humanAt = ["never" "low" "standard" "critical" "always" ""];
  stepValues = ["recon" "design" "brief" "plan" "plan_review" "implement" "fix" "pre_review" "final_review" "audit" "cleanup" "guardian" "review" ""];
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
    # v0.2.0 (spec §14.1, §14.2 (d)–(f)); whitespace-only markers are left out: Nix's nonEmptyStr
    # rejects them, parseConfig takes them (stricter is safe)
    (agree ["workflows" "hybrid" "startAtCloud"] [true false 1])
    (agree (guardianAt ["enable"]) [true false "yes"])
    (agree (guardianAt ["adjustment"]) [true false "yes"])
    (agree (guardianAt ["humanAt" "shift1"]) humanAt)
    (agree (guardianAt ["humanAt" "shift2"]) humanAt)
    (agree (guardianAt ["rotateAfterSends"]) [0 1 50 51])
    (agree (guardianAt ["rotateAtTokens"]) [null 9999 10000 1000000])
    (agree (guardianAt ["seedLedgerBytes"]) [1023 1024 65536 65537])
    (agree (guardianAt ["inForceBytes"]) [(-1) 0 32768 32769])
    (agree (guardianAt ["maxRoundsPerTurn"]) [0 1 5 6])
    (agree (guardianAt ["maxConsults"]) [0 1 100 101])
    (agree (guardianAt ["maxAddedPaths"]) [(-1) 0 8 9])
    (agree (guardianAt ["queueMax"]) [(-1) 0 50 51])
    (agree ["budget" "guardianTurns"] [0 1 100 101])
    (agree ["languages" "max"] [(-1) 0 8 9])
    (agree ["review" "tamper"] ["flag" "fail" "warn" ""])
    (agreeWith ["review" "hygieneMarkers" 0] (elemOf opts.review.hygieneMarkers) ["TODO" "a b" ""])
    (agreeWith ["review" "skipMarkers" 0] (elemOf opts.review.skipMarkers) [".skip(" ""])
    (agreeWith ["workflows" "hybrid" "riskFloor" 0 "when" 0] (elemOf ruleOpts.when) (kinds ++ ["auth" ""]))
    (agreeWith ["workflows" "hybrid" "riskFloor" 0 "tier"] ruleOpts.tier.type ["low" "standard" "critical" "never" "high"])
    # M6.5 review F4: manifests and extensions as parseConfig matches them
    (agreeWith ["languages" "guides" 0 "name"] guideOpts.name.type ["go" "c-sharp" "a1" "Rust" "1a" "-a" "c_sharp" ""])
    (agreeWith ["languages" "guides" 0 "guide"] guideOpts.guide.type ["/own/go.md" "own/go.md" ""])
    (agreeWith ["languages" "guides" 0 "manifests" 0] (elemOf guideOpts.manifests) ["go.mod" ".envrc" "a b" "" "crate/Cargo.toml" "/"])
    (agreeWith ["languages" "guides" 0 "extensions" 0] (elemOf guideOpts.extensions) [".rs" ".R" ".a b" "rs" "." "" ".d.ts" "./x" ".."])
    (agreeWith ["languages" "guides" 0 "steps" 0] (elemOf guideOpts.steps) stepValues)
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

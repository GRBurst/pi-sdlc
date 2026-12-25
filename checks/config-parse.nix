# The module's rendered config.json against the real parseConfig (spec §14.2, plan M3.4, AC13),
# run by node in a derivation (config-parse.ts), and Home Manager's verdicts beside it:
#   accepted:  fixtures whose assertions pass; parseConfig accepts their config.json (the fixture
#              slots and neutral names, with and without the requirement {cloud = "auth-ext"},
#              the second final gate at critical on finalReview2, scoring at its bounds, every key set);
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
  # v0.3.0: deterministic tier scoring, language guides, review markers
  kinds = ["high_fan_in" "public_or_wire_contract" "auth_security_trust" "schema_serialization_migration" "concurrency_unsafe_ffi" "thin_or_missing_tests" "destructive_irreversible"];
  w = level1: level2: {inherit level1 level2;};
  # a scoring block valid under every rule: each weight 0..20 (the two largest level-1 points sum
  # to 0, below critical), cap 0 below critical, standard 1 below critical 100, fanIn 1 ≤ 10000,
  # one doc extension, no veto, no witness command
  scoringBounds = {
    weights = lib.genAttrs kinds (k: w 0 20);
    veto = [];
    thresholds = {
      standard = 1;
      critical = 100;
    };
    thinTestsCap = 0;
    fanIn = w 1 10000;
    docExtensions = [".md"];
    commands = [];
  };
  # n witness commands, the last one's name at 32 characters
  commands = n:
    lib.genList (i: {
      name = lib.fixedWidthString (
        if i == n - 1
        then 32
        else 2
      ) "c" (toString i);
      cmd = "scan --part ${toString i} | jq '{version: 1, witnesses: .}'";
    })
    n;
  sc = s: on // {workflows.hybrid.scoring = s;};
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
    "slots.cloudFast set" = on // {slots = slots // {cloudFast = "cloud/small";};};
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
    "no guides, no markers, no token rotation" =
      on
      // {
        workflows.hybrid = {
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
    "scoring at its bounds" = sc scoringBounds;
    "both lanes together at 16" =
      on
      // {
        workflows.hybrid.concurrency = {
          local = 1;
          cloud = 15;
        };
      };
    "a second final gate at critical on finalReview2" =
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
          maxParallel = 16;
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
          concurrency = {
            local = 15;
            cloud = 1;
          };
          startAtCloud = true;
          scoring = scoringBounds // {commands = commands 8;};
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
    # v0.3.0 (AC-13): one rejected fixture per scoring assertion, each naming a prefix of the HM
    # message and the parseConfig path of the same rule
    (reject "a weight's level2 below its level1" "${hybridAt}.scoring.weights.high_fan_in: level2 1 is below level1 2" "workflows.hybrid.scoring.weights.high_fan_in.level2" (sc {weights.high_fan_in = w 2 1;}))
    (reject "critical not above standard" "${hybridAt}.scoring.thresholds: critical 6 is not above standard 6" "workflows.hybrid.scoring.thresholds.critical" (sc {
      thresholds = {
        standard = 6;
        critical = 6;
      };
    }))
    (reject "fanIn level2 below level1" "${hybridAt}.scoring.fanIn: level2 4 is below level1 5" "workflows.hybrid.scoring.fanIn.level2" (sc {fanIn = w 5 4;}))
    (reject "thinTestsCap not below critical" "${hybridAt}.scoring: thinTestsCap 6 is not below thresholds.critical 6" "workflows.hybrid.scoring.thinTestsCap" (sc {
      thresholds = {
        standard = 2;
        critical = 6;
      };
      thinTestsCap = 6;
    }))
    (reject "two level-1 signals reach critical" "${hybridAt}.scoring.weights: two level-1 signals reach the critical threshold: auth_security_trust (2) + schema_serialization_migration (2) ≥ 4" "workflows.hybrid.scoring.weights" (sc {
      thresholds = {
        standard = 2;
        critical = 4;
      };
    }))
    (reject "a veto kind twice" "${hybridAt}.scoring.veto: kind auth_security_trust occurs more than once" "workflows.hybrid.scoring.veto" (sc {veto = ["auth_security_trust" "auth_security_trust"];}))
    (reject "33 doc extensions" "${hybridAt}.scoring.docExtensions: 33 extensions, at most 32" "workflows.hybrid.scoring.docExtensions" (sc {docExtensions = lib.genList (i: ".e${toString i}") 33;}))
    (reject "nine commands" "${hybridAt}.scoring.commands: 9 commands, at most 8" "workflows.hybrid.scoring.commands" (sc {commands = commands 9;}))
    (reject "a duplicate command name" "${hybridAt}.scoring.commands: command name " "workflows.hybrid.scoring.commands.1.name" (sc {
      commands = map (cmd: {
        name = "scan";
        inherit cmd;
      }) ["a" "b"];
    }))
    (reject "65 hygiene markers" "programs.piSdlc.review.hygieneMarkers: 65 markers, at most 64" "review.hygieneMarkers" (on // {review.hygieneMarkers = markers 65;}))
    (reject "65 skip markers" "programs.piSdlc.review.skipMarkers: 65 markers, at most 64" "review.skipMarkers" (on // {review.skipMarkers = markers 65;}))
    (reject "both lanes together at 17" "${hybridAt}.concurrency: local 10 + cloud 7 = 17 agents, at most 16" "workflows.hybrid.concurrency" (on
      // {
        workflows.hybrid.concurrency = {
          local = 10;
          cloud = 7;
        };
      }))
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
    # 16 in one lane breaks only the sum rule, which parseConfig reports at concurrency, not at the lane
    (agree ["workflows" "hybrid" "concurrency" "local"] [0 1 16 17])
    (agree ["workflows" "hybrid" "concurrency" "cloud"] [0 1 16 17])
    (agree ["slices" "maxFiles"] [0 1])
    (agree ["slices" "maxImplLines"] [0 1])
    (agree ["slices" "mechanicalFactor"] [0 0.99 1 1.5])
    (agree ["slices" "maxParallel"] [null 0 1 16 17])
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
    # v0.3.0 (AC-14): both edges of every scoring bound and one value beyond each. Four values are
    # left out because a cross-field rule rejects them where the leaf type accepts (weights level2
    # 0, thresholds critical 1, thinTestsCap 20, fanIn level2 1); those rules are pinned by the
    # rejected fixtures above
    (agree ["workflows" "hybrid" "scoring" "weights" "high_fan_in" "level1"] [(-1) 0 20 21])
    (agree ["workflows" "hybrid" "scoring" "weights" "high_fan_in" "level2"] [(-1) 20 21])
    (agree ["workflows" "hybrid" "scoring" "thresholds" "standard"] [0 1 100 101])
    (agree ["workflows" "hybrid" "scoring" "thresholds" "critical"] [0 100 101])
    (agree ["workflows" "hybrid" "scoring" "thinTestsCap"] [(-1) 0 21])
    (agree ["workflows" "hybrid" "scoring" "fanIn" "level1"] [0 1 10000 10001])
    (agree ["workflows" "hybrid" "scoring" "fanIn" "level2"] [0 10000 10001])
    (agreeWith ["workflows" "hybrid" "scoring" "veto" 0] (elemOf opts.workflows.hybrid.scoring.veto) (kinds ++ ["auth" ""]))
    (agreeWith ["workflows" "hybrid" "scoring" "docExtensions" 0] (elemOf opts.workflows.hybrid.scoring.docExtensions) [".md" "md" "." "" ".a.b" ".a/b"])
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

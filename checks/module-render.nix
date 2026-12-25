# Render cases of `programs.piSdlc` (spec §12, §13, §14; plan M3.4), `{expected; actual}` like
# the option cases: on, the registry entry `pi-sdlc` and exactly three files under
# `programs.pi.agentDir` (config.json, the pew link, pew's settings); off, none of them and no
# assertion; `pewPackageEntry` and `pewSupersededEntries` either way; the assertions when on.
# Expected values are literal (the oracle), never computed from the module's data. The
# rendered JSON is read with fromJSON after dropping its string context (store paths).
# A value that throws reads as "<eval error>": a red case reports instead of aborting.
{
  lib,
  hm,
  slots,
  defaultAliases,
}: let
  tiers = ["low" "standard" "critical"];
  all = v: lib.genAttrs tiers (_: v);
  tm = low: standard: critical: {inherit low standard critical;};
  stepNames = ["recon" "design" "brief" "plan" "plan_review" "implement" "fix" "pre_review" "final_review" "audit" "cleanup" "guardian"];

  try = v: let
    r = builtins.tryEval (builtins.deepSeq v v);
  in
    if r.success
    then r.value
    else "<eval error>";

  # packages that are never built: only their paths are read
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
  # a home with these programs.piSdlc settings (and optionally pi's agent dir)
  home = settings:
    hm.eval {
      programs.pi.enable = true;
      programs.piSdlc = settings;
    };
  homeIn = agentDir: settings:
    hm.eval {
      programs.pi.enable = true;
      programs.pi.agentDir = agentDir;
      programs.piSdlc = settings;
    };

  configPath = ".pi/agent/pi-sdlc/config.json";
  pewLinkPath = ".pi/agent/pi-sdlc/pi-extensible-workflows";
  linkPath = ".pi/agent/extensions/pi-sdlc";
  pewSettingsPath = ".pi/agent/pi-extensible-workflows/settings.json";
  # total readers: a missing file, option or key reads as "<missing>" (tryEval catches no missing attribute)
  missing = "<missing>";
  jsonAt = path: c: let
    f = c.home.file.${path} or null;
  in
    if f == null
    then missing
    else builtins.fromJSON (builtins.unsafeDiscardStringContext f.text);
  get = path: d:
    if builtins.isAttrs d
    then lib.attrByPath path missing d
    else d;
  getAll = keys: d: lib.genAttrs keys (k: get [k] d);
  countOf = d:
    if builtins.isAttrs d
    then builtins.length (builtins.attrNames d)
    else d;
  withPrefix = prefix: d:
    if builtins.isAttrs d
    then lib.filterAttrs (n: _: lib.hasPrefix prefix n) d
    else d;
  configOf = settings: try (jsonAt configPath (home settings));
  pewSettingsOf = settings: try (jsonAt pewSettingsPath (home settings));
  targets = c: lib.sort lib.lessThan (map (f: f.target) (builtins.attrValues c.home.file));
  baseTargets = targets (hm.eval {programs.pi.enable = true;});
  # the files a home has beyond a home without programs.piSdlc
  added = c: builtins.filter (t: !(builtins.elem t baseTargets)) (targets c);
  failed = c: lib.sort lib.lessThan (map (a: a.message) (builtins.filter (a: !a.assertion) c.assertions));
  failedOf = settings: try (failed (home settings));
  sorted = lib.sort lib.lessThan;

  # no local slots: every cell and rung on a cloud slot, the local providers set
  cloudOnly =
    on
    // {
      slots = {
        inherit (slots) cloudMid cloudTop;
      };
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

  gate = name: step: role: when: sample: {inherit name step role when sample;};
  lanes = local: cloud: {inherit local cloud;};
  preGate = gate "pre_review" "pre_review" "preReview" "first_attempt" 1;
  finalGate = gate "final_review" "final_review" "finalReview" "every_attempt" 1;
  auditGate = gate "audit" "audit" "audit" "every_attempt" 0.125;
  final2Gate = gate "final2" "final_review" "finalReview2" "every_attempt" 1;
  final2Cells = tm "localDeep:xhigh" "cloudMid:medium" "cloudTop:high";
  # AC13: a second final gate at critical on the extra role finalReview2
  ac13 =
    on
    // {
      workflows.hybrid = {
        models.finalReview2 = final2Cells;
        reviews.critical = [preGate finalGate final2Gate];
      };
    };

  uniform = r: all "sdlc-hybrid-${r}";
  perTier = r: {
    low = "sdlc-hybrid-${r}-low";
    standard = "sdlc-hybrid-${r}-standard";
    critical = "sdlc-hybrid-${r}-critical";
  };
  defaultRoleAliases = {
    recon = uniform "recon";
    design = uniform "design";
    brief = uniform "brief";
    plan = perTier "plan";
    planReview = perTier "planReview";
    implement = uniform "implement";
    implementCloud = uniform "implementCloud";
    preReview = uniform "preReview";
    finalReview = perTier "finalReview";
    audit = uniform "audit";
    cleanup = uniform "cleanup";
    guardian = uniform "guardian";
  };
  stepsOf = pkg:
    lib.genAttrs stepNames (s: {
      instructions = "${pkg}/steps/${s}.md";
      skills = [];
      contextFiles = ["project" "cwd"];
    });
  # spec §14.1's default markers (v0.2.0, X10)
  hygieneDefault = ["@ts-ignore" "@ts-expect-error" "eslint-disable" "#[allow(" ".unwrap()" "dbg!(" "console.log(" "TODO" "FIXME" "XXX" "noqa" "nolint" "builtins.trace"];
  skipDefault = [".skip(" ".only(" "xit(" "xdescribe(" "#[ignore]" "@Disabled" "mark.skip" "t.Skip(" "skip: true"];
  # spec §14.1's v0.2.0 defaults: the risk floor (X3), the guardian (§5.6) and the language guides (X7)
  w = a: b: {
    level1 = a;
    level2 = b;
  };
  scoringDefault = {
    weights = {
      high_fan_in = w 1 3;
      public_or_wire_contract = w 1 4;
      auth_security_trust = w 2 5;
      schema_serialization_migration = w 2 5;
      concurrency_unsafe_ffi = w 1 4;
      thin_or_missing_tests = w 1 2;
      destructive_irreversible = w 2 5;
    };
    veto = ["auth_security_trust" "schema_serialization_migration" "destructive_irreversible"];
    thresholds = {
      standard = 2;
      critical = 5;
    };
    thinTestsCap = 2;
    fanIn = w 5 10;
    docExtensions = [".md" ".markdown" ".txt" ".rst" ".adoc"];
    # no `commands` while there are none: a run of 0.4 that works reads the file at its next agent and knows no such key
  };
  commandsSet = [
    {
      name = "tokens";
      cmd = "scan --tokens 'src' \"$HOME\"";
    }
    {
      name = "schema";
      cmd = "scan --schema";
    }
  ];
  scoringSet = {
    weights.high_fan_in = w 2 6;
    veto = ["auth_security_trust"];
    thresholds = {
      standard = 3;
      critical = 7;
    };
    thinTestsCap = 1;
    fanIn = w 6 12;
    docExtensions = [".md"];
    commands = commandsSet;
  };
  scoringSetRendered =
    scoringDefault
    // {
      weights = scoringDefault.weights // {high_fan_in = w 2 6;};
      veto = ["auth_security_trust"];
      thresholds = {
        standard = 3;
        critical = 7;
      };
      thinTestsCap = 1;
      fanIn = w 6 12;
      docExtensions = [".md"];
      commands = commandsSet;
    };
  guardianDefault = {
    enable = true;
    humanAt = {
      shift1 = "never";
      shift2 = "critical";
    };
    rotateAfterSends = 8;
    rotateAtTokens = 100000;
    seedLedgerBytes = 16384;
    inForceBytes = 8192;
    maxRoundsPerTurn = 2;
    maxConsults = 20;
    maxAddedPaths = 2;
    queueMax = 20;
    adjustment = true;
  };
  langSteps = ["design" "plan" "plan_review" "implement" "fix" "pre_review" "final_review" "audit" "cleanup"];
  langGuide = guide: name: manifests: extensions: {
    inherit guide name manifests extensions;
    steps = langSteps;
  };
  guidesOf = pkg: [
    (langGuide "${pkg}/lang/rust.md" "rust" ["Cargo.toml"] [".rs"])
    (langGuide "${pkg}/lang/nix.md" "nix" ["flake.nix" "default.nix" "shell.nix"] [".nix"])
    (langGuide "${pkg}/lang/typescript.md" "typescript" ["tsconfig.json"] [".ts" ".tsx" ".mts" ".cts"])
  ];
  # every guardian key away from its default (the bounds' other edges)
  guardianSet = {
    enable = false;
    humanAt = {
      shift1 = "low";
      shift2 = "never";
    };
    rotateAfterSends = 1;
    rotateAtTokens = null;
    seedLedgerBytes = 1024;
    inForceBytes = 0;
    maxRoundsPerTurn = 5;
    maxConsults = 100;
    maxAddedPaths = 0;
    queueMax = 50;
    adjustment = false;
  };
  # config.json of the fixture slots with every other default (spec §14.1)
  defaultDocument = {
    version = 4;
    aliases = defaultAliases;
    localProviders = ["local"];
    workflows.hybrid = {
      models = defaultRoleAliases;
      ladder = all ["sdlc-hybrid-fix1" "sdlc-hybrid-fix2" "sdlc-hybrid-fix3" "sdlc-hybrid-fix4"];
      reviews = {
        low = [preGate finalGate auditGate];
        standard = [preGate finalGate];
        critical = [preGate finalGate];
      };
      localRetryCap = 2;
      planReviewRounds = 2;
      askRaiseToCritical = true;
      concurrency = {
        local = 1;
        cloud = 3;
      };
      finalizeCleanup = true;
      startAtCloud = false;
      scoring = scoringDefault;
      guardian = guardianDefault;
    };
    languages = {
      max = 3;
      guides = guidesOf fixturePkg;
    };
    maxSlices = 8;
    localHealthUrl = null;
    gitDotDirs = [];
    featureBranchPrefix = "sdlc/";
    artifacts = {
      commit = false;
      dir = "docs/sdlc";
      archiveDir = null;
    };
    slices = {
      maxFiles = 8;
      maxImplLines = 400;
      mechanicalFactor = 2.5;
      onExceed = "warn";
      maxParallel = null;
    };
    review = {
      chunkLines = 150;
      testPathMarkers = ["test/" "tests/" "__tests__/" ".test." ".spec." "_test."];
      testKeep = ["assert" "expect(" "test(" "it(" "describe(" "def test" "func Test" "#[test]"];
      hygieneMarkers = hygieneDefault;
      skipMarkers = skipDefault;
      tamper = "flag";
    };
    budget = {
      implementTurns = 40;
      guardianTurns = 15;
    };
    steps = stepsOf fixturePkg;
    childExtensions = {
      base = [];
      research = [];
    };
    providerRequirements = {};
    timeouts = {
      agentMs = 1200000;
      implementMs = 2700000;
      checkMs = 900000;
    };
  };
  entry = source: {
    inherit source;
    extensions = ["-dist/starter/index.js" "-dist/subagents/index.js" "-dist/trajectory/index.js"];
    prompts = [];
    skills = [];
  };
  # the assertions' wording (the oracle of the messages)
  at = "programs.piSdlc.workflows.hybrid";
  slotLine = slot: cells: "programs.piSdlc.slots.${slot}: is not set (cells under ${at}: ${cells})";
  localProvidersLine = "programs.piSdlc.localProviders is empty: it defaults to the providers of slots.localFast and slots.localDeep, and config.json needs at least one; a setup without local slots must set it";
  roleLine = tier: name: role: "${at}.reviews.${tier}: gate ${name} names role ${role}, which is not a key of ${at}.models";
in {
  "render: off: no file, no registry entry, no assertion, whatever else is set" = {
    expected = {
      added = [];
      registry = false;
      failed = [];
    };
    actual = try (let
      c = home {
        inherit slots;
        workflows.hybrid.reviews.critical = [preGate finalGate final2Gate];
        localProviders = [];
        providerRequirements.cloud = "auth-ext";
      };
    in {
      added = added c;
      registry = c.programs.pi.extensions ? pi-sdlc;
      failed = failed c;
    });
  };
  "render: on: the registry entry pi-sdlc (main session only, the source's index.ts probed: no IFD)" = {
    expected = {
      path = "${fixturePkg}";
      forChildren = false;
      checkPathIsSource = true;
      checkPathIsIndex = true;
      described = true;
    };
    actual = try (let
      e = (home on).programs.pi.extensions.pi-sdlc or null;
    in
      if e == null
      then missing
      else {
        path = "${e.path}";
        inherit (e) forChildren;
        checkPathIsSource = builtins.isPath e.checkPath;
        # read only when a source path: reading a package's output would build it (IFD)
        checkPathIsIndex = builtins.isPath e.checkPath && builtins.readFile e.checkPath == builtins.readFile ../packages/pi-sdlc/index.ts;
        described = e.description != "";
      });
  };
  "render: on: exactly three files and the registry link, never <agentDir>/pi-sdlc as a whole, none recursive" = {
    expected = {
      added = [linkPath pewSettingsPath configPath pewLinkPath];
      recursive = [false false false false];
      piSdlcDir = false;
    };
    actual = try (let
      c = home on;
      ours = builtins.filter (f: builtins.elem f.target (added c)) (builtins.attrValues c.home.file);
    in {
      added = added c;
      recursive = map (f: f.recursive) ours;
      piSdlcDir = builtins.any (f: f.target == ".pi/agent/pi-sdlc" || f.target == ".pi/agent/pi-sdlc/") (builtins.attrValues c.home.file);
    });
  };
  "render: on: the pew link is pew's package root" = {
    expected = "${fixturePew}";
    actual = try "${((home on).home.file.${pewLinkPath} or {source = missing;}).source}";
  };
  "render: on: config.json over the fixture slots is the literal document" = {
    expected = defaultDocument;
    actual = configOf on;
  };
  "render: on: pew's settings: concurrency 4, the 22 aliases, no retention" = {
    expected = {
      settings = {
        concurrency = 4;
        modelAliases = defaultAliases;
      };
      retention = false;
    };
    actual = try (let
      s = pewSettingsOf on;
    in {
      settings = s;
      retention = s ? retention;
    });
  };
  "render: on: the lanes given render into config.json, pew's concurrency is their sum" = {
    expected = {
      lanes = {
        local = 2;
        cloud = 4;
      };
      pew = 6;
      failed = [];
    };
    actual = try (let
      s = on // {workflows.hybrid.concurrency = lanes 2 4;};
    in {
      lanes = get ["workflows" "hybrid" "concurrency"] (configOf s);
      pew = get ["concurrency"] (pewSettingsOf s);
      failed = failedOf s;
    });
  };
  "render: AC13: a second final gate at critical on finalReview2 adds its 3 aliases and renders the gate" = {
    expected = {
      count = 25;
      models = perTier "finalReview2";
      critical = [preGate finalGate final2Gate];
      low = [preGate finalGate auditGate];
      failed = [];
      oneTable = true;
    };
    actual = try (let
      d = configOf ac13;
    in {
      count = countOf (get ["aliases"] d);
      models = get ["workflows" "hybrid" "models" "finalReview2"] d;
      critical = get ["workflows" "hybrid" "reviews" "critical"] d;
      low = get ["workflows" "hybrid" "reviews" "low"] d;
      failed = failedOf ac13;
      oneTable = get ["modelAliases"] (pewSettingsOf ac13) == get ["aliases"] d;
    });
  };
  "render: a per-tier override of one role gives 3 aliases instead of 1" = {
    expected = {
      count = 24;
      cleanup = perTier "cleanup";
      aliases = {
        "sdlc-hybrid-cleanup-low" = "local/fast:low";
        "sdlc-hybrid-cleanup-standard" = "local/fast:low";
        "sdlc-hybrid-cleanup-critical" = "local/fast:high";
      };
    };
    actual = try (let
      d = configOf (on // {workflows.hybrid.models.cleanup = tm "localFast:low" "localFast:low" "localFast:high";});
    in {
      count = countOf (get ["aliases"] d);
      cleanup = get ["workflows" "hybrid" "models" "cleanup"] d;
      aliases = withPrefix "sdlc-hybrid-cleanup" (get ["aliases"] d);
    });
  };
  "render: install names become selectors <home>/<agentDir>/<extensionLinkDir>/<name>/**" = {
    expected = {
      default = {
        childExtensions = {
          base = ["/home/u/.pi/agent/extensions/auth-ext/**" "/home/u/.pi/agent/extensions/meter-ext/**"];
          research = ["/home/u/.pi/agent/extensions/search-ext/**"];
        };
        providerRequirements.cloud = "/home/u/.pi/agent/extensions/auth-ext/**";
      };
      moved = {
        childExtensions = {
          base = ["/home/u/custom/agent/pi/x/auth-ext/**"];
          research = [];
        };
        providerRequirements.cloud = "/home/u/custom/agent/pi/x/auth-ext/**";
        # the home's own files (pi-setup's sit in the moved dir too, trailing slash kept)
        files = ["custom/agent//extensions/pi-sdlc" "custom/agent/pi-extensible-workflows/settings.json" "custom/agent/pi-sdlc/config.json" "custom/agent/pi-sdlc/pi-extensible-workflows"];
      };
    };
    actual = try {
      default = let
        d = configOf (on
          // {
            childExtensions = {
              base = ["auth-ext" "meter-ext"];
              research = ["search-ext"];
            };
            providerRequirements.cloud = "auth-ext";
          });
      in
        getAll ["childExtensions" "providerRequirements"] d;
      moved = let
        c = homeIn "custom/agent/" (on
          // {
            extensionLinkDir = "pi/x";
            childExtensions.base = ["auth-ext"];
            providerRequirements.cloud = "auth-ext";
          });
        d = jsonAt "custom/agent/pi-sdlc/config.json" c;
      in {
        inherit (getAll ["childExtensions" "providerRequirements"] d) childExtensions providerRequirements;
        files = builtins.filter (t: lib.hasInfix "pi-sdlc" t || lib.hasInfix "pi-extensible" t) (added c);
      };
    };
  };
  "render: every other key passes through as set" = {
    expected = {
      localHealthUrl = "http://localhost:8080/health";
      gitDotDirs = ["/dots"];
      featureBranchPrefix = "a/b/";
      artifacts = {
        commit = true;
        dir = "x/y";
        archiveDir = "/archive";
      };
      maxSlices = 3;
      slices = {
        maxFiles = 2;
        maxImplLines = 9;
        mechanicalFactor = 1;
        onExceed = "reject";
        maxParallel = 1;
      };
      review = {
        chunkLines = 20;
        testPathMarkers = ["t/"];
        testKeep = ["check("];
        hygieneMarkers = ["HACK"];
        skipMarkers = [];
        tamper = "fail";
      };
      budget = {
        implementTurns = 7;
        guardianTurns = 100;
      };
      timeouts = {
        agentMs = 3;
        implementMs = 4;
        checkMs = 1;
      };
      localProviders = ["local" "lan"];
      steps = let
        d = stepsOf fixturePkg;
      in
        d
        // {
          recon = d.recon // {instructions = "/x/recon.md";};
          brief = d.brief // {skills = ["overview"];};
          audit = d.audit // {contextFiles = ["global"];};
        };
      hybrid = {
        ladder = {
          low = ["sdlc-hybrid-fix1-low"];
          standard = ["sdlc-hybrid-fix1-standard"];
          critical = ["sdlc-hybrid-fix1-critical" "sdlc-hybrid-fix2-critical"];
        };
        localRetryCap = 8;
        planReviewRounds = 5;
        askRaiseToCritical = false;
        finalizeCleanup = false;
        reviews = {
          low = [];
          standard = [preGate finalGate];
          critical = [preGate finalGate];
        };
        startAtCloud = true;
        scoring = scoringSetRendered;
        guardian = guardianSet;
      };
      languages = {
        max = 8;
        guides = [
          {
            name = "go";
            guide = "/own/go.md";
            manifests = ["go.mod"];
            extensions = [];
            steps = ["implement" "guardian"];
          }
        ];
      };
      rungs = {
        "sdlc-hybrid-fix1-low" = "local/deep:xhigh";
        "sdlc-hybrid-fix1-standard" = "cloud/mid:medium";
        "sdlc-hybrid-fix1-critical" = "cloud/top:high";
        "sdlc-hybrid-fix2-critical" = "cloud/top:xhigh";
      };
    };
    actual = try (let
      d = configOf (on
        // {
          localHealthUrl = "http://localhost:8080/health";
          gitDotDirs = ["/dots"];
          featureBranchPrefix = "a/b/";
          artifacts = {
            commit = true;
            dir = "x/y";
            archiveDir = "/archive";
          };
          maxSlices = 3;
          slices = {
            maxFiles = 2;
            maxImplLines = 9;
            mechanicalFactor = 1;
            onExceed = "reject";
            maxParallel = 1;
          };
          review = {
            chunkLines = 20;
            testPathMarkers = ["t/"];
            testKeep = ["check("];
            hygieneMarkers = ["HACK"];
            skipMarkers = [];
            tamper = "fail";
          };
          budget = {
            implementTurns = 7;
            guardianTurns = 100;
          };
          timeouts = {
            agentMs = 3;
            implementMs = 4;
            checkMs = 1;
          };
          localProviders = ["local" "lan"];
          steps = {
            recon.instructions = "/x/recon.md";
            brief.skills = ["overview"];
            audit.contextFiles = ["global"];
          };
          workflows.hybrid = {
            ladder = tm ["localDeep:xhigh"] ["cloudMid:medium"] ["cloudTop:high" "cloudTop:xhigh"];
            localRetryCap = 8;
            planReviewRounds = 5;
            askRaiseToCritical = false;
            finalizeCleanup = false;
            reviews.low = [];
            startAtCloud = true;
            scoring = scoringSet;
            guardian = guardianSet;
          };
          languages = {
            max = 8;
            guides = [
              {
                name = "go";
                guide = "/own/go.md";
                manifests = ["go.mod"];
                steps = ["implement" "guardian"];
              }
            ];
          };
        });
      h = get ["workflows" "hybrid"] d;
    in {
      inherit (getAll ["localHealthUrl" "gitDotDirs" "featureBranchPrefix" "artifacts" "maxSlices" "slices" "review" "budget" "timeouts" "localProviders" "steps" "languages"] d) localHealthUrl gitDotDirs featureBranchPrefix artifacts maxSlices slices review budget timeouts localProviders steps languages;
      hybrid = getAll ["ladder" "localRetryCap" "planReviewRounds" "askRaiseToCritical" "finalizeCleanup" "reviews" "startAtCloud" "scoring" "guardian"] h;
      rungs = withPrefix "sdlc-hybrid-fix" (get ["aliases"] d);
    });
  };
  "render: an instructions file given as a path renders as its store path" = {
    expected = "${../packages/pi-sdlc/steps/recon.md}";
    actual = get ["steps" "recon" "instructions"] (configOf (on // {steps.recon.instructions = ../packages/pi-sdlc/steps/recon.md;}));
  };
  "render: pewPackageEntry and pewSupersededEntries, whether on or off" = {
    expected = {
      off = {
        entry = entry "/home/u/.pi/agent/pi-sdlc/pi-extensible-workflows";
        superseded = [];
      };
      on = {
        entry = entry "/home/u/.pi/agent/pi-sdlc/pi-extensible-workflows";
        superseded = [];
      };
      moved = entry "/home/u/custom/agent/pi-sdlc/pi-extensible-workflows";
      readOnly = [true true];
    };
    actual = try (let
      pick = c: {
        entry = c.programs.piSdlc.pewPackageEntry or missing;
        superseded = c.programs.piSdlc.pewSupersededEntries or missing;
      };
      o = hm.options {};
    in {
      off = pick (home {});
      on = pick (home on);
      moved = (homeIn "custom/agent" {}).programs.piSdlc.pewPackageEntry or missing;
      readOnly = map (n: o.programs.piSdlc.${n}.readOnly or false) ["pewPackageEntry" "pewSupersededEntries"];
    });
  };

  # assertions when on (spec §12, §13 [5.20])
  "render: assertions: none over the fixture slots" = {
    expected = [];
    actual = failedOf on;
  };
  "render: assertions: bare enable names every slot with its cells, and the empty localProviders" = {
    expected = sorted [
      (slotLine "cloudMid" "models.audit, models.brief, models.finalReview.standard, models.implementCloud, models.plan.low, models.plan.standard, models.plan.critical, models.planReview.low, models.planReview.standard, models.planReview.critical, ladder[2]")
      (slotLine "cloudTop" "models.design, models.finalReview.critical, models.guardian, ladder[3], ladder[4]")
      (slotLine "localDeep" "models.finalReview.low, ladder[1]")
      (slotLine "localFast" "models.cleanup, models.implement, models.preReview, models.recon")
      localProvidersLine
    ];
    actual = failedOf {
      enable = true;
      package = fixturePkg;
      pew.package = fixturePew;
    };
  };
  "render: assertions: one missing slot" = {
    expected = [(slotLine "localDeep" "models.finalReview.low, ladder[1]")];
    actual = failedOf (on // {slots = slots // {localDeep = null;};});
  };
  "render: assertions: a malformed slot, named once (with its cells if a cell names it)" = {
    expected = {
      used = ["programs.piSdlc.slots.cloudTop: bad must be provider/model (provider without '/', ':' or space, non-empty model without space) (cells under ${at}: models.design, models.finalReview.critical, models.guardian, ladder[3], ladder[4])"];
      unused = ["programs.piSdlc.slots.cloudTop: p/m:high must not end in a thinking level"];
    };
    actual = {
      used = failedOf (on // {slots = slots // {cloudTop = "bad";};});
      unused = failedOf (on
        // {
          slots = slots // {cloudTop = "p/m:high";};
          workflows.hybrid = {
            models = {
              design = "cloudMid:high";
              finalReview = tm "localDeep:xhigh" "cloudMid:medium" "cloudMid:high";
              guardian = "cloudMid:high";
            };
            ladder = ["localDeep:xhigh" "cloudMid:medium"];
          };
        });
    };
  };
  "render: assertions: every other resolver error (role name, collision, ladder length)" = {
    expected = {
      roleName = ["${at}.models.bad-role: role name must match ^[a-z][A-Za-z0-9]*$"];
      collision = ["programs.piSdlc: alias sdlc-hybrid-fix1 is produced twice: models.fix1, ladder rung 1"];
      ladder = ["${at}.ladder: must have 1..8 entries, got 9"];
    };
    actual = {
      roleName = failedOf (on // {workflows.hybrid.models.bad-role = "localFast:high";});
      collision = failedOf (on // {workflows.hybrid.models.fix1 = "cloudTop:high";});
      ladder = failedOf (on // {workflows.hybrid.ladder = lib.genList (_: "cloudTop:high") 9;});
    };
  };
  "render: assertions: the provider requirement rule names no provider (spec §12)" = {
    expected = {
      missing = ["programs.piSdlc.providerRequirements.local = \"l-ext\": the aliases sdlc-hybrid-cleanup, sdlc-hybrid-finalReview-low, sdlc-hybrid-fix1, sdlc-hybrid-implement, sdlc-hybrid-preReview, sdlc-hybrid-recon route to provider local, so every child of it needs l-ext: add it to programs.piSdlc.childExtensions.base"];
      present = [];
      inResearchOnly = ["programs.piSdlc.providerRequirements.cloud = \"auth-ext\": the aliases sdlc-hybrid-audit, sdlc-hybrid-brief, sdlc-hybrid-design, sdlc-hybrid-finalReview-critical, sdlc-hybrid-finalReview-standard, sdlc-hybrid-fix2, sdlc-hybrid-fix3, sdlc-hybrid-fix4, sdlc-hybrid-guardian, sdlc-hybrid-implementCloud, sdlc-hybrid-plan-critical, sdlc-hybrid-plan-low, sdlc-hybrid-plan-standard, sdlc-hybrid-planReview-critical, sdlc-hybrid-planReview-low, sdlc-hybrid-planReview-standard route to provider cloud, so every child of it needs auth-ext: add it to programs.piSdlc.childExtensions.base"];
      unrouted = [];
    };
    actual = {
      missing = failedOf (on // {providerRequirements.local = "l-ext";});
      present = failedOf (on
        // {
          providerRequirements.cloud = "auth-ext";
          childExtensions.base = ["auth-ext"];
        });
      inResearchOnly = failedOf (on
        // {
          providerRequirements.cloud = "auth-ext";
          childExtensions.research = ["auth-ext"];
        });
      unrouted = failedOf (on // {providerRequirements.other = "x-ext";});
    };
  };
  "render: assertions: gates (role a key of models, 0..8 per tier, unique names, no other step's name)" = {
    expected = {
      unknownRole = [(roleLine "critical" "final2" "finalReview2")];
      ac13 = [];
      nine = ["${at}.reviews.low: 9 gates, at most 8"];
      eight = [];
      none = [];
      duplicate = ["${at}.reviews.low: gate name pre_review occurs more than once (names are unique per tier: they key the evidence and the usage rows)"];
      sameNameOtherTier = [];
      otherStep = sorted [
        "${at}.reviews.low: gate audit is named after step audit, not its own step final_review (their usage rows would merge)"
        "${at}.reviews.low: gate plan is named after step plan, not its own step pre_review (their usage rows would merge)"
      ];
    };
    actual = let
      gates = n: map (i: gate "g${toString i}" "pre_review" "preReview" "first_attempt" 1) (lib.range 1 n);
      lowGates = gs: failedOf (on // {workflows.hybrid.reviews.low = gs;});
    in {
      unknownRole = failedOf (on // {workflows.hybrid.reviews.critical = [preGate finalGate final2Gate];});
      ac13 = failedOf ac13;
      nine = lowGates (gates 9);
      eight = lowGates (gates 8);
      none = lowGates [];
      duplicate = lowGates [preGate preGate];
      sameNameOtherTier = lowGates [preGate];
      otherStep = lowGates [(gate "audit" "final_review" "finalReview" "every_attempt" 1) (gate "plan" "pre_review" "preReview" "first_attempt" 1)];
    };
  };
  "render: assertions: an empty localProviders explains what a cloud-only setup sets" = {
    expected = [localProvidersLine];
    actual = failedOf (on // {localProviders = [];});
  };
  "render: assertions: a home without local slots (every cell and rung on cloud slots, localProviders set) has none" = {
    expected = [];
    actual = failedOf cloudOnly;
  };
  "render: assertions: a provider with a second '/' in its refs is cut at the first (an aggregator's model path)" = {
    expected = ["programs.piSdlc.providerRequirements.agg = \"agg-ext\": the aliases sdlc-hybrid-design, sdlc-hybrid-finalReview-critical, sdlc-hybrid-fix3, sdlc-hybrid-fix4, sdlc-hybrid-guardian route to provider agg, so every child of it needs agg-ext: add it to programs.piSdlc.childExtensions.base"];
    actual = failedOf (on
      // {
        slots = slots // {cloudTop = "agg/vendor/top";};
        providerRequirements.agg = "agg-ext";
      });
  };
  "render: assertions: enable without programs.pi.enable is one message, and the files still render" = {
    expected = {
      failed = ["programs.piSdlc.enable needs programs.pi.enable: pi-setup links the extension registry, and with it pi-sdlc, only when pi is on"];
      withPi = [];
    };
    actual = {
      failed = try (failed (hm.eval {programs.piSdlc = on;}));
      withPi = failedOf on;
    };
  };
  "render: assertions: a gate name that is another step's name and repeated gives each line once" = {
    expected = sorted [
      "${at}.reviews.low: gate name plan occurs more than once (names are unique per tier: they key the evidence and the usage rows)"
      "${at}.reviews.low: gate plan is named after step plan, not its own step pre_review (their usage rows would merge)"
    ];
    actual = failedOf (on // {workflows.hybrid.reviews.low = [(gate "plan" "pre_review" "preReview" "first_attempt" 1) (gate "plan" "pre_review" "preReview" "first_attempt" 1)];});
  };
  # v0.2.0: the build-time mirrors of spec §14.2 (d), (e) and the list bounds no option type holds
  "render: assertions: a gate named guardian, a step since v0.2.0 (M6.4 review F5)" = {
    expected = ["${at}.reviews.low: gate guardian is named after step guardian, not its own step final_review (their usage rows would merge)"];
    actual = failedOf (on // {workflows.hybrid.reviews.low = [(gate "guardian" "final_review" "finalReview" "every_attempt" 1)];});
  };
  "render: assertions: language guides (names unique, a manifest or an extension each; spec §14.2 (d))" = let
    guidesLine = "programs.piSdlc.languages.guides";
    guides = gs: failedOf (on // {languages.guides = gs;});
  in {
    expected = {
      twoNix = ["${guidesLine}: guide name nix occurs more than once (names are unique)"];
      unmatched = ["${guidesLine}.0: guide go has no manifest and no extension, so it applies to no path"];
      manifestOnly = [];
      extensionOnly = [];
      none = [];
      both = sorted [
        "${guidesLine}: guide name go occurs more than once (names are unique)"
        "${guidesLine}.0: guide go has no manifest and no extension, so it applies to no path"
        "${guidesLine}.1: guide go has no manifest and no extension, so it applies to no path"
        "${guidesLine}.2: guide go has no manifest and no extension, so it applies to no path"
      ];
    };
    actual = {
      twoNix = guides [
        {
          name = "nix";
          guide = "/g/nix.md";
          extensions = [".nix"];
        }
        {
          name = "nix";
          guide = "/g/nix2.md";
          manifests = ["flake.nix"];
        }
      ];
      unmatched = guides [
        {
          name = "go";
          guide = "/g/go.md";
        }
      ];
      manifestOnly = guides [
        {
          name = "go";
          guide = "/g/go.md";
          manifests = ["go.mod"];
        }
      ];
      extensionOnly = guides [
        {
          name = "go";
          guide = "/g/go.md";
          extensions = [".go"];
        }
      ];
      none = guides [];
      both = guides (lib.genList (_: {
          name = "go";
          guide = "/g/go.md";
        })
        3);
    };
  };
  "render: assertions: scoring rules (AC-13)" = let
    p = "${at}.scoring";
    sc = v: failedOf (on // {workflows.hybrid.scoring = v;});
    named = map (name: {
      inherit name;
      cmd = "scan";
    });
  in {
    expected = {
      thresholds = ["${p}.thresholds: critical 6 is not above standard 6"];
      fanIn = ["${p}.fanIn: level2 4 is below level1 5"];
      veto = ["${p}.veto: kind auth_security_trust occurs more than once"];
      weight = ["${p}.weights.high_fan_in: level2 1 is below level1 2"];
      cap = ["${p}: thinTestsCap 6 is not below thresholds.critical 6"];
      pair = ["${p}.weights: two level-1 signals reach the critical threshold: auth_security_trust (2) + schema_serialization_migration (2) ≥ 4"];
      docs = ["${p}.docExtensions: 33 extensions, at most 32"];
      commands = ["${p}.commands: 9 commands, at most 8"];
      commandNames = ["${p}.commands: command name a occurs more than once (names are unique)"];
    };
    actual = {
      thresholds = sc {
        thresholds = {
          standard = 6;
          critical = 6;
        };
      };
      fanIn = sc {
        fanIn = {
          level1 = 5;
          level2 = 4;
        };
      };
      veto = sc {veto = ["auth_security_trust" "auth_security_trust"];};
      weight = sc {
        weights.high_fan_in = {
          level1 = 2;
          level2 = 1;
        };
      };
      cap = sc {
        thresholds = {
          standard = 2;
          critical = 6;
        };
        thinTestsCap = 6;
      };
      pair = sc {
        thresholds = {
          standard = 2;
          critical = 4;
        };
      };
      docs = sc {docExtensions = lib.genList (i: ".e${toString i}") 33;};
      commands = sc {commands = named (lib.genList (i: "c${toString i}") 9);};
      commandNames = sc {commands = named ["a" "b" "a" "a"];};
    };
  };
  "render: assertions: concurrency, both lanes together at most 16" = let
    conc = l: c: failedOf (on // {workflows.hybrid.concurrency = lanes l c;});
  in {
    expected = {
      at16 = [];
      at17 = ["${at}.concurrency: local 10 + cloud 7 = 17 agents, at most 16"];
      both16 = ["${at}.concurrency: local 16 + cloud 16 = 32 agents, at most 16"];
    };
    actual = {
      at16 = conc 13 3;
      at17 = conc 10 7;
      both16 = conc 16 16;
    };
  };
  "render: assertions: review markers (0..64 each)" = let
    markers = n: lib.genList (i: "m${toString i}") n;
  in {
    expected = {
      hygiene = ["programs.piSdlc.review.hygieneMarkers: 65 markers, at most 64"];
      skip = ["programs.piSdlc.review.skipMarkers: 65 markers, at most 64"];
      both64 = [];
      none = [];
    };
    actual = {
      hygiene = failedOf (on // {review.hygieneMarkers = markers 65;});
      skip = failedOf (on // {review.skipMarkers = markers 65;});
      both64 = failedOf (on
        // {
          review = {
            hygieneMarkers = markers 64;
            skipMarkers = markers 64;
          };
        });
      none = failedOf (on
        // {
          review = {
            hygieneMarkers = [];
            skipMarkers = [];
          };
        });
    };
  };
}

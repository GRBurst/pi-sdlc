# Option cases of `programs.piSdlc` (spec §13, §14.1; plan M3.3), `{expected; actual}` like the
# resolver cases: the options exist with the §4/§5.3/§6/§14.1 defaults; `models` and `steps` are
# declared per fixed role and per step, so that one more role or one step's skills keep the other
# defaults; the bounds are parseConfig's; unknown and removed options are rejected. The model and
# ladder defaults are module-eval.nix's literal tables, the single oracle of both case sets.
# A value that throws reads as "<eval error>", a missing option as "<missing>": a red case
# reports instead of aborting the check.
{
  lib,
  hm,
  slots,
  defaultModels,
  defaultLadder,
  defaultAliases,
}: let
  tiers = ["low" "standard" "critical"];
  all = v: lib.genAttrs tiers (_: v);
  tm = low: standard: critical: {inherit low standard critical;};
  stepNames = ["recon" "design" "brief" "plan" "plan_review" "implement" "fix" "pre_review" "final_review" "audit" "cleanup"];

  try = v: let
    r = builtins.tryEval (builtins.deepSeq v v);
  in
    if r.success
    then r.value
    else "<eval error>";
  evaluates = v: (builtins.tryEval (builtins.deepSeq v true)).success;

  # programs.piSdlc.<path> of a config
  get = path: lib.attrByPath (["programs" "piSdlc"] ++ path) "<missing>";
  cfgOf = settings: hm.eval {programs.piSdlc = settings;};
  # the value at <path> of an evaluation with these settings
  valueOf = path: settings: try (get path (cfgOf settings));
  # whether an evaluation with these settings succeeds, read at <path> (the value nearest the defect)
  accepts = path: settings: evaluates (get path (cfgOf settings));
  def = hm.eval {};
  defOf = path: try (get path def);

  # the option declared at programs.piSdlc.<path>, and whether its type accepts v
  opts = hm.options {};
  optionAt = path: lib.attrByPath (["programs" "piSdlc"] ++ path) null opts;
  typeAccepts = path: v: let
    o = optionAt path;
  in
    if o == null || !(o ? type)
    then "<missing>"
    else o.type.check v;
  boundCase = path: v: ok: {
    name = "${lib.concatStringsSep "." path} = ${builtins.toJSON v}";
    expected = ok;
    actual = typeAccepts path v;
  };
  bounds = cs: {
    expected = builtins.listToAttrs (map (c: lib.nameValuePair c.name c.expected) cs);
    actual = builtins.listToAttrs (map (c: lib.nameValuePair c.name c.actual) cs);
  };

  # a role's string cell is its cell at every tier; a list ladder is every tier's ladder
  normModels = ms:
    if builtins.isAttrs ms
    then
      lib.mapAttrs (_: v:
        if builtins.isString v
        then all v
        else v)
      ms
    else ms;
  normLadder = l:
    if builtins.isList l
    then all l
    else l;
  modelsPath = ["workflows" "hybrid" "models"];
  modelsWith = models: valueOf modelsPath {workflows.hybrid.models = models;};
  tableOf = settings: valueOf ["aliasTable"] settings;

  # a package that is never built: only its path is read
  fixturePkg = derivation {
    name = "pi-sdlc-fixture";
    system = "x86_64-linux";
    builder = "/bin/sh";
  };
  stepDefaults = pkg:
    lib.genAttrs stepNames (s: {
      instructions = "${pkg}/steps/${s}.md";
      skills = [];
      contextFiles = ["project" "cwd"];
    });

  gate = name: step: role: when: sample: {inherit name step role when sample;};
  preGate = gate "pre_review" "pre_review" "preReview" "first_attempt" 1;
  finalGate = gate "final_review" "final_review" "finalReview" "every_attempt" 1;
  auditGate = gate "audit" "audit" "audit" "every_attempt" 0.125;
  final2Gate = gate "final2" "final_review" "finalReview2" "every_attempt" 1;
  reviewsPath = ["workflows" "hybrid" "reviews"];
  # one gate at low, the default final gate with these fields changed
  gateAccepts = fields: accepts (reviewsPath ++ ["low"]) {workflows.hybrid.reviews.low = [(finalGate // fields)];};

  uniform = r: all "sdlc-hybrid-${r}";
  perTier = r: {
    low = "sdlc-hybrid-${r}-low";
    standard = "sdlc-hybrid-${r}-standard";
    critical = "sdlc-hybrid-${r}-critical";
  };

  # the description of the declared role option models.<role>
  roleDescription = role: let
    o = optionAt modelsPath;
  in
    if o == null
    then "<missing>"
    else ((o.type.getSubOptions modelsPath).${role} or {description = "<missing>";}).description;
  # infix test without a regex (AGENTS.md); `what` is non-empty
  mentions = what: text: builtins.isString text && builtins.replaceStrings [what] [""] text != text;
in {
  "options: models defaults are the literal table (the 11 fixed roles)" = {
    expected = defaultModels;
    actual = normModels (defOf modelsPath);
  };
  "options: ladder default is the literal table" = {
    expected = defaultLadder;
    actual = normLadder (defOf ["workflows" "hybrid" "ladder"]);
  };
  "options: the defaults over the fixture slots give the 21 aliases" = {
    expected = defaultAliases;
    actual = valueOf ["aliases"] {inherit slots;};
  };
  "options: the internal alias table over the fixture slots" = {
    expected = {
      aliases = defaultAliases;
      errors = [];
      roleAliases = {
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
      };
      ladderAliases = all ["sdlc-hybrid-fix1" "sdlc-hybrid-fix2" "sdlc-hybrid-fix3" "sdlc-hybrid-fix4"];
    };
    actual = tableOf {inherit slots;};
  };
  # spec §13: "with the defaults all four"; the messages M3.4's slot assertion reports
  "options: bare defaults (no slots): the resolver names all four slots and their cells" = {
    expected = [
      "slots.cloudMid: is not set (cells: models.audit, models.brief, models.finalReview.standard, models.implementCloud, models.plan.low, models.plan.standard, models.plan.critical, models.planReview.low, models.planReview.standard, models.planReview.critical, ladder[2])"
      "slots.cloudTop: is not set (cells: models.design, models.finalReview.critical, ladder[3], ladder[4])"
      "slots.localDeep: is not set (cells: models.finalReview.low, ladder[1])"
      "slots.localFast: is not set (cells: models.cleanup, models.implement, models.preReview, models.recon)"
    ];
    actual = (tableOf {}).errors or "<missing>";
  };
  "options: the defaults of every other key (spec §14.1, §13)" = {
    expected = {
      enable = false;
      extensionLinkDir = "extensions";
      # read-only, defined whatever `enable` (review note 5: literal, the fixture home /home/u)
      pewPackageEntry = {
        source = "/home/u/.pi/agent/pi-sdlc/pi-extensible-workflows";
        extensions = ["-dist/starter/index.js" "-dist/subagents/index.js" "-dist/trajectory/index.js"];
        prompts = [];
        skills = [];
      };
      pewSupersededEntries = [];
      slots = {
        localFast = null;
        localDeep = null;
        cloudMid = null;
        cloudTop = null;
      };
      localProviders = [];
      aliases = {};
      localHealthUrl = null;
      maxSlices = 8;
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
      };
      review = {
        chunkLines = 150;
        testPathMarkers = ["test/" "tests/" "__tests__/" ".test." ".spec." "_test."];
        testKeep = ["assert" "expect(" "test(" "it(" "describe(" "def test" "func Test" "#[test]"];
      };
      budget.implementTurns = 40;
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
      workflows.hybrid = {
        reviews = {
          low = [preGate finalGate auditGate];
          standard = [preGate finalGate];
          critical = [preGate finalGate];
        };
        localRetryCap = 2;
        planReviewRounds = 2;
        askRaiseToCritical = true;
        finalizeCleanup = true;
      };
    };
    actual = try (let
      c = lib.attrByPath ["programs" "piSdlc"] {} def;
      w = c.workflows or {};
    in
      removeAttrs c ["package" "pew" "steps" "aliasTable"]
      // {workflows = w // {hybrid = removeAttrs (w.hybrid or {}) ["models" "ladder"];};});
  };

  # models: declared fixed roles plus a freeform part (plan m5)
  "options: an extra role keeps the 11 fixed-role defaults" = {
    expected = defaultModels // {finalReview2 = tm "localDeep:xhigh" "cloudMid:medium" "cloudTop:high";};
    actual = normModels (modelsWith {finalReview2 = tm "localDeep:xhigh" "cloudMid:medium" "cloudTop:high";});
  };
  "options: an extra role adds its 3 aliases" = {
    expected = 24;
    actual = let
      a = valueOf ["aliases"] {
        inherit slots;
        workflows.hybrid.models.finalReview2 = tm "localDeep:xhigh" "cloudMid:medium" "cloudTop:high";
      };
    in
      if builtins.isAttrs a
      then builtins.length (builtins.attrNames a)
      else a;
  };
  "options: one fixed role given keeps the others" = {
    expected = defaultModels // {recon = all "localDeep:high";};
    actual = normModels (modelsWith {recon = "localDeep:high";});
  };
  "options: a partial tier map is a resolver error, not an eval error" = {
    expected = ["models.recon.standard: missing tier" "models.recon.critical: missing tier"];
    actual =
      (tableOf {
        inherit slots;
        workflows.hybrid.models.recon.low = "localFast:high";
      }).errors
      or "<missing>";
  };
  "options: a cell that is neither a string nor a tier map is rejected" = {
    expected = {
      number = false;
      list = false;
      tierMapNumber = false;
      fixedTierMapNumber = false;
      control = true;
    };
    actual = {
      number = accepts modelsPath {workflows.hybrid.models.recon = 5;};
      list = accepts modelsPath {workflows.hybrid.models.finalReview2 = ["localFast:high"];};
      tierMapNumber = accepts modelsPath {workflows.hybrid.models.finalReview2 = tm 5 "localFast:high" "localFast:high";};
      fixedTierMapNumber = accepts modelsPath {workflows.hybrid.models.recon = tm "localFast:high" 5 "localFast:high";};
      control = accepts modelsPath {workflows.hybrid.models.finalReview2 = "localFast:high";};
    };
  };
  "options: recon and design say their low cells are never read (spec §5.1)" = {
    expected = {
      recon = true;
      design = true;
    };
    actual = {
      recon = mentions "never read" (roleDescription "recon");
      design = mentions "never read" (roleDescription "design");
    };
  };
  "options: a per-tier ladder is taken as given" = {
    expected = tm ["localDeep:xhigh"] ["cloudMid:medium"] ["cloudTop:high" "cloudTop:xhigh"];
    actual = valueOf ["workflows" "hybrid" "ladder"] {workflows.hybrid.ladder = tm ["localDeep:xhigh"] ["cloudMid:medium"] ["cloudTop:high" "cloudTop:xhigh"];};
  };
  "options: a ladder that is neither a list nor a tier map is rejected" = {
    expected = {
      string = false;
      listNumber = false;
      tierMapString = false;
      tierMapNumber = false;
      control = true;
    };
    actual = {
      string = accepts ["workflows" "hybrid" "ladder"] {workflows.hybrid.ladder = "cloudTop:high";};
      listNumber = accepts ["workflows" "hybrid" "ladder"] {workflows.hybrid.ladder = [5];};
      tierMapString = accepts ["workflows" "hybrid" "ladder"] {workflows.hybrid.ladder = tm "cloudTop:high" ["cloudTop:high"] ["cloudTop:high"];};
      tierMapNumber = accepts ["workflows" "hybrid" "ladder"] {workflows.hybrid.ladder = tm ["cloudTop:high"] [5] ["cloudTop:high"];};
      control = accepts ["workflows" "hybrid" "ladder"] {workflows.hybrid.ladder = ["cloudTop:high"];};
    };
  };
  # review M1: the table reads the user's ladder, not the default one
  "options: a ladder override reaches the alias table (one rung, no fix2..4)" = {
    expected = {
      ladderAliases = all ["sdlc-hybrid-fix1"];
      rungs = {"sdlc-hybrid-fix1" = "cloud/top:high";};
      count = 18;
    };
    actual = let
      settings = {
        inherit slots;
        workflows.hybrid.ladder = ["cloudTop:high"];
      };
      t = tableOf settings;
      a = valueOf ["aliases"] settings;
    in
      if builtins.isAttrs t && builtins.isAttrs a
      then {
        ladderAliases = t.ladderAliases or "<missing>";
        rungs = lib.filterAttrs (n: _: lib.hasPrefix "sdlc-hybrid-fix" n) a;
        count = builtins.length (builtins.attrNames a);
      }
      else {inherit t a;};
  };

  # steps: declared per step
  "options: step defaults: the package's steps/<s>.md, no skills, project and cwd" = {
    expected = stepDefaults fixturePkg;
    actual = valueOf ["steps"] {package = fixturePkg;};
  };
  "options: one step's skills keep the other step defaults" = {
    expected = let
      d = stepDefaults fixturePkg;
    in
      d // {brief = d.brief // {skills = ["overview"];};};
    actual = valueOf ["steps"] {
      package = fixturePkg;
      steps.brief.skills = ["overview"];
    };
  };
  "options: the default package's step files" = {
    expected = try (map (s: "${get ["package"] def}/steps/${s}.md") stepNames);
    actual = try (map (s: get ["steps" s "instructions"] def) stepNames);
  };
  "options: every step's instructions file ships in the package source" = {
    expected = map (_: true) stepNames;
    actual = map (s: builtins.pathExists ../packages/pi-sdlc/steps/${s + ".md"}) stepNames;
  };
  "options: an unknown step is rejected" = {
    expected = {
      unknown = false;
      control = true;
    };
    actual = {
      unknown = accepts ["steps"] {steps.review.skills = [];};
      control = accepts ["steps"] {steps.recon.skills = [];};
    };
  };

  # slots and localProviders (D16)
  "options: localProviders are the local slots' providers (null-safe)" = {
    expected = {
      fixture = ["local"];
      two = ["a" "b"];
      fastUnset = ["b"];
      cloudNotLocal = ["a"];
      given = ["p"];
      secondSlash = ["a"];
    };
    actual = {
      fixture = valueOf ["localProviders"] {inherit slots;};
      two = valueOf ["localProviders"] {
        slots.localFast = "a/x";
        slots.localDeep = "b/y";
      };
      fastUnset = valueOf ["localProviders"] {slots.localDeep = "b/y";};
      cloudNotLocal = valueOf ["localProviders"] {
        slots.localFast = "a/x";
        slots.cloudMid = "c/m";
        slots.cloudTop = "c/t";
      };
      given = valueOf ["localProviders"] {
        inherit slots;
        localProviders = ["p"];
      };
      # the provider ends at the first "/" (config.ts providerRule)
      secondSlash = valueOf ["localProviders"] {slots.localFast = "a/org/m";};
    };
  };
  "options: an unknown slot is rejected" = {
    expected = {
      unknown = false;
      control = true;
    };
    actual = {
      unknown = accepts ["slots"] {slots.localMid = "x/y";};
      control = accepts ["slots"] {slots.localFast = "x/y";};
    };
  };

  # reviews: a list of gates per tier (D21)
  "options: a gate at critical keeps low and standard; sample = 1 evaluates" = {
    expected = {
      low = [preGate finalGate auditGate];
      standard = [preGate finalGate];
      critical = [preGate finalGate final2Gate];
    };
    actual = valueOf reviewsPath {workflows.hybrid.reviews.critical = [preGate finalGate final2Gate];};
  };
  "options: gate fields are bounded" = {
    expected = {
      sample0 = true;
      sampleHalf = true;
      sample1 = true;
      sampleAbove1 = false;
      sampleBelow0 = false;
      stepNotAGateStep = false;
      whenUnknown = false;
      nameUpperCase = false;
      nameCamelCase = false;
      nameSnakeCase = true;
      roleEmpty = false;
      unknownField = false;
      missingWhen = false;
      missingSample = false;
    };
    actual = {
      sample0 = gateAccepts {sample = 0;};
      sampleHalf = gateAccepts {sample = 0.5;};
      sample1 = gateAccepts {sample = 1;};
      sampleAbove1 = gateAccepts {sample = 1.5;};
      sampleBelow0 = gateAccepts {sample = -0.1;};
      stepNotAGateStep = gateAccepts {step = "plan";};
      whenUnknown = gateAccepts {when = "always";};
      nameUpperCase = gateAccepts {name = "Final";};
      # a role-style name is the realistic mistake
      nameCamelCase = gateAccepts {name = "finalReview2";};
      nameSnakeCase = gateAccepts {name = "final_review_2";};
      roleEmpty = gateAccepts {role = "";};
      unknownField = gateAccepts {rate = 1;};
      missingWhen = accepts (reviewsPath ++ ["low"]) {workflows.hybrid.reviews.low = [(removeAttrs finalGate ["when"])];};
      missingSample = accepts (reviewsPath ++ ["low"]) {workflows.hybrid.reviews.low = [(removeAttrs finalGate ["sample"])];};
    };
  };

  # unknown and removed options (revision 5: auditRate, authExtension)
  "options: removed and unknown options are rejected" = {
    expected = {
      auditRate = false;
      hybridAuditRate = false;
      authExtension = false;
      control = 9;
    };
    actual = {
      auditRate = accepts ["maxSlices"] {auditRate = 0.5;};
      hybridAuditRate = accepts ["workflows" "hybrid" "localRetryCap"] {workflows.hybrid.auditRate = 0.5;};
      authExtension = accepts ["maxSlices"] {authExtension = "auth-ext";};
      control = valueOf ["maxSlices"] {maxSlices = 9;};
    };
  };
  "options: aliases and the alias table are read-only, the table internal" = {
    expected = {
      aliasesReadOnly = true;
      tableReadOnly = true;
      tableInternal = true;
      setAliases = false;
      setTable = false;
    };
    actual = {
      aliasesReadOnly = (optionAt ["aliases"]).readOnly or "<missing>";
      tableReadOnly = (optionAt ["aliasTable"]).readOnly or "<missing>";
      tableInternal = (optionAt ["aliasTable"]).internal or "<missing>";
      setAliases = accepts ["aliases"] {aliases.x = "a/b:low";};
      setTable = accepts ["aliasTable"] {aliasTable = {};};
    };
  };

  # the bounds of parseConfig (packages/pi-sdlc/src/core/config.ts), on the option types
  "options: scalar bounds are parseConfig's" = bounds [
    (boundCase ["workflows" "hybrid" "localRetryCap"] 0 false)
    (boundCase ["workflows" "hybrid" "localRetryCap"] 1 true)
    (boundCase ["workflows" "hybrid" "localRetryCap"] 8 true)
    (boundCase ["workflows" "hybrid" "localRetryCap"] 9 false)
    (boundCase ["workflows" "hybrid" "localRetryCap"] 2.0 false)
    (boundCase ["workflows" "hybrid" "planReviewRounds"] 0 false)
    (boundCase ["workflows" "hybrid" "planReviewRounds"] 5 true)
    (boundCase ["workflows" "hybrid" "planReviewRounds"] 6 false)
    (boundCase ["workflows" "hybrid" "askRaiseToCritical"] "yes" false)
    (boundCase ["workflows" "hybrid" "finalizeCleanup"] false true)
    (boundCase ["maxSlices"] 0 false)
    (boundCase ["maxSlices"] 1 true)
    (boundCase ["maxSlices"] 50 true)
    (boundCase ["maxSlices"] 51 false)
    (boundCase ["slices" "maxFiles"] 0 false)
    (boundCase ["slices" "maxFiles"] 1 true)
    (boundCase ["slices" "maxImplLines"] 0 false)
    (boundCase ["slices" "maxImplLines"] 1 true)
    (boundCase ["slices" "mechanicalFactor"] 0.5 false)
    (boundCase ["slices" "mechanicalFactor"] 1 true)
    (boundCase ["slices" "mechanicalFactor"] 2.5 true)
    (boundCase ["slices" "onExceed"] "warn" true)
    (boundCase ["slices" "onExceed"] "reject" true)
    (boundCase ["slices" "onExceed"] "ignore" false)
    (boundCase ["review" "chunkLines"] 19 false)
    (boundCase ["review" "chunkLines"] 20 true)
    (boundCase ["budget" "implementTurns"] 0 false)
    (boundCase ["budget" "implementTurns"] 1 true)
    (boundCase ["timeouts" "agentMs"] 0 false)
    (boundCase ["timeouts" "agentMs"] 2147483647 true)
    (boundCase ["timeouts" "agentMs"] 2147483648 false)
    (boundCase ["timeouts" "implementMs"] 0 false)
    (boundCase ["timeouts" "implementMs"] 2147483647 true)
    (boundCase ["timeouts" "implementMs"] 2147483648 false)
    (boundCase ["timeouts" "checkMs"] 0 false)
    (boundCase ["timeouts" "checkMs"] 2147453647 true)
    (boundCase ["timeouts" "checkMs"] 2147453648 false)
    (boundCase ["featureBranchPrefix"] "sdlc/" true)
    (boundCase ["featureBranchPrefix"] "a/b-c_d/" true)
    (boundCase ["featureBranchPrefix"] "Sdlc/" false)
    (boundCase ["featureBranchPrefix"] "sdlc" false)
    (boundCase ["featureBranchPrefix"] "sdlc//" false)
    (boundCase ["featureBranchPrefix"] "/sdlc/" false)
    (boundCase ["artifacts" "commit"] true true)
    (boundCase ["artifacts" "dir"] "docs/sdlc" true)
    (boundCase ["artifacts" "dir"] "..docs/x" true)
    (boundCase ["artifacts" "dir"] "/docs" false)
    (boundCase ["artifacts" "dir"] "" false)
    (boundCase ["artifacts" "dir"] "a/../b" false)
    (boundCase ["artifacts" "dir"] "./docs" false)
    (boundCase ["artifacts" "dir"] "docs/." false)
    (boundCase ["artifacts" "archiveDir"] null true)
    (boundCase ["artifacts" "archiveDir"] "/archive" true)
    (boundCase ["artifacts" "archiveDir"] "archive" false)
    (boundCase ["slots" "localFast"] null true)
    (boundCase ["slots" "localFast"] "local/fast" true)
  ];
  # review M3: config.ts's ^https?:\/\/[^\s/:][^\s/]*\/\S*$ (a host and a path); config-parse runs both on these
  "options: localHealthUrl is a full http(s) URL with a host and a path" = bounds [
    (boundCase ["localHealthUrl"] null true)
    (boundCase ["localHealthUrl"] "http://localhost:8080/health" true)
    (boundCase ["localHealthUrl"] "https://h/" true)
    (boundCase ["localHealthUrl"] "http://h:8080/a/b?c=d" true)
    (boundCase ["localHealthUrl"] "http://localhost:8080" false)
    (boundCase ["localHealthUrl"] "host" false)
    (boundCase ["localHealthUrl"] "http://:80/x" false)
    (boundCase ["localHealthUrl"] "http:///x" false)
    (boundCase ["localHealthUrl"] "ftp://h/x" false)
    (boundCase ["localHealthUrl"] "http://h/a b" false)
    (boundCase ["localHealthUrl"] "http://h/x\n" false)
    (boundCase ["localHealthUrl"] "HTTP://h/x" false)
    (boundCase ["localHealthUrl"] "" false)
  ];
  # review L2: the selector <home>/<agentDir>/<extensionLinkDir>/<name>/** must stay one directory under the link dir
  "options: install names and the link dir cannot widen or leave the selector" = {
    expected = {
      linkDir = true;
      linkDirNested = true;
      linkDirAbsolute = false;
      linkDirEmpty = false;
      linkDirDotDot = false;
      linkDirGlob = false;
      baseGlob = false;
      baseSlash = false;
      baseDotDot = false;
      baseNegated = false;
      baseDot = false;
      baseName = true;
      researchGlob = false;
      requirementGlob = false;
      requirementSlash = false;
      requirementName = true;
      requirementEmptyProvider = false;
    };
    actual = {
      linkDir = accepts ["extensionLinkDir"] {extensionLinkDir = "extensions";};
      linkDirNested = accepts ["extensionLinkDir"] {extensionLinkDir = "pi/extensions";};
      linkDirAbsolute = accepts ["extensionLinkDir"] {extensionLinkDir = "/abs";};
      linkDirEmpty = accepts ["extensionLinkDir"] {extensionLinkDir = "";};
      linkDirDotDot = accepts ["extensionLinkDir"] {extensionLinkDir = "a/../b";};
      linkDirGlob = accepts ["extensionLinkDir"] {extensionLinkDir = "ext/*";};
      baseGlob = accepts ["childExtensions"] {childExtensions.base = ["*"];};
      baseSlash = accepts ["childExtensions"] {childExtensions.base = ["a/b"];};
      baseDotDot = accepts ["childExtensions"] {childExtensions.base = ["../x"];};
      baseNegated = accepts ["childExtensions"] {childExtensions.base = ["!x"];};
      baseDot = accepts ["childExtensions"] {childExtensions.base = [".."];};
      baseName = accepts ["childExtensions"] {childExtensions.base = ["ext_2.v-1"];};
      researchGlob = accepts ["childExtensions"] {childExtensions.research = ["search*"];};
      requirementGlob = accepts ["providerRequirements"] {providerRequirements.cloud = "*";};
      requirementSlash = accepts ["providerRequirements"] {providerRequirements.cloud = "a/b";};
      requirementName = accepts ["providerRequirements"] {providerRequirements.cloud = "auth-ext";};
      requirementEmptyProvider = accepts ["providerRequirements"] {providerRequirements."" = "auth-ext";};
    };
  };
  "options: list entries are bounded" = {
    expected = {
      gitDotDirsRelative = false;
      gitDotDirsAbsolute = true;
      contextFilesUnknown = false;
      contextFilesAll = true;
      skillEmpty = false;
      instructionsRelative = false;
      instructionsAbsolute = true;
      testKeepEmpty = false;
      researchEmpty = false;
      childExtensionEmpty = false;
      childExtensionName = true;
      requirementEmpty = false;
      requirementName = true;
      localProvidersEmptyName = false;
      markerEmpty = false;
    };
    actual = {
      gitDotDirsRelative = accepts ["gitDotDirs"] {gitDotDirs = ["dots"];};
      gitDotDirsAbsolute = accepts ["gitDotDirs"] {gitDotDirs = ["/dots"];};
      contextFilesUnknown = accepts ["steps" "recon"] {steps.recon.contextFiles = ["home"];};
      contextFilesAll = accepts ["steps" "recon"] {steps.recon.contextFiles = ["global" "project" "cwd"];};
      skillEmpty = accepts ["steps" "recon"] {steps.recon.skills = [""];};
      instructionsRelative = accepts ["steps" "recon"] {steps.recon.instructions = "recon.md";};
      instructionsAbsolute = accepts ["steps" "recon"] {steps.recon.instructions = "/x/recon.md";};
      testKeepEmpty = accepts ["review"] {review.testKeep = [""];};
      researchEmpty = accepts ["childExtensions"] {childExtensions.research = [""];};
      childExtensionEmpty = accepts ["childExtensions"] {childExtensions.base = [""];};
      childExtensionName = accepts ["childExtensions"] {childExtensions.research = ["search-ext"];};
      requirementEmpty = accepts ["providerRequirements"] {providerRequirements.cloud = "";};
      requirementName = accepts ["providerRequirements"] {providerRequirements.cloud = "auth-ext";};
      localProvidersEmptyName = accepts ["localProviders"] {localProviders = [""];};
      markerEmpty = accepts ["review"] {review.testPathMarkers = [""];};
    };
  };
}

# `programs.piSdlc` (spec §13, §14.1): pi-sdlc's options. They mirror the keys of
# `<agentDir>/pi-sdlc/config.json` one to one, with the defaults of spec §4, §5.3, §6 and §14.1
# and the bounds of parseConfig (packages/pi-sdlc/src/core/config.ts), plus the slots, the
# packages and the extension link dir. Cells name a slot and a thinking level ("localFast:high")
# or a physical ref ("provider/model:thinking"); lib/models.nix resolves them into the alias
# table, read-only as `aliases`. `models` and `steps` are declared per fixed role and per step,
# so that one more role or one step's key keeps the other defaults (an attrsOf with a default
# attrset would be replaced whole). When enabled, it registers the extension in pi-setup's
# registry and writes exactly three files under `programs.pi.agentDir` (config.json, the link to
# pew's package root, pew's settings); the assertions mirror what parseConfig would reject at run
# time. `pewPackageEntry` and `pewSupersededEntries` are defined either way, for a host layer's
# settings ops: this module never writes pi's settings.
{
  config,
  lib,
  pkgs,
  ...
}: let
  inherit (lib) mkOption types literalExpression;
  cfg = config.programs.piSdlc;
  hybrid = cfg.workflows.hybrid;
  resolver = import ./lib/models.nix {inherit lib;};
  jsonType = (pkgs.formats.json {}).type;

  tiers = ["low" "standard" "critical"];
  stepNames = ["recon" "design" "brief" "plan" "plan_review" "implement" "fix" "pre_review" "final_review" "audit" "cleanup"];
  tierMap = low: standard: critical: {inherit low standard critical;};
  # parseConfig's timer bounds: setTimeout's maximum, less the grace pew adds to a check (spec §5.5)
  maxTimerMs = 2147483647;
  checkGraceMs = 30000;

  intAtLeast = n:
    types.addCheck types.int (x: x >= n)
    // {
      name = "intAtLeast";
      description = "integer at least ${toString n}";
    };
  numberAtLeast = n:
    types.addCheck types.number (x: x >= n)
    // {
      name = "numberAtLeast";
      description = "number at least ${toString n}";
    };
  absolute = types.strMatching "/.*";
  relative =
    types.addCheck types.str (s: s != "" && !lib.hasPrefix "/" s && !builtins.any (x: x == "." || x == "..") (lib.splitString "/" s))
    // {
      name = "relativePath";
      description = "relative path without . or .. segments";
    };
  # An extension's install name: one directory under the link dir, so that the selector
  # <linkDir>/<name>/** matches that extension only (no glob, no "/", no leading "." or "!").
  installNameRe = "[A-Za-z0-9][A-Za-z0-9._-]*";
  installName = types.strMatching installNameRe;
  # pi's agent dir to the link dir: install-name-shaped segments (relative, no . or .., no glob)
  linkDirType = types.strMatching "${installNameRe}(/${installNameRe})*";

  # A tier map is taken as given: a missing or unknown tier is an error of the resolver
  # (`aliasTable.errors`, reported by an assertion), not an evaluation error.
  cellType = types.either types.str (types.attrsOf types.str);
  ladderType = types.either (types.listOf types.str) (types.attrsOf (types.listOf types.str));
  cellText = ''a cell "<slot>:<thinking>" or "provider/model:thinking" for every tier, or an attrset of all three tiers low, standard, critical (it replaces the role's default whole)'';
  role = default: used:
    mkOption {
      type = cellType;
      inherit default;
      description = "The model of ${used}: ${cellText}.";
    };
  notAtLow = "Read at max(standard, --tier): its low cell is never read";

  gateType = types.submodule {
    options = {
      name = mkOption {
        type = types.strMatching "[a-z][a-z0-9_]*";
        description = "The gate's label and evidence key: unique per tier, equal to no step other than its own `step`.";
      };
      step = mkOption {
        type = types.enum ["pre_review" "final_review" "audit"];
        description = "The review step it runs (instructions, skills, tools, prompt, schema, retries).";
      };
      role = mkOption {
        type = types.nonEmptyStr;
        description = "The role whose model reviews: a key of `workflows.hybrid.models`.";
      };
      when = mkOption {
        type = types.enum ["first_attempt" "every_attempt"];
        description = "At a slice's first attempt only, or at every attempt.";
      };
      sample = mkOption {
        type = types.numbers.between 0 1;
        description = "The share of slices it reviews, sampled per slice and gate; 1 = always.";
      };
    };
  };
  gate = name: step: role: when: sample: {inherit name step role when sample;};
  preGate = gate "pre_review" "pre_review" "preReview" "first_attempt" 1;
  finalGate = gate "final_review" "final_review" "finalReview" "every_attempt" 1;
  auditGate = gate "audit" "audit" "audit" "every_attempt" 0.125;
  defaultGates = {
    low = [preGate finalGate auditGate];
    standard = [preGate finalGate];
    critical = [preGate finalGate];
  };

  stepOption = s:
    mkOption {
      type = types.submodule {
        options = {
          instructions = mkOption {
            type = types.path;
            default = "${cfg.package}/steps/${s}.md";
            defaultText = literalExpression ''"''${config.programs.piSdlc.package}/steps/${s}.md"'';
            description = "The step's instructions, appended to its agent's system prompt (an absolute path).";
          };
          skills = mkOption {
            type = types.listOf types.nonEmptyStr;
            default = [];
            description = "The skills the step's agent loads, by name (after \"!*\").";
          };
          contextFiles = mkOption {
            type = types.listOf (types.enum ["global" "project" "cwd"]);
            default = ["project" "cwd"];
            description = "The AGENTS.md scopes the step's agent loads (not the run's starting context).";
          };
        };
      };
      default = {};
      description = "Step ${s}: its instructions, skills and AGENTS.md scopes.";
    };

  slot = what:
    mkOption {
      type = types.nullOr types.str;
      default = null;
      description = "The ${what} model, \"provider/model\" without a thinking level; required by the cells that name it.";
    };

  # the provider of a "provider/model" slot; nothing for an unset or malformed one
  providerOf = v: let
    m =
      if builtins.isString v
      then builtins.match "([^/]+)/.*" v
      else null;
  in
    if m == null
    then []
    else m;

  # Rendering (spec §12, §13, §14.1): files under pi's agent dir, relative to the home.
  homeDir = config.home.homeDirectory;
  agentDir = lib.removeSuffix "/" config.programs.pi.agentDir;
  pewLink = "${agentDir}/pi-sdlc/pi-extensible-workflows";
  # an install name as the realpath-prefixed selector of its link (spec §12)
  selector = name: "${homeDir}/${agentDir}/${cfg.extensionLinkDir}/${name}/**";
  table = cfg.aliasTable;
  # <agentDir>/pi-sdlc/config.json: the config names aliases, its `aliases` give the physical refs
  configDocument = {
    version = 1;
    inherit (table) aliases;
    inherit (cfg) localProviders maxSlices localHealthUrl gitDotDirs featureBranchPrefix artifacts slices review budget timeouts;
    workflows.hybrid = {
      models = table.roleAliases;
      ladder = table.ladderAliases;
      inherit (hybrid) reviews localRetryCap planReviewRounds askRaiseToCritical finalizeCleanup;
    };
    # a path value is copied into the store by toJSON, as by interpolation
    inherit (cfg) steps;
    childExtensions = lib.mapAttrs (_: map selector) cfg.childExtensions;
    providerRequirements = lib.mapAttrs (_: selector) cfg.providerRequirements;
  };

  # The assertions when `enable` (spec §12, §13 [5.20]): one message per problem. The build-time
  # mirrors of the parseConfig rules that no option type can hold, so that no home renders a
  # config.json that P2 rejects at every run.
  hybridPath = "programs.piSdlc.workflows.hybrid";
  # a resolver line names models.*, ladder* or slots.*: the option path in front
  resolverProblem = line:
    if lib.hasPrefix "models" line || lib.hasPrefix "ladder" line
    then "${hybridPath}.${line}"
    else if lib.hasPrefix "slots" line
    then "programs.piSdlc." + builtins.replaceStrings ["(cells: "] ["(cells under ${hybridPath}: "] line
    else "programs.piSdlc: ${line}";
  # a set slot that no cell names is not resolved: its shape on its own
  unnamedSlotProblems =
    lib.concatMap (n: let
      r = resolver.resolveCell cfg.slots "${n}:off";
      named = builtins.any (lib.hasPrefix "slots.${n}: ") table.errors;
    in
      lib.optional (cfg.slots.${n} != null && !r.ok && !named) "programs.piSdlc.${r.error}")
    (builtins.attrNames cfg.slots);
  # spec §12, D17, fail closed: a provider that an alias routes to gets its required extension in
  # `base`, which every child's list holds; no provider is named here
  providerOfRef = ref: lib.concatStrings (providerOf ref);
  providerProblems = lib.concatLists (lib.mapAttrsToList (provider: name: let
      routed = builtins.attrNames (lib.filterAttrs (_: ref: providerOfRef ref == provider) table.aliases);
    in
      lib.optional (routed != [] && !(builtins.elem name cfg.childExtensions.base))
      "programs.piSdlc.providerRequirements.${provider} = \"${name}\": the aliases ${lib.concatStringsSep ", " routed} route to provider ${provider}, so every child of it needs ${name}: add it to programs.piSdlc.childExtensions.base")
    cfg.providerRequirements);
  # parseConfig's reviews: 0..8 gates per tier, names unique per tier and equal to no other step,
  # every role a key of models
  maxGates = 8;
  gateProblems =
    lib.concatMap (t: let
      gates = hybrid.reviews.${t};
      at = "${hybridPath}.reviews.${t}";
      count = builtins.length gates;
      names = map (g: g.name) gates;
      repeated = lib.unique (builtins.filter (x: builtins.length (builtins.filter (y: y == x) names) > 1) names);
    in
      lib.optional (count > maxGates) "${at}: ${toString count} gates, at most ${toString maxGates}"
      ++ map (x: "${at}: gate name ${x} occurs more than once (names are unique per tier: they key the evidence and the usage rows)") repeated
      ++ lib.concatMap (g:
        lib.optional (builtins.elem g.name stepNames && g.name != g.step)
        "${at}: gate ${g.name} is named after step ${g.name}, not its own step ${g.step} (their usage rows would merge)"
        ++ lib.optional (!(hybrid.models ? ${g.role}))
        "${at}: gate ${g.name} names role ${g.role}, which is not a key of ${hybridPath}.models")
      gates)
    tiers;
  localProviderProblems =
    lib.optional (cfg.localProviders == [])
    "programs.piSdlc.localProviders is empty: it defaults to the providers of slots.localFast and slots.localDeep, and config.json needs at least one; a setup without local slots must set it";
  # pi-setup links the extension registry, and with it pi-sdlc, only when pi is on: no half install
  piProblems =
    lib.optional (!config.programs.pi.enable)
    "programs.piSdlc.enable needs programs.pi.enable: pi-setup links the extension registry, and with it pi-sdlc, only when pi is on";
  # one line per problem, however many rules name it
  problems = lib.unique (piProblems ++ map resolverProblem table.errors ++ unnamedSlotProblems ++ providerProblems ++ gateProblems ++ localProviderProblems);
in {
  options.programs.piSdlc = {
    enable = lib.mkEnableOption "pi-sdlc, the test-driven development workflow /sdlc-hybrid";
    package = mkOption {
      type = types.package;
      default = pkgs.callPackage ../packages/pi-sdlc/package.nix {pew = cfg.pew.package;};
      defaultText = literalExpression "pkgs.callPackage <pi-sdlc>/packages/pi-sdlc/package.nix { pew = config.programs.piSdlc.pew.package; }";
      description = "The extension (index.ts, src, steps, package.json); its tests run when it builds. The registry's existence check probes this flake's own source, whatever package is set here.";
    };
    pew.package = mkOption {
      type = types.package;
      default = pkgs.callPackage ../packages/pew/package.nix {};
      defaultText = literalExpression "pkgs.callPackage <pi-sdlc>/packages/pew/package.nix { }";
      description = "pi-extensible-workflows, the workflow engine pi-sdlc runs on.";
    };
    extensionLinkDir = mkOption {
      type = linkDirType;
      default = "extensions";
      description = "The directory under `programs.pi.agentDir` that holds the extension links the child extensions' install names refer to (relative, segments like install names).";
    };

    slots = {
      localFast = slot "fast local";
      localDeep = slot "deep local";
      cloudMid = slot "mid-tier cloud";
      cloudTop = slot "top-tier cloud";
    };
    localProviders = mkOption {
      type = types.listOf types.nonEmptyStr;
      default = lib.unique (lib.concatMap providerOf [cfg.slots.localFast cfg.slots.localDeep]);
      defaultText = literalExpression "the providers of slots.localFast and slots.localDeep";
      description = "The providers that count as local.";
    };
    aliases = mkOption {
      type = types.attrsOf types.str;
      readOnly = true;
      description = ''
        Read-only: the alias table, alias name to physical "provider/model:thinking", resolved from
        `workflows.hybrid.models`, `workflows.hybrid.ladder` and `slots`. Complete only
        when every cell resolves.
      '';
    };
    pewPackageEntry = mkOption {
      type = jsonType;
      readOnly = true;
      description = ''
        Read-only, whatever `enable`: pew's entry for the `packages` of pi's settings, the stable link
        `<home>/<agentDir>/pi-sdlc/pi-extensible-workflows` without pew's starter, subagents and
        trajectory extensions. This module never writes pi's settings: a host layer adds the entry
        (and removes it when off) with its settings ops.
      '';
    };
    pewSupersededEntries = mkOption {
      type = types.listOf jsonType;
      readOnly = true;
      description = "Read-only, whatever `enable`: every earlier shape of `pewPackageEntry`, for a host layer to remove before it adds the current one.";
    };
    aliasTable = mkOption {
      type = types.raw;
      readOnly = true;
      internal = true;
      description = "lib/models.nix's aliasTable over the slots, models and ladder: {aliases; errors; roleAliases; ladderAliases}.";
    };

    workflows.hybrid = {
      models = mkOption {
        type = types.submodule {
          freeformType = types.attrsOf cellType;
          options = {
            recon = role "localFast:high" "step recon. ${notAtLow}";
            design = role "cloudTop:high" "step design. ${notAtLow}";
            brief = role "cloudMid:medium" "step brief";
            plan = role (tierMap "cloudMid:medium" "cloudMid:medium" "cloudMid:high") "step plan";
            planReview = role (tierMap "cloudMid:medium" "cloudMid:medium" "cloudMid:high") "step plan_review";
            implement = role "localFast:high" "step implement (ladder rung 0)";
            implementCloud = role "cloudMid:medium" "rung 0 instead of implement at tier critical for a slice with startAtCloud";
            preReview = role "localFast:high" "the default pre_review gate";
            finalReview = role (tierMap "localDeep:xhigh" "cloudMid:medium" "cloudTop:high") "the default final_review gate";
            audit = role "cloudMid:medium" "the default audit gate (tier low only)";
            cleanup = role "localFast:low" "step cleanup (finalize)";
          };
        };
        default = {};
        description = "The model of every role: the fixed roles, plus any extra role a review gate names (${cellText}).";
      };
      ladder = mkOption {
        type = ladderType;
        default = ["localDeep:xhigh" "cloudMid:medium" "cloudTop:high" "cloudTop:xhigh"];
        description = "The fix rungs 1..8 after rung 0: a list of cells for every tier, or an attrset of the tiers low, standard, critical.";
      };
      reviews = lib.genAttrs tiers (t:
        mkOption {
          type = types.listOf gateType;
          default = defaultGates.${t};
          description = "The review gates of tier ${t}, run in list order.";
        });
      localRetryCap = mkOption {
        type = types.ints.between 1 8;
        default = 2;
        description = "The most local attempts per slice, rung 0 and the ladder's local rungs alike; then the ladder skips to its next cloud rung.";
      };
      planReviewRounds = mkOption {
        type = types.ints.between 1 5;
        default = 2;
        description = "Plan review rounds.";
      };
      askRaiseToCritical = mkOption {
        type = types.bool;
        default = true;
        description = "Ask (checkpoint C2) whether to raise the run to tier critical.";
      };
      finalizeCleanup = mkOption {
        type = types.bool;
        default = true;
        description = "Run the cleanup step at finalize.";
      };
    };

    maxSlices = mkOption {
      type = types.ints.between 1 50;
      default = 8;
      description = "The most slices a plan may have.";
    };
    localHealthUrl = mkOption {
      # parseConfig's ^https?:\/\/[^\s/:][^\s/]*\/\S*$ (they differ on non-ASCII whitespace only)
      type = types.nullOr (types.strMatching "https?://[^[:space:]/:][^[:space:]/]*/[^[:space:]]*");
      default = null;
      description = "The local model server's full http(s) probe URL, path included; null skips the probe.";
    };
    gitDotDirs = mkOption {
      type = types.listOf absolute;
      default = [];
      description = "Absolute git directories of dotfile repositories: /sdlc-hybrid refuses a checkout whose git common dir is one of them (precheck P5).";
    };
    featureBranchPrefix = mkOption {
      type = types.strMatching "[a-z0-9][a-z0-9_-]*(/[a-z0-9_-]+)*/";
      default = "sdlc/";
      description = "The prefix of a run's feature branch: lowercase ref components ending in /.";
    };
    artifacts = {
      commit = mkOption {
        type = types.bool;
        default = false;
        description = "Commit the run's overview, design and plan into the feature branch.";
      };
      dir = mkOption {
        type = relative;
        default = "docs/sdlc";
        description = "The repository-relative directory of committed artifacts.";
      };
      archiveDir = mkOption {
        type = types.nullOr absolute;
        default = null;
        description = "An absolute directory to archive every run's evidence in; null archives nothing.";
      };
    };
    slices = {
      maxFiles = mkOption {
        type = types.ints.positive;
        default = 8;
        description = "The most non-test files a slice may name.";
      };
      maxImplLines = mkOption {
        type = types.ints.positive;
        default = 400;
        description = "The most estimated non-test lines a slice may change.";
      };
      mechanicalFactor = mkOption {
        type = numberAtLeast 1;
        default = 2.5;
        description = "The file cap's factor for a mechanical slice (files only, never lines).";
      };
      onExceed = mkOption {
        type = types.enum ["warn" "reject"];
        default = "warn";
        description = "What a slice over a cap does to the plan.";
      };
    };
    review = {
      chunkLines = mkOption {
        type = intAtLeast 20;
        default = 150;
        description = "The most non-test diff lines per review chunk.";
      };
      testPathMarkers = mkOption {
        type = types.listOf types.nonEmptyStr;
        default = ["test/" "tests/" "__tests__/" ".test." ".spec." "_test."];
        description = "Test file markers: one ending in / matches whole directory segments, any other a substring of the file name.";
      };
      testKeep = mkOption {
        type = types.listOf types.nonEmptyStr;
        default = ["assert" "expect(" "test(" "it(" "describe(" "def test" "func Test" "#[test]"];
        description = "The markers of the test lines a review chunk keeps.";
      };
    };
    budget.implementTurns = mkOption {
      type = types.ints.positive;
      default = 40;
      description = "The turn budget of an implement or fix attempt.";
    };
    steps = lib.genAttrs stepNames stepOption;
    childExtensions = {
      base = mkOption {
        type = types.listOf installName;
        default = [];
        description = "Install names of the extensions every step's agent loads.";
      };
      research = mkOption {
        type = types.listOf installName;
        default = [];
        description = "Install names of the extensions the research steps' agents load in addition.";
      };
    };
    providerRequirements = mkOption {
      # parseConfig's record(text, …): no empty provider
      type =
        types.addCheck (types.attrsOf installName) (a: !(a ? ""))
        // {description = "attribute set of install names, keyed by non-empty provider";};
      default = {};
      description = "Provider to the install name of an extension every agent of that provider needs; it must be in `childExtensions.base`.";
    };
    timeouts = {
      agentMs = mkOption {
        type = types.ints.between 1 maxTimerMs;
        default = 1200000;
        description = "An agent's timeout in milliseconds.";
      };
      implementMs = mkOption {
        type = types.ints.between 1 maxTimerMs;
        default = 2700000;
        description = "An implement or fix agent's timeout in milliseconds.";
      };
      checkMs = mkOption {
        type = types.ints.between 1 (maxTimerMs - checkGraceMs);
        default = 900000;
        description = "A check command's timeout in milliseconds.";
      };
    };
  };

  config = lib.mkMerge [
    {
      programs.piSdlc = {
        aliasTable = resolver.aliasTable {
          inherit (cfg) slots;
          inherit (hybrid) models ladder;
        };
        aliases = cfg.aliasTable.aliases;
        # whatever `enable`: a host layer removes or adds the entry with settings ops (spec §13, M10)
        pewPackageEntry = {
          source = "${homeDir}/${pewLink}";
          extensions = ["-dist/starter/index.js" "-dist/subagents/index.js" "-dist/trajectory/index.js"];
          prompts = [];
          skills = [];
        };
        # no shape was released before 0.1.0
        pewSupersededEntries = [];
      };
    }
    (lib.mkIf cfg.enable {
      # Main session only: a child is one step's agent and never runs a workflow.
      programs.pi.extensions.pi-sdlc = {
        path = "${cfg.package}";
        # The source, not the package: probing a build output would be import-from-derivation.
        checkPath = ../packages/pi-sdlc/index.ts;
        forChildren = false;
        description = "/sdlc-hybrid: a test-driven development run (design, plan, slices with review gates and a model ladder, finalize) on pi-extensible-workflows.";
      };
      # Exactly these three files, never <agentDir>/pi-sdlc itself (the runs write their launch dirs there).
      home.file = {
        "${agentDir}/pi-sdlc/config.json".text = builtins.toJSON configDocument;
        # pew's package root, linked whole: the stable path of `pewPackageEntry`
        ${pewLink}.source = cfg.pew.package;
        "${agentDir}/pi-extensible-workflows/settings.json".text = builtins.toJSON {
          # one agent at a time: the local server holds one model
          concurrency = 1;
          modelAliases = table.aliases;
        };
      };
      assertions =
        map (message: {
          assertion = false;
          inherit message;
        })
        problems;
    })
  ];
}

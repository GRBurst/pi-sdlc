# Nix checks of pi-sdlc. `checks` are the default set; `plants` are negative
# cases (a broken copy of pew or of the repository, mutants of the resolver and of the module) that prove
# the checks fail, and controls (`control-*`) that must stay green. They are exposed as
# legacyPackages, so no `nix flake check` and no default build runs them.
# Build them one at a time, with `--option eval-cache false`.
{
  pkgs,
  pew,
  home-manager,
  homeModule,
  setupModule,
}: let
  inherit (pkgs) lib;
  # The repository as the checks see it (no git state, no build outputs).
  root = lib.cleanSourceWith {
    src = ../.;
    name = "pi-sdlc-source";
    filter = path: _: let
      b = baseNameOf path;
    in
      !(b == ".git" || b == ".worktrees" || b == "node_modules" || b == "result" || lib.hasPrefix "result-" b);
  };
  # A copy of the repository with one shell edit applied.
  planted = name: edit:
    pkgs.runCommand "pi-sdlc-planted-${name}" {} ''
      cp -r ${root} $out
      chmod -R u+w $out
      cd $out
      ${edit}
    '';

  npm = import ./npm {inherit lib pkgs pew;};
  typecheck = import ./typecheck.nix {
    inherit pkgs;
    modules = npm.withPew;
  };
  corePurity = import ./core-purity.nix {
    inherit pkgs;
    modules = npm.withPew;
  };
  boundary = import ./boundary.nix {inherit lib pkgs;};
  pewValidation = import ./pew-validation.nix {
    inherit pkgs;
    modules = npm.withPew;
  };
  pewRecord = import ./pew-record.nix {
    inherit pkgs;
    modules = npm.withPew;
  };
  realPew = import ./real-pew.nix {
    inherit pkgs;
    modules = npm.withPew;
  };
  inlineRender = import ./inline-render.nix {
    inherit pkgs;
    modules = npm.withPew;
  };
  layout = p:
    import ./pew-layout.nix {
      inherit pkgs;
      pew = p;
    };
  plantPew = edit: pew.overrideAttrs (o: {buildCommand = o.buildCommand + edit;});
  format = r:
    pkgs.runCommand "format" {nativeBuildInputs = [pkgs.alejandra];} ''
      alejandra --check ${r}/flake.nix ${r}/checks ${r}/packages ${r}/modules
      touch $out
    '';
  pkgOf = r: "${r}/packages/pi-sdlc";
  plantsOf = check: lib.mapAttrs (n: edit: check (planted n edit));
  # module-eval with Home Manager over `module` (the flake's module, or a mutant of it)
  hmOf = module:
    import ./lib/hm-eval.nix {
      inherit (pkgs) lib;
      inherit pkgs home-manager setupModule;
      homeModule = module;
    };
  moduleEval = args:
    import ./module-eval.nix ({
        inherit pkgs;
        hm = hmOf homeModule;
      }
      // args);
  # the rendered config.json against parseConfig, with Home Manager over `module`
  configParseWith = args: module:
    import ./config-parse.nix ({
        inherit pkgs;
        hm = hmOf module;
        core = "${root}/packages/pi-sdlc/src/core";
      }
      // args);
  configParse = configParseWith {};
  # the repo's own .pi-sdlc/surfaces.json against parseSurfaces and globMatch, over a source `root`
  surfacesManifest = root: import ./surfaces-manifest.nix {inherit pkgs root;};

  # A resolver mutant: models.nix with one literal piece of its text replaced (no regex; the
  # text holds no store path, so toFile takes it). A replacement that matches nothing fails loudly.
  modelsText = builtins.readFile ../modules/lib/models.nix;
  mutant = name: from: to: let
    text = builtins.replaceStrings [from] [to] modelsText;
  in
    assert text != modelsText || throw "mutant ${name}: ${from} does not occur in modules/lib/models.nix";
      moduleEval {modelsFile = builtins.toFile "models-${name}.nix" text;};

  # A module mutant: modules/pi-sdlc.nix with literal pieces replaced (each must occur) and its
  # relative paths made store paths of the same files, evaluated as the module under test.
  moduleText = builtins.readFile ../modules/pi-sdlc.nix;
  mutantModule = name: edits: let
    text =
      pkgs.lib.foldl' (t: e: let
        t' = builtins.replaceStrings [e.from] [e.to] t;
      in
        assert t' != t || throw "option mutant ${name}: ${e.from} does not occur in modules/pi-sdlc.nix"; t')
      moduleText
      edits;
  in
    builtins.toFile "pi-sdlc-${name}.nix" (builtins.replaceStrings ["./lib/models.nix" "../packages/"] ["${../modules/lib/models.nix}" "${../packages}/"] text);
  optionMutant = name: edits:
    import ./module-eval.nix {
      inherit pkgs;
      hm = hmOf (mutantModule name edits);
    };
  parseMutant = name: edits: configParse (mutantModule name edits);
  # config-parse over the resolver with one piece replaced
  parseResolverMutant = name: from: to: let
    text = builtins.replaceStrings [from] [to] modelsText;
  in
    assert text != modelsText || throw "mutant ${name}: ${from} does not occur in modules/lib/models.nix";
      configParseWith {modelsFile = builtins.toFile "models-${name}.nix" text;} homeModule;
  edit = from: to: {inherit from to;};
in {
  checks = {
    pew-layout = layout pew;
    npm-deps = npm.check;
    typecheck = typecheck (pkgOf root);
    core-purity = corePurity.check root;
    boundary = boundary.check root;
    pew-validation = pewValidation root;
    pew-record = pewRecord root;
    real-pew = realPew root;
    inline-render = inlineRender root;
    format = format root;
    module-eval = moduleEval {};
    config-parse = configParse homeModule;
    surfaces-manifest = surfacesManifest root;
  };
  plants =
    {
      pew-layout-missing-acorn = layout (plantPew "\nchmod -R u+w $out\nrm -r $out/node_modules/acorn\n");
      pew-layout-with-typebox = layout (plantPew "\nchmod -R u+w $out\nmkdir -p $out/node_modules/typebox\n");
      # the reporter: a fake wrong case
      module-eval-wrong-count = moduleEval {
        plantCases."planted wrong alias count" = {
          expected = 20;
          actual = 21;
        };
      };
      # resolver mutants: each breaks one rule of the alias table or of the cell shapes
      module-eval-mutant-collapse-standard-critical = mutant "collapse-standard-critical" "builtins.all (r: r == builtins.head refs) refs" "(builtins.elemAt refs 1 == builtins.elemAt refs 2)";
      module-eval-mutant-collapse-low-critical = mutant "collapse-low-critical" "builtins.all (r: r == builtins.head refs) refs" "(builtins.head refs == lib.last refs)";
      module-eval-mutant-collapse-raw-cells = mutant "collapse-raw-cells" "refs = map (x: x.r.value) rs;" "refs = map (x: e.cells.\${x.t}) rs;";
      module-eval-mutant-rungs-from-low = mutant "rungs-from-low" "lib.genAttrs ts (t: builtins.elemAt lt.lists.\${t} n)" "lib.genAttrs ts (t: lib.last (lib.take (n + 1) (lt.lists.low ++ lt.lists.\${t})))";
      module-eval-mutant-rungs-cut-to-shortest = mutant "rungs-cut-to-shortest" "lib.foldl' lib.max 0" "lib.foldl' lib.min 99";
      module-eval-mutant-no-ladder-length = mutant "no-ladder-length" "lib.optional (n < 1 || n > maxRungs)" "lib.optional false";
      module-eval-mutant-no-collision = mutant "no-collision" "builtins.length ss > 1" "false";
      module-eval-mutant-levels = mutant "levels" "[\"off\" \"minimal\" \"low\"" "[\"low\"";
      module-eval-mutant-no-thinking-suffix = mutant "no-thinking-suffix" "else if isLevel (lastSeg v)" "else if false";
      module-eval-mutant-no-physical-shape = mutant "no-physical-shape" "isPhysical = matches \"\${providerModel}:(\${levelAlt})\";" "isPhysical = _: true;";
      module-eval-mutant-any-role-name = mutant "any-role-name" "isRoleName = matches \"[a-z][A-Za-z0-9]*\";" "isRoleName = _: true;";
      module-eval-mutant-no-error-path = mutant "no-error-path" "\"\${f.path}: \${f.r.error}\"" "\"\${f.r.error}\"";
      # module mutants: each breaks one rule of the option surface
      module-eval-option-models-whole-default = optionMutant "models-whole-default" [
        (edit "type = types.submodule {\n          freeformType = types.attrsOf cellType;\n          options = {" "type = types.attrsOf cellType;\n        default = lib.mapAttrs (_: o: o.default) {")
        (edit "          };\n        };\n        default = {};\n        description = \"The model of every role" "          };\n        description = \"The model of every role")
      ];
      module-eval-option-no-freeform = optionMutant "no-freeform" [(edit "          freeformType = types.attrsOf cellType;\n" "")];
      module-eval-option-steps-whole-default = optionMutant "steps-whole-default" [
        (edit "steps = lib.genAttrs stepNames stepOption;" "steps = mkOption {\n      type = types.attrsOf types.attrs;\n      default = lib.genAttrs stepNames (s: {\n        instructions = \"\${cfg.package}/steps/\${s}.md\";\n        skills = [];\n        contextFiles = [\"project\" \"cwd\"];\n      });\n    };")
      ];
      module-eval-option-instructions-path = optionMutant "instructions-path" [(edit "default = \"\${cfg.package}/steps/\${s}.md\";" "default = \"\${cfg.package}/\${s}.md\";")];
      module-eval-option-default-cell = optionMutant "default-cell" [(edit "cleanup = role \"localFast:low\"" "cleanup = role \"localFast:high\"")];
      module-eval-option-brief-thinks = optionMutant "brief-thinks" [(edit "\"cloudFast:off\"" "\"cloudFast:medium\"")];
      module-eval-option-brief-critical = optionMutant "brief-critical" [(edit "tierMap \"cloudFast:off\" \"cloudFast:off\" \"cloudMid:medium\"" "\"cloudFast:off\"")];
      module-eval-option-cloud-fast-ignored = optionMutant "cloud-fast-ignored" [(edit "cfg.slots.cloudFast == null" "true")];
      module-eval-option-sample-float = optionMutant "sample-float" [(edit "type = types.numbers.between 0 1;" "type = types.float;")];
      module-eval-option-audit-rate = optionMutant "audit-rate" [(edit "    maxSlices = mkOption {" "    auditRate = mkOption {\n      type = types.numbers.between 0 1;\n      default = 0.125;\n      description = \"revision 4\";\n    };\n    maxSlices = mkOption {")];
      module-eval-option-retry-cap-unbounded = optionMutant "retry-cap-unbounded" [(edit "type = types.ints.between 1 8;" "type = types.ints.positive;")];
      module-eval-option-aliases-writable = optionMutant "aliases-writable" [(edit "      type = types.attrsOf types.str;\n      readOnly = true;\n" "      type = types.attrsOf types.str;\n")];
      module-eval-option-cloud-local-provider = optionMutant "cloud-local-provider" [(edit "[cfg.slots.localFast cfg.slots.localDeep]" "[cfg.slots.localFast cfg.slots.localDeep cfg.slots.cloudMid]")];
      module-eval-option-dir-any-string = optionMutant "dir-any-string" [(edit "type = relative;" "type = types.str;")];
      # M3.3 review: M1 (the table ignores the user's ladder), L1 (surviving mutants), M3, L2
      module-eval-option-ladder-ignored = optionMutant "ladder-ignored" [(edit "inherit (hybrid) models ladder;" "inherit (hybrid) models;\n      ladder = [\"localDeep:xhigh\" \"cloudMid:medium\" \"cloudTop:high\" \"cloudTop:xhigh\"];")];
      module-eval-option-instructions-str = optionMutant "instructions-str" [(edit "type = types.path;\n            default = \"\${cfg.package}/steps/\${s}.md\";" "type = types.str;\n            default = \"\${cfg.package}/steps/\${s}.md\";")];
      module-eval-option-gate-name-camel = optionMutant "gate-name-camel" [(edit "types.strMatching \"[a-z][a-z0-9_]*\"" "types.strMatching \"[a-z][A-Za-z0-9_]*\"")];
      module-eval-option-provider-greedy = optionMutant "provider-greedy" [(edit "builtins.match \"([^/]+)/.*\" v" "builtins.match \"(.*)/.*\" v")];
      module-eval-option-cell-anything = optionMutant "cell-anything" [(edit "cellType = types.either types.str (types.attrsOf types.str);" "cellType = types.either types.str (types.attrsOf types.anything);")];
      module-eval-option-sample-default = optionMutant "sample-default" [(edit "type = types.numbers.between 0 1;\n" "type = types.numbers.between 0 1;\n        default = 1;\n")];
      module-eval-option-health-url-any = optionMutant "health-url-any" [(edit "types.nullOr (types.strMatching \"https?://[^[:space:]/:][^[:space:]/]*/[^[:space:]]*\")" "types.nullOr types.str")];
      module-eval-option-install-name-any = optionMutant "install-name-any" [(edit "installName = types.strMatching installNameRe;" "installName = types.nonEmptyStr;")];
      module-eval-option-link-dir-any = optionMutant "link-dir-any" [(edit "type = linkDirType;" "type = types.str;")];
      # M6.35 option mutants (v0.2.0): each breaks one default, bound or declaration
      module-eval-option-v2-guardian-cell = optionMutant "v2-guardian-cell" [(edit "guardian = role \"cloudTop:high\"" "guardian = role \"cloudMid:high\"")];
      module-eval-option-v2-guardian-step = optionMutant "v2-guardian-step" [(edit "\"audit\" \"cleanup\" \"guardian\"];" "\"audit\" \"cleanup\"];")];
      module-eval-option-v2-rotate-tokens = optionMutant "v2-rotate-tokens" [(edit "types.nullOr (intAtLeast 10000)" "types.nullOr (intAtLeast 1000)")];
      module-eval-option-v2-human-at-never = optionMutant "v2-human-at-never" [(edit "humanAtValues = tiers ++ [\"never\"];" "humanAtValues = tiers;")];
      module-eval-option-v2-queue-max = optionMutant "v2-queue-max" [(edit "guardianInt 0 50 20" "guardianInt 0 51 20")];
      module-eval-option-v3-scoring-weight-default = optionMutant "v3-scoring-weight-default" [(edit "public_or_wire_contract = [1 4];" "public_or_wire_contract = [1 5];")];
      module-eval-option-v2-start-at-cloud = optionMutant "v2-start-at-cloud" [(edit "default = false;\n        description = \"Let the plan start" "default = true;\n        description = \"Let the plan start")];
      module-eval-option-v2-tamper-fail = optionMutant "v2-tamper-fail" [(edit "default = \"flag\";" "default = \"fail\";")];
      module-eval-option-v2-guardian-turns = optionMutant "v2-guardian-turns" [(edit "type = types.ints.between 1 100;" "type = types.ints.positive;")];
      module-eval-option-v2-extension-any = optionMutant "v2-extension-any" [(edit "types.strMatching \"\\\\.[^./]+\"" "types.strMatching \"\\\\..+\"")];
      module-eval-option-v2-manifest-any = optionMutant "v2-manifest-any" [(edit "types.listOf (types.strMatching \"[^/]+\")" "types.listOf types.nonEmptyStr")];
      module-eval-option-v2-guide-step-any = optionMutant "v2-guide-step-any" [(edit "type = types.listOf (types.enum stepNames);" "type = types.listOf types.str;")];
      module-eval-option-v2-lang-steps-recon = optionMutant "v2-lang-steps-recon" [(edit "langSteps = [\"design\"" "langSteps = [\"recon\" \"design\"")];
      module-eval-option-v2-guide-path-str = optionMutant "v2-guide-path-str" [(edit "type = types.path;\n        description = \"The guide's file" "type = types.str;\n        description = \"The guide's file")];
      module-eval-option-v2-guides-default-two = optionMutant "v2-guides-default-two" [(edit "          (langGuide \"typescript\" [\"tsconfig.json\"] [\".ts\" \".tsx\" \".mts\" \".cts\"])\n" "")];
      # M3.4 render mutants: each breaks one rule of the rendering or one assertion
      module-eval-render-retention = optionMutant "render-retention" [(edit "concurrency = agents;" "concurrency = agents;\n          retention.olderThanDays = 30;")];
      module-eval-render-pi-sdlc-dir = optionMutant "render-pi-sdlc-dir" [(edit "\${pewLink}.source = cfg.pew.package;" "\${pewLink}.source = cfg.pew.package;\n        \"\${agentDir}/pi-sdlc\".source = cfg.package;")];
      module-eval-render-recursive-link = optionMutant "render-recursive-link" [(edit "\${pewLink}.source = cfg.pew.package;" "\${pewLink} = {\n          source = cfg.pew.package;\n          recursive = true;\n        };")];
      module-eval-render-registry-for-children = optionMutant "render-registry-for-children" [(edit "forChildren = false;" "forChildren = true;")];
      module-eval-render-checkpath-package = optionMutant "render-checkpath-package" [(edit "checkPath = ../packages/pi-sdlc/index.ts;" "checkPath = \"\${cfg.package}/index.ts\";")];
      module-eval-render-off-renders = optionMutant "render-off-renders" [(edit "(lib.mkIf cfg.enable {" "(lib.mkIf true {")];
      # (mkIf on the list would give its empty value [], an equivalent mutant)
      module-eval-render-entry-only-on = optionMutant "render-entry-only-on" [(edit "pewPackageEntry = {\n          source" "pewPackageEntry = lib.mkIf cfg.enable {\n          source")];
      module-eval-render-selector-fixed-dir = optionMutant "render-selector-fixed-dir" [(edit "/\${cfg.extensionLinkDir}/\${name}/**" "/extensions/\${name}/**")];
      module-eval-render-resolver-unasserted = optionMutant "render-resolver-unasserted" [(edit "piProblems ++ map resolverProblem table.errors ++ " "piProblems ++ ")];
      module-eval-render-unnamed-slot-unasserted = optionMutant "render-unnamed-slot-unasserted" [(edit " ++ unnamedSlotProblems" "")];
      module-eval-render-provider-rule-off = optionMutant "render-provider-rule-off" [(edit "lib.optional (routed != [] && !(builtins.elem name cfg.childExtensions.base))" "lib.optional false")];
      module-eval-render-provider-research = optionMutant "render-provider-research" [(edit "!(builtins.elem name cfg.childExtensions.base))" "!(builtins.elem name (cfg.childExtensions.base ++ cfg.childExtensions.research)))")];
      module-eval-render-gate-role-unasserted = optionMutant "render-gate-role-unasserted" [(edit "lib.optional (!(hybrid.models ? \${g.role}))" "lib.optional false")];
      module-eval-render-gate-count-nine = optionMutant "render-gate-count-nine" [(edit "lib.optional (count > maxGates)" "lib.optional (count > 9)")];
      # `repeatedIn` is a helper shared by the gates, the guides, the veto list and the commands: this plant breaks all four
      module-eval-render-gate-repeat-twice = optionMutant "render-gate-repeat-twice" [(edit "(y: y == x) xs) > 1)" "(y: y == x) xs) > 2)")];
      module-eval-render-gate-other-step-off = optionMutant "render-gate-other-step-off" [(edit "g.name != g.step)" "g.name != g.step && false)")];
      module-eval-render-local-providers-unasserted = optionMutant "render-local-providers-unasserted" [(edit "lib.optional (cfg.localProviders == [])" "lib.optional false")];
      # M3.4 review: M1 (an unset slot that no cell names is no problem), M2 (pi on), L1 (the provider is
      # cut at the first slash), N1 (one line per problem)
      module-eval-render-unnamed-null = optionMutant "render-unnamed-null" [(edit "lib.optional (cfg.slots.\${n} != null && !r.ok && !named)" "lib.optional (!r.ok && !named)")];
      module-eval-render-provider-last-slash = optionMutant "render-provider-last-slash" [(edit "providerOfRef ref == provider" "lib.concatStringsSep \"/\" (lib.init (lib.splitString \"/\" ref)) == provider")];
      module-eval-render-pi-unasserted = optionMutant "render-pi-unasserted" [(edit "lib.optional (!config.programs.pi.enable)" "lib.optional false")];
      module-eval-render-problems-repeat = optionMutant "render-problems-repeat" [(edit "problems = lib.unique (" "problems = (")];
      # M6.36 render mutants (v0.2.0): each drops one key of config.json or weakens one assertion
      module-eval-render-v2-version-1 = optionMutant "render-v2-version-1" [(edit "    version = 4;" "    version = 1;")];
      module-eval-render-v2-no-languages = optionMutant "render-v2-no-languages" [(edit "slices review budget languages timeouts;" "slices review budget timeouts;")];
      module-eval-render-v2-no-guardian = optionMutant "render-v2-no-guardian" [(edit "finalizeCleanup startAtCloud scoring guardian;" "finalizeCleanup startAtCloud scoring;")];
      module-eval-render-v3-scoring-weights-off = optionMutant "render-v3-scoring-weights-off" [(edit "lib.optional (w.level2 < w.level1)" "lib.optional false")];
      module-eval-render-v3-scoring-thresholds-off = optionMutant "render-v3-scoring-thresholds-off" [(edit "lib.optional (crit <= sc.thresholds.standard)" "lib.optional false")];
      module-eval-render-v3-scoring-fan-in-off = optionMutant "render-v3-scoring-fan-in-off" [(edit "lib.optional (sc.fanIn.level2 < sc.fanIn.level1)" "lib.optional false")];
      module-eval-render-v3-scoring-thin-cap-off = optionMutant "render-v3-scoring-thin-cap-off" [(edit "lib.optional (cap >= crit)" "lib.optional false")];
      module-eval-render-v3-scoring-pair-off = optionMutant "render-v3-scoring-pair-off" [(edit "lib.optional (a.p + b.p >= crit)" "lib.optional false")];
      module-eval-render-v3-scoring-veto-dup-off = optionMutant "render-v3-scoring-veto-dup-off" [(edit "(repeatedIn sc.veto)" "[]")];
      module-eval-render-v3-scoring-doc-count-off = optionMutant "render-v3-scoring-doc-count-off" [(edit "lib.optional (nExt > maxDocExtensions)" "lib.optional false")];
      module-eval-render-v4-commands-count-off = optionMutant "render-v4-commands-count-off" [(edit "lib.optional (nCommands > maxCommands)" "lib.optional false")];
      module-eval-render-v4-commands-dup-off = optionMutant "render-v4-commands-dup-off" [(edit "(repeatedIn (map (c: c.name) sc.commands))" "[]")];
      module-eval-render-v2-markers-hygiene-only = optionMutant "render-v2-markers-hygiene-only" [(edit "[\"hygieneMarkers\" \"skipMarkers\"];" "[\"hygieneMarkers\"];")];
      module-eval-render-v2-markers-65 = optionMutant "render-v2-markers-65" [(edit "lib.optional (count > maxMarkers)" "lib.optional (count > 65)")];
      module-eval-render-v2-guide-unique-off = optionMutant "render-v2-guide-unique-off" [(edit "(repeatedIn (map (g: g.name) cfg.languages.guides))" "[]")];
      module-eval-render-v2-guide-or = optionMutant "render-v2-guide-or" [(edit "(g.manifests == [] && g.extensions == [])" "(g.manifests == [] || g.extensions == [])")];
      module-eval-render-v2-gate-guardian = optionMutant "render-v2-gate-guardian" [(edit "lib.optional (builtins.elem g.name stepNames && g.name != g.step)" "lib.optional (builtins.elem g.name (lib.remove \"guardian\" stepNames) && g.name != g.step)")];
      module-eval-render-v2-problems-unlisted = optionMutant "render-v2-problems-unlisted" [(edit " ++ scoringProblems ++ markerProblems ++ guideProblems" "")];
      # v4 lanes: the sum rule, pew's cap and the rendered key
      module-eval-render-v4-concurrency-sum-off = optionMutant "render-v4-concurrency-sum-off" [(edit "lib.optional (agents > maxConcurrency)" "lib.optional false")];
      module-eval-render-v4-pew-concurrency-fixed = optionMutant "render-v4-pew-concurrency-fixed" [(edit "concurrency = agents;" "concurrency = 4;")];
      config-parse-v4-concurrency-sum-off = parseMutant "v4-concurrency-sum-off" [(edit "lib.optional (agents > maxConcurrency)" "lib.optional false")];
      config-parse-v4-no-concurrency = parseMutant "v4-no-concurrency" [(edit "askRaiseToCritical concurrency finalizeCleanup" "askRaiseToCritical finalizeCleanup")];
      # config-parse mutants: a rendering parseConfig rejects, an HM verdict that parts from it
      config-parse-ladder-physical = parseMutant "ladder-physical" [(edit "ladder = table.ladderAliases;" "ladder = lib.mapAttrs (_: map (a: table.aliases.\${a})) table.ladderAliases;")];
      config-parse-no-version = parseMutant "no-version" [(edit "    version = 4;\n" "")];
      config-parse-gate-role-unasserted = parseMutant "gate-role-unasserted" [(edit "lib.optional (!(hybrid.models ? \${g.role}))" "lib.optional false")];
      config-parse-agree-prefix = parseMutant "agree-prefix" [(edit "types.strMatching \"[a-z0-9][a-z0-9_-]*(/[a-z0-9_-]+)*/\"" "types.strMatching \"[a-z0-9][a-z0-9/_-]*/\"")];
      config-parse-agree-health-url = parseMutant "agree-health-url" [(edit "types.nullOr (types.strMatching \"https?://[^[:space:]/:][^[:space:]/]*/[^[:space:]]*\")" "types.nullOr types.str")];
      config-parse-gate-count-unasserted = parseMutant "gate-count-unasserted" [(edit "lib.optional (count > maxGates)" "lib.optional false")];
      config-parse-message-prefix = parseMutant "message-prefix" [(edit "\${toString count} gates, at most" "\${toString count} gate(s), at most")];
      config-parse-agree-max-slices = parseMutant "agree-max-slices" [(edit "type = types.ints.between 1 50;" "type = types.ints.between 1 51;")];
      config-parse-agree-max-parallel = parseMutant "agree-max-parallel" [(edit "types.nullOr (types.ints.between 1 maxConcurrency)" "types.nullOr (types.ints.between 0 maxConcurrency)")];
      config-parse-agree-retry-cap = parseMutant "agree-retry-cap" [(edit "type = types.ints.between 1 8;" "type = types.ints.between 1 9;")];
      config-parse-agree-check-ms = parseMutant "agree-check-ms" [(edit "types.ints.between 1 (maxTimerMs - checkGraceMs)" "types.ints.between 1 maxTimerMs")];
      config-parse-agree-chunk-lines = parseMutant "agree-chunk-lines" [(edit "type = intAtLeast 20;" "type = intAtLeast 19;")];
      # M6.36 config-parse mutants (v0.2.0; version 1 forced: plan, "the rendered default with version = 1")
      config-parse-version-1 = parseMutant "version-1" [(edit "    version = 4;" "    version = 1;")];
      # v0.3.0: the rendering parseConfig rejects at the version key and without the scoring block
      config-parse-v3-version-2 = parseMutant "v3-version-2" [(edit "    version = 4;" "    version = 2;")];
      config-parse-v3-no-scoring = parseMutant "v3-no-scoring" [(edit "finalizeCleanup startAtCloud scoring guardian;" "finalizeCleanup startAtCloud guardian;")];
      # AC-13: one plant per scoring assertion, each turning that one off, so that the rejected
      # fixture of checks/config-parse.nix for the same rule finds no HM message and fails
      config-parse-v3-scoring-weights-off = parseMutant "v3-scoring-weights-off" [(edit "lib.optional (w.level2 < w.level1)" "lib.optional false")];
      config-parse-v3-scoring-thresholds-off = parseMutant "v3-scoring-thresholds-off" [(edit "lib.optional (crit <= sc.thresholds.standard)" "lib.optional false")];
      config-parse-v3-scoring-fan-in-off = parseMutant "v3-scoring-fan-in-off" [(edit "lib.optional (sc.fanIn.level2 < sc.fanIn.level1)" "lib.optional false")];
      config-parse-v3-scoring-thin-cap-off = parseMutant "v3-scoring-thin-cap-off" [(edit "lib.optional (cap >= crit)" "lib.optional false")];
      config-parse-v3-scoring-pair-off = parseMutant "v3-scoring-pair-off" [(edit "lib.optional (a.p + b.p >= crit)" "lib.optional false")];
      config-parse-v3-scoring-veto-dup-off = parseMutant "v3-scoring-veto-dup-off" [(edit "(repeatedIn sc.veto)" "[]")];
      config-parse-v3-scoring-doc-count-off = parseMutant "v3-scoring-doc-count-off" [(edit "lib.optional (nExt > maxDocExtensions)" "lib.optional false")];
      config-parse-v4-commands-count-off = parseMutant "v4-commands-count-off" [(edit "lib.optional (nCommands > maxCommands)" "lib.optional false")];
      config-parse-v4-commands-dup-off = parseMutant "v4-commands-dup-off" [(edit "(repeatedIn (map (c: c.name) sc.commands))" "[]")];
      config-parse-v2-agree-manifest = parseMutant "v2-agree-manifest" [(edit "types.listOf (types.strMatching \"[^/]+\")" "types.listOf (types.strMatching \"[^/]*\")")];
      config-parse-v2-agree-extension = parseMutant "v2-agree-extension" [(edit "types.strMatching \"\\\\.[^./]+\"" "types.strMatching \"\\\\.[^/]+\"")];
      config-parse-v2-agree-in-force = parseMutant "v2-agree-in-force" [(edit "guardianInt 0 32768 8192" "guardianInt 0 32769 8192")];
      config-parse-v2-agree-guide-name = parseMutant "v2-agree-guide-name" [(edit "types.strMatching \"[a-z][a-z0-9-]*\"" "types.strMatching \"[a-z][a-z0-9_-]*\"")];
      config-parse-v2-agree-tamper = parseMutant "v2-agree-tamper" [(edit "types.enum [\"flag\" \"fail\"]" "types.enum [\"flag\" \"fail\" \"warn\"]")];
      config-parse-v2-guide-dup-unasserted = parseMutant "v2-guide-dup-unasserted" [(edit "(repeatedIn (map (g: g.name) cfg.languages.guides))" "[]")];
      config-parse-v2-markers-unasserted = parseMutant "v2-markers-unasserted" [(edit "lib.optional (count > maxMarkers)" "lib.optional false")];
      config-parse-v2-gate-guardian = parseMutant "v2-gate-guardian" [(edit "lib.optional (builtins.elem g.name stepNames && g.name != g.step)" "lib.optional (builtins.elem g.name (lib.remove \"guardian\" stepNames) && g.name != g.step)")];
      config-parse-refs-levels = parseResolverMutant "refs-levels" "[\"off\" \"minimal\" \"low\"" "[\"low\"";
      control-config-parse-description = parseMutant "control-description" [(edit "description = \"The most slices a plan may have.\";" "description = \"At most this many slices.\";")];
      # The type check reads pi's, pew's and the package's types: each plant is
      # an error only when that type resolved (an unresolved import is `any`).
      typecheck-test-file = typecheck (pkgOf (planted "typecheck-test-file" "echo 'export const planted: number = \"a\";' >> packages/pi-sdlc/test/steps.test.ts"));
      typecheck-adapter = typecheck (pkgOf (planted "typecheck-adapter" "echo 'export const planted: number = \"a\";' >> packages/pi-sdlc/src/adapter/hook.ts"));
      typecheck-pi-types = typecheck (pkgOf (planted "typecheck-pi-types" "echo 'export const planted: number = getMarkdownTheme;' >> packages/pi-sdlc/index.ts"));
      typecheck-pew-types = typecheck (pkgOf (planted "typecheck-pew-types" "echo 'export const planted: number = RunStore;' >> packages/pi-sdlc/index.ts"));
      pew-validation-prompt-cap = pewValidation (planted "pew-validation-prompt-cap" "sed -i 's/> 1024)/> 2048)/' packages/pi-sdlc/test/support/pew-validation.ts");
      pew-validation-json-value = pewValidation (planted "pew-validation-json-value" "sed -i 's/return Number.isFinite(value)/return true/' packages/pi-sdlc/test/support/pew-validation.ts");
      # the record: a key without the command, a shell through the workflow function's context, a wave without its entry, a killed shell's answer taken
      pew-record-key = pewRecord (planted "pew-record-key" "sed -i 's/, sha256(e.bare)\\]/]/' packages/pi-sdlc/src/adapter/effect-record.ts");
      pew-record-context = pewRecord (planted "pew-record-context" "sed -i 's/await ctx.shell(/await own.shell(/' packages/pi-sdlc/src/adapter/interpreter.ts");
      pew-record-wave = pewRecord (planted "pew-record-wave" "sed -i '/^      await perform(e);/d' packages/pi-sdlc/src/adapter/workflow.ts");
      pew-record-killed = pewRecord (planted "pew-record-killed" "sed -i 's/(job.undecided(outcome) ? { again: true } : {})/{}/' packages/pi-sdlc/src/adapter/effect-record.ts");
      # pew's event by another name: no fake can tell
      real-pew-quit-event = realPew (planted "real-pew-quit-event" "sed -i 's/workflow:run-state-changed/workflow:run-changed/' packages/pi-sdlc/src/adapter/quit.ts");
      # a slice whose ref has moved before pi died: the command that runs again must know it
      real-pew-landing-once = realPew (planted "real-pew-landing-once" "sed -i 's/ || \\[ .*readRefCmd(input.ref).*\\]`,/`,/' packages/pi-sdlc/src/core/merge-queue.ts");
      # a run of 0.4 begins again under the owner's old Yes, unless a record without a version is another version's
      real-pew-old-run = realPew (planted "real-pew-old-run" "sed -i 's/if (verdict.version !== deps.version) {/if (verdict.version !== null \\&\\& verdict.version !== deps.version) {/' packages/pi-sdlc/src/adapter/workflow.ts");
      # the escape: one that pi reads as math (\(…\)), one that GitHub reads as a footnote's text, one that lets bold through
      inline-render-round-bracket = inlineRender (planted "inline-render-round-bracket" "sed -i 's|^const MARKUP = new RegExp(\\[|&/[(]/,|' packages/pi-sdlc/src/core/text.ts");
      inline-render-footnote = inlineRender (planted "inline-render-footnote" "sed -i '/ a footnote.s text/d' packages/pi-sdlc/src/core/text.ts");
      inline-render-asterisk = inlineRender (planted "inline-render-asterisk" "sed -i '/ but not one between blanks$/d' packages/pi-sdlc/src/core/text.ts");
      # around the escape: a text taken for the core's own line, the overview in one component, a terminal's control characters, a cut code span left open
      inline-render-own-line = inlineRender (planted "inline-render-own-line" "sed -i 's/(l.startsWith(\"## \") || /(/' packages/pi-sdlc/src/core/overview-footer.ts");
      inline-render-one-component = inlineRender (planted "inline-render-one-component" "sed -i 's/ ? overviewParts(text) : \\[text\\]/ ? [text] : [text]/' packages/pi-sdlc/src/adapter/overview-view.ts");
      inline-render-control = inlineRender (planted "inline-render-control" "sed -i 's/\\.replace(UNSEEN, \"\")//' packages/pi-sdlc/src/core/brief.ts");
      inline-render-cut-code = inlineRender (planted "inline-render-cut-code" "sed -i 's/…\${pad}\${ticks}/…\${pad}/' packages/pi-sdlc/src/core/text.ts");
      format-unformatted = format (planted "format-unformatted" "printf '{a=1;}\\n' > checks/unformatted.nix");
      # AC-17: the manifest check's negative cases, over a planted copy of the source
      surfaces-manifest-unmatched = surfacesManifest (planted "surfaces-manifest-unmatched" "sed -i 's|packages/pi-sdlc/src/core/commands.ts|packages/pi-sdlc/src/core/absent.ts|' .pi-sdlc/surfaces.json");
      surfaces-manifest-invalid = surfacesManifest (planted "surfaces-manifest-invalid" "printf '{' > .pi-sdlc/surfaces.json");
    }
    // plantsOf corePurity.check corePurity.plants
    // plantsOf boundary.check boundary.plants;
}

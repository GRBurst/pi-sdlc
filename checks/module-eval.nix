# Resolver cases of modules/lib/models.nix (spec §4): cells, slots and the alias table,
# as data comparisons: literal expected values (the oracle), never computed from the module's data;
# the option cases of `programs.piSdlc` (module-options.nix) over the same literal tables, and its
# render cases (module-render.nix: files, registry entry, assertions).
# `modelsFile` is the resolver under test (the plants pass a mutated copy); `hm` evaluates Home
# Manager with the module under test (checks/lib/hm-eval.nix); `plantCases` adds a fake case.
{
  pkgs,
  hm,
  modelsFile ? ../modules/lib/models.nix,
  plantCases ? {},
}: let
  lib = pkgs.lib;
  m = import modelsFile {inherit lib;};
  slots = {
    localFast = "local/fast";
    localDeep = "local/deep";
    cloudMid = "cloud/mid";
    cloudTop = "cloud/top";
  };
  all = v: {
    low = v;
    standard = v;
    critical = v;
  };
  tm = low: standard: critical: {inherit low standard critical;};
  defaultModels = {
    recon = all "localFast:high";
    design = all "cloudTop:high";
    brief = all "cloudMid:medium";
    plan = tm "cloudMid:medium" "cloudMid:medium" "cloudMid:high";
    planReview = tm "cloudMid:medium" "cloudMid:medium" "cloudMid:high";
    implement = all "localFast:high";
    implementCloud = all "cloudMid:medium";
    preReview = all "localFast:high";
    finalReview = tm "localDeep:xhigh" "cloudMid:medium" "cloudTop:high";
    audit = all "cloudMid:medium";
    cleanup = all "localFast:low";
    guardian = all "cloudTop:high";
  };
  defaultLadder = all ["localDeep:xhigh" "cloudMid:medium" "cloudTop:high" "cloudTop:xhigh"];
  # the defaults over the fixture slots
  defaultAliases = {
    "sdlc-hybrid-recon" = "local/fast:high";
    "sdlc-hybrid-design" = "cloud/top:high";
    "sdlc-hybrid-brief" = "cloud/mid:medium";
    "sdlc-hybrid-plan-low" = "cloud/mid:medium";
    "sdlc-hybrid-plan-standard" = "cloud/mid:medium";
    "sdlc-hybrid-plan-critical" = "cloud/mid:high";
    "sdlc-hybrid-planReview-low" = "cloud/mid:medium";
    "sdlc-hybrid-planReview-standard" = "cloud/mid:medium";
    "sdlc-hybrid-planReview-critical" = "cloud/mid:high";
    "sdlc-hybrid-implement" = "local/fast:high";
    "sdlc-hybrid-implementCloud" = "cloud/mid:medium";
    "sdlc-hybrid-preReview" = "local/fast:high";
    "sdlc-hybrid-finalReview-low" = "local/deep:xhigh";
    "sdlc-hybrid-finalReview-standard" = "cloud/mid:medium";
    "sdlc-hybrid-finalReview-critical" = "cloud/top:high";
    "sdlc-hybrid-audit" = "cloud/mid:medium";
    "sdlc-hybrid-cleanup" = "local/fast:low";
    "sdlc-hybrid-guardian" = "cloud/top:high";
    "sdlc-hybrid-fix1" = "local/deep:xhigh";
    "sdlc-hybrid-fix2" = "cloud/mid:medium";
    "sdlc-hybrid-fix3" = "cloud/top:high";
    "sdlc-hybrid-fix4" = "cloud/top:xhigh";
  };
  table = args: m.aliasTable ({inherit slots;} // args);
  defaults = table {
    models = defaultModels;
    ladder = defaultLadder;
  };
  extra = table {
    models = defaultModels // {finalReview2 = tm "localDeep:xhigh" "cloudMid:medium" "cloudTop:high";};
    ladder = defaultLadder;
  };
  # one role over a one-rung ladder that adds the alias fix1
  roleOnly = cells:
    table {
      models = {r = cells;};
      ladder = ["cloudMid:medium"];
    };
  without = prefix: lib.filterAttrs (n: _: !lib.hasPrefix prefix n);
  roleAliases = cells: without "sdlc-hybrid-fix" (roleOnly cells).aliases;
  ladderOnly = ladder:
    table {
      models = {};
      inherit ladder;
    };
  errorsOf = args: (table args).errors;
  modelsErrors = models:
    errorsOf {
      inherit models;
      ladder = ["cloudMid:medium"];
    };
  ladderErrors = ladder:
    errorsOf {
      models = {};
      inherit ladder;
    };
  cell = c: m.resolveCell slots c;
  fails = error: {
    ok = false;
    inherit error;
  };
  good = value: {
    ok = true;
    inherit value;
  };
  slotFails = error: (fails error) // {slot = "localFast";};
  slotCell = v: m.resolveCell (slots // {localFast = v;}) "localFast:high";
  # every option case is named "options: ...", so none replaces a resolver case
  optionCases = import ./module-options.nix {inherit lib hm slots defaultModels defaultLadder defaultAliases;};
  # every render case is named "render: ..."
  renderCases = import ./module-render.nix {inherit lib hm slots defaultAliases;};
  cases =
    plantCases
    // optionCases
    // renderCases
    // {
      "thinking levels are the exact list" = {
        expected = ["off" "minimal" "low" "medium" "high" "xhigh" "max"];
        actual = m.thinkingLevels;
      };
      "every thinking level resolves" = {
        expected = map good ["local/fast:off" "local/fast:minimal" "local/fast:low" "local/fast:medium" "local/fast:high" "local/fast:xhigh" "local/fast:max"];
        actual = map (l: cell "localFast:${l}") ["off" "minimal" "low" "medium" "high" "xhigh" "max"];
      };
      "slot cell resolves" = {
        expected = good "local/fast:high";
        actual = cell "localFast:high";
      };
      "full ref passes through" = {
        expected = good "x/y:low";
        actual = cell "x/y:low";
      };
      "full ref keeps a colon in the model" = {
        expected = good "x/y:z:low";
        actual = cell "x/y:z:low";
      };
      "unknown slot" = {
        expected = fails "cell nope:high names an unknown slot nope";
        actual = cell "nope:high";
      };
      "empty slot name" = {
        expected = fails "cell :high names an unknown slot ";
        actual = cell ":high";
      };
      "missing thinking" = {
        expected = fails "cell localFast has no thinking level";
        actual = cell "localFast";
      };
      "unknown thinking" = {
        expected = fails "cell localFast:huge has an unknown thinking level huge";
        actual = cell "localFast:huge";
      };
      "non-string cells" = {
        expected = [(fails "cell is 5, not a string") (fails "cell is null, not a string") (fails "cell is a function, not a string") (fails "cell is a list, not a string")];
        actual = [(cell 5) (cell null) (cell (x: x)) (cell ["a"])];
      };
      "malformed full refs" = {
        expected = map (c: fails "cell ${c} is not a physical ref provider/model:thinking (provider without ':' or space, non-empty model without space)") ["/m:high" "p/:high" "a:b/c:high" "p/ m:high"];
        actual = map cell ["/m:high" "p/:high" "a:b/c:high" "p/ m:high"];
      };
      "slot not set" = {
        expected = slotFails "slots.localFast: is not set";
        actual = slotCell null;
      };
      "slot not a string" = {
        expected = slotFails "slots.localFast: must be a provider/model string, got 3";
        actual = slotCell 3;
      };
      "slot shapes" = {
        expected = map (v: slotFails "slots.localFast: ${v} must be provider/model (provider without '/', ':' or space, non-empty model without space)") ["justmodel" "p/" "p q/m" "/m"];
        actual = map slotCell ["justmodel" "p/" "p q/m" "/m"];
      };
      "slot ending in a thinking level" = {
        expected = slotFails "slots.localFast: p/m:high must not end in a thinking level";
        actual = slotCell "p/m:high";
      };
      "slot with a colon in the model" = {
        expected = good "p/m:v2:high";
        actual = slotCell "p/m:v2";
      };
      "defaults: the 22 aliases" = {
        expected = defaultAliases;
        actual = defaults.aliases;
      };
      "defaults: 22 aliases, no errors" = {
        expected = {
          count = 22;
          errors = [];
        };
        actual = {
          count = builtins.length (builtins.attrNames defaults.aliases);
          inherit (defaults) errors;
        };
      };
      "defaults: role alias names" = {
        expected = {
          recon = all "sdlc-hybrid-recon";
          finalReview = {
            low = "sdlc-hybrid-finalReview-low";
            standard = "sdlc-hybrid-finalReview-standard";
            critical = "sdlc-hybrid-finalReview-critical";
          };
          plan = {
            low = "sdlc-hybrid-plan-low";
            standard = "sdlc-hybrid-plan-standard";
            critical = "sdlc-hybrid-plan-critical";
          };
        };
        actual = {inherit (defaults.roleAliases) recon finalReview plan;};
      };
      "defaults: ladder alias names" = {
        expected = all ["sdlc-hybrid-fix1" "sdlc-hybrid-fix2" "sdlc-hybrid-fix3" "sdlc-hybrid-fix4"];
        actual = defaults.ladderAliases;
      };
      "defaults: every role has alias names" = {
        expected = ["audit" "brief" "cleanup" "design" "finalReview" "guardian" "implement" "implementCloud" "plan" "planReview" "preReview" "recon"];
        actual = builtins.attrNames defaults.roleAliases;
      };
      "extra role adds 3" = {
        expected = 25;
        actual = builtins.length (builtins.attrNames extra.aliases);
      };
      "slot cell equals physical cell (collapse on resolved refs)" = {
        expected = {"sdlc-hybrid-r" = "local/fast:high";};
        actual = roleAliases (tm "localFast:high" "local/fast:high" "localFast:high");
      };
      # the odd one out at each tier: only an all-three comparison collapses
      "two equal, low differs" = {
        expected = {
          "sdlc-hybrid-r-low" = "local/deep:xhigh";
          "sdlc-hybrid-r-standard" = "cloud/mid:medium";
          "sdlc-hybrid-r-critical" = "cloud/mid:medium";
        };
        actual = roleAliases (tm "localDeep:xhigh" "cloudMid:medium" "cloudMid:medium");
      };
      "two equal, standard differs" = {
        expected = {
          "sdlc-hybrid-r-low" = "cloud/mid:medium";
          "sdlc-hybrid-r-standard" = "cloud/top:high";
          "sdlc-hybrid-r-critical" = "cloud/mid:medium";
        };
        actual = roleAliases (tm "cloudMid:medium" "cloudTop:high" "cloudMid:medium");
      };
      "two equal, critical differs" = {
        expected = {
          "sdlc-hybrid-r-low" = "local/deep:xhigh";
          "sdlc-hybrid-r-standard" = "local/deep:xhigh";
          "sdlc-hybrid-r-critical" = "cloud/top:high";
        };
        actual = roleAliases (tm "localDeep:xhigh" "localDeep:xhigh" "cloudTop:high");
      };
      "equal slot, different thinking splits" = {
        expected = ["sdlc-hybrid-r-critical" "sdlc-hybrid-r-low" "sdlc-hybrid-r-standard"];
        actual = builtins.attrNames (roleAliases (tm "localFast:high" "localFast:high" "localFast:low"));
      };
      "role alias names of a split role" = {
        expected = {r = tm "sdlc-hybrid-r-low" "sdlc-hybrid-r-standard" "sdlc-hybrid-r-critical";};
        actual = (roleOnly (tm "localDeep:xhigh" "cloudMid:medium" "cloudMid:medium")).roleAliases;
      };
      "role alias names of a collapsed role" = {
        expected = {r = all "sdlc-hybrid-r";};
        actual = (roleOnly "localFast:high").roleAliases;
      };
      "a string role is all three tiers" = {
        expected = {"sdlc-hybrid-r" = "local/fast:high";};
        actual = roleAliases "localFast:high";
      };
      "per-tier ladder: each tier's own cells, rung names per tier" = {
        expected = {
          "sdlc-hybrid-fix1-low" = "local/deep:xhigh";
          "sdlc-hybrid-fix1-standard" = "cloud/mid:medium";
          "sdlc-hybrid-fix1-critical" = "cloud/mid:medium";
          "sdlc-hybrid-fix2-low" = "cloud/mid:medium";
          "sdlc-hybrid-fix2-standard" = "cloud/top:high";
          "sdlc-hybrid-fix2-critical" = "cloud/top:high";
        };
        actual = (ladderOnly (tm ["localDeep:xhigh" "cloudMid:medium"] ["cloudMid:medium" "cloudTop:high"] ["cloudMid:medium" "cloudTop:high"])).aliases;
      };
      "per-tier ladder alias names" = {
        expected = tm ["sdlc-hybrid-fix1-low" "sdlc-hybrid-fix2-low"] ["sdlc-hybrid-fix1-standard" "sdlc-hybrid-fix2-standard"] ["sdlc-hybrid-fix1-critical" "sdlc-hybrid-fix2-critical"];
        actual = (ladderOnly (tm ["localDeep:xhigh" "cloudMid:medium"] ["cloudMid:medium" "cloudTop:high"] ["cloudMid:medium" "cloudTop:high"])).ladderAliases;
      };
      "ladder rung: two equal, odd one at each tier" = {
        expected = {
          "sdlc-hybrid-fix1" = "cloud/mid:medium";
          "sdlc-hybrid-fix2-low" = "cloud/mid:medium";
          "sdlc-hybrid-fix2-standard" = "cloud/top:high";
          "sdlc-hybrid-fix2-critical" = "cloud/mid:medium";
          "sdlc-hybrid-fix3-low" = "cloud/mid:medium";
          "sdlc-hybrid-fix3-standard" = "cloud/mid:medium";
          "sdlc-hybrid-fix3-critical" = "cloud/top:high";
          "sdlc-hybrid-fix4-low" = "cloud/top:high";
          "sdlc-hybrid-fix4-standard" = "cloud/mid:medium";
          "sdlc-hybrid-fix4-critical" = "cloud/mid:medium";
        };
        actual = (ladderOnly (tm ["cloudMid:medium" "cloudMid:medium" "cloudMid:medium" "cloudTop:high"] ["cloudMid:medium" "cloudTop:high" "cloudMid:medium" "cloudMid:medium"] ["cloudMid:medium" "cloudMid:medium" "cloudTop:high" "cloudMid:medium"])).aliases;
      };
      "ladder tiers of unequal length: no rung dropped, no error" = {
        expected = {
          aliases = {
            "sdlc-hybrid-fix1" = "local/deep:xhigh";
            "sdlc-hybrid-fix2-standard" = "cloud/mid:medium";
            "sdlc-hybrid-fix2-critical" = "cloud/mid:medium";
            "sdlc-hybrid-fix3-critical" = "cloud/top:high";
          };
          ladderAliases = {
            low = ["sdlc-hybrid-fix1"];
            standard = ["sdlc-hybrid-fix1" "sdlc-hybrid-fix2-standard"];
            critical = ["sdlc-hybrid-fix1" "sdlc-hybrid-fix2-critical" "sdlc-hybrid-fix3-critical"];
          };
          errors = [];
        };
        actual = {
          inherit (ladderOnly (tm ["localDeep:xhigh"] ["localDeep:xhigh" "cloudMid:medium"] ["localDeep:xhigh" "cloudMid:medium" "cloudTop:high"])) aliases ladderAliases errors;
        };
      };
      "a longer low ladder keeps its rungs" = {
        expected = {
          "sdlc-hybrid-fix1" = "local/deep:xhigh";
          "sdlc-hybrid-fix2-low" = "cloud/mid:medium";
          "sdlc-hybrid-fix3-low" = "cloud/top:high";
        };
        actual = (ladderOnly (tm ["localDeep:xhigh" "cloudMid:medium" "cloudTop:high"] ["localDeep:xhigh"] ["localDeep:xhigh"])).aliases;
      };
      "ladder of 8 rungs is fine" = {
        expected = {
          count = 8;
          errors = [];
        };
        actual = let
          t = ladderOnly (lib.genList (_: "cloudTop:high") 8);
        in {
          count = builtins.length t.ladderAliases.low;
          inherit (t) errors;
        };
      };
      "ladder length 0 and 9" = {
        expected = [
          ["ladder: must have 1..8 entries, got 0"]
          ["ladder: must have 1..8 entries, got 9"]
          ["ladder.standard: must have 1..8 entries, got 0"]
        ];
        actual = [
          (ladderErrors [])
          (ladderErrors (lib.genList (_: "cloudTop:high") 9))
          (ladderErrors (tm ["cloudTop:high"] [] ["cloudTop:high"]))
        ];
      };
      "ladder: missing tier" = {
        expected = ["ladder.low: missing tier"];
        actual = ladderErrors {
          standard = ["cloudTop:high"];
          critical = ["cloudTop:high"];
        };
      };
      "ladder: unknown tier key" = {
        expected = ["ladder.medium: unknown tier (tiers: low, standard, critical)"];
        actual = ladderErrors (tm ["cloudTop:high"] ["cloudTop:high"] ["cloudTop:high"] // {medium = ["x/y:low"];});
      };
      "ladder: not a list or attrset" = {
        expected = [
          ["ladder: must be a list or an attrset of low, standard, critical lists, got string"]
          ["ladder: must be a list or an attrset of low, standard, critical lists, got null"]
          ["ladder.standard: must be a list, got string"]
        ];
        actual = [
          (ladderErrors "x")
          (ladderErrors null)
          (ladderErrors (tm ["cloudTop:high"] "x" ["cloudTop:high"]))
        ];
      };
      "ladder: bad cells name the path" = {
        expected = [
          "ladder[2]: cell nope:high names an unknown slot nope"
          "ladder.low[2]: cell localFast:huge has an unknown thinking level huge"
        ];
        actual =
          ladderErrors ["cloudTop:high" "nope:high"]
          ++ ladderErrors (tm ["cloudTop:high" "localFast:huge"] ["cloudTop:high"] ["cloudTop:high"]);
      };
      "models: bad cells name the role and tier" = {
        expected = [
          "models.design: cell cloudTop has no thinking level"
          "models.recon.critical: cell nope:high names an unknown slot nope"
        ];
        actual = modelsErrors {
          recon = tm "localFast:high" "localFast:high" "nope:high";
          design = "cloudTop";
        };
      };
      "models: slot errors are grouped per slot and name the cells" = {
        expected = ["slots.localFast: is not set (cells: models.recon, ladder[1])"];
        actual =
          (table {
            slots = slots // {localFast = null;};
            models = {recon = "localFast:high";};
            ladder = ["localFast:low"];
          }).errors;
      };
      "models: a cell that is a function is an error, not an eval error" = {
        expected = ["models.recon.low: cell is a function, not a string"];
        actual = modelsErrors {recon = tm (x: x) "localFast:high" "localFast:high";};
      };
      "models: a role that is neither string nor attrs" = {
        expected = ["models.recon: must be a string or an attrset of low, standard, critical, got null"];
        actual = modelsErrors {recon = null;};
      };
      "models: missing tier" = {
        expected = ["models.recon.critical: missing tier"];
        actual = modelsErrors {
          recon = {
            low = "localFast:high";
            standard = "localFast:high";
          };
        };
      };
      "models: unknown tier key" = {
        expected = ["models.recon.medium: unknown tier (tiers: low, standard, critical)"];
        actual = modelsErrors {recon = all "localFast:high" // {medium = "nope";};};
      };
      "role names: the TS pattern" = {
        expected = [
          ["models.bad.role: role name must match ^[a-z][A-Za-z0-9]*$"]
          ["models.Role: role name must match ^[a-z][A-Za-z0-9]*$"]
          ["models.1x: role name must match ^[a-z][A-Za-z0-9]*$"]
          ["models.a-b: role name must match ^[a-z][A-Za-z0-9]*$"]
          []
        ];
        actual = map (r: modelsErrors {${r} = "localFast:high";}) ["bad.role" "Role" "1x" "a-b" "ok1X"];
      };
      "slots or models that are no attrset" = {
        expected = [
          ["slots: must be an attrset, got list"]
          ["models: must be an attrset, got null"]
        ];
        actual = [
          (errorsOf {
            slots = [];
            models = {};
            ladder = ["cloudTop:high"];
          })
          (m.aliasTable {
            inherit slots;
            models = null;
            ladder = ["cloudTop:high"];
          }).errors
        ];
      };
      "role fix1 collides with rung 1" = {
        expected = ["alias sdlc-hybrid-fix1 is produced twice: models.fix1, ladder rung 1"];
        actual =
          (table {
            models = {fix1 = "cloudTop:high";};
            ladder = ["localDeep:xhigh"];
          }).errors;
      };
      "role fix1 with split tiers collides with a split rung" = {
        expected = [
          "alias sdlc-hybrid-fix1-critical is produced twice: models.fix1, ladder rung 1"
          "alias sdlc-hybrid-fix1-low is produced twice: models.fix1, ladder rung 1"
          "alias sdlc-hybrid-fix1-standard is produced twice: models.fix1, ladder rung 1"
        ];
        actual =
          (table {
            models = {fix1 = tm "cloudTop:high" "cloudMid:medium" "cloudMid:medium";};
            ladder = tm ["localDeep:xhigh"] ["cloudMid:medium"] ["cloudMid:medium"];
          }).errors;
      };
      "role fix1 beside a rung that does not collide is fine" = {
        expected = [];
        actual =
          (table {
            models = {fix1 = "cloudTop:high";};
            ladder = tm ["localDeep:xhigh"] ["cloudMid:medium"] ["cloudMid:medium"];
          }).errors;
      };
      "a failed cell leaves no alias for its role" = {
        expected = {
          aliases = {};
          roleAliases = {};
          ladderAliases = all [];
        };
        actual = let
          t = table {
            models = {recon = all "nope:high";};
            ladder = ["nope:low"];
          };
        in {inherit (t) aliases roleAliases ladderAliases;};
      };
      "defaults for a null slot give errors, one line per slot" = {
        expected = [
          "slots.localFast: is not set (cells: models.cleanup, models.implement, models.preReview, models.recon)"
        ];
        actual =
          (table {
            slots = slots // {localFast = null;};
            models = {
              recon = "localFast:high";
              implement = "localFast:high";
              preReview = "localFast:high";
              cleanup = "localFast:low";
            };
            ladder = ["localDeep:xhigh"];
          }).errors;
      };
    };
  # without string context: a failure message must not make this check build what a case names
  failures = map builtins.unsafeDiscardStringContext (lib.mapAttrsToList (n: c: "${n}: expected ${builtins.toJSON c.expected}, got ${builtins.toJSON c.actual}") (lib.filterAttrs (_: c: c.expected != c.actual) cases));
in
  pkgs.runCommand "module-eval" {} (
    if failures == []
    then "touch $out"
    else "cat <<'MSG'\n${lib.concatStringsSep "\n" failures}\nMSG\nexit 1"
  )

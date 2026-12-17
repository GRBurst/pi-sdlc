# Model cells, slots and the alias table (spec §4). Pure: takes `{lib}`. Mechanism only: the
# default cell table is policy and lives in the module's option defaults (M3.3), not here.
#
# Acceptance mirrors `parseConfig` (packages/pi-sdlc/src/core/{config,model-ref}.ts): a physical
# ref is `^[^/:\s]+/\S+:(<level>)$`, a role name `^[a-z][A-Za-z0-9]*$`, a ladder has 1..8 cells per
# tier, tiers are exactly low, standard, critical. (Spec §4 only says a slot holds "/"; TS also
# wants a non-empty provider without ":" and a non-empty model, both without whitespace: TS wins.)
#
#   resolveCell slots cell -> {ok = true; value = "provider/model:thinking";}
#                           | {ok = false; error = "..."; slot ? "<name>";}   (`slot` iff the slot is the fault)
#     cell: "<slot>:<thinking>" or a full ref "provider/model:thinking" (checked, passes through).
#
#   aliasTable {slots, models, ladder} -> {aliases; errors; roleAliases; ladderAliases;}
#     models: role -> cell | {low, standard, critical}; ladder: list of cells | {low; standard; critical} lists.
#     Any shape is accepted as input: a wrong one is an `errors` entry, never an eval error, so one
#     assertion reports them all. The outputs are meant for `errors == []`.
#     aliases:       alias name -> physical ref.
#     roleAliases:   role -> tier -> alias name   (the alias that role names at that tier).
#     ladderAliases: tier -> [alias name]         (rung 1 first; the ladder of that tier).
#     errors:        strings naming the option path: `models.<role>[.<tier>]: ...`, `ladder[.<tier>][<n>]: ...`
#                    (n = rung number, 1-based), one `slots.<name>: ... (cells: ...)` line per faulty slot,
#                    `alias <name> is produced twice: ...`.
#     Naming (one rule for roles and rungs; rung n is "fix<n>"): `sdlc-hybrid-<name>` iff the entry has
#     all three tiers and the three RESOLVED refs are equal, else `sdlc-hybrid-<name>-<tier>` for each
#     tier that has it. Tiers of a ladder are independent: rung n of a tier exists iff that tier has n cells.
{lib}: let
  thinkingLevels = ["off" "minimal" "low" "medium" "high" "xhigh" "max"];
  tiers = ["low" "standard" "critical"];
  isLevel = s: builtins.elem s thinkingLevels;
  lastSeg = s: lib.last (lib.splitString ":" s);
  levelAlt = lib.concatStringsSep "|" thinkingLevels;
  matches = re: s: builtins.match re s != null;
  # provider (no "/", ":" or whitespace) "/" model (non-empty, no whitespace); short strings only
  providerModel = "[^/:[:space:]]+/[^[:space:]]+";
  isPhysical = matches "${providerModel}:(${levelAlt})";
  isRoleName = matches "[a-z][A-Za-z0-9]*";
  tiersText = "low, standard, critical";
  maxRungs = 8;

  # a short rendering of any value for an error line (never converts a function or a list)
  show = v: let
    t = builtins.typeOf v;
  in
    if builtins.isString v || builtins.isInt v || builtins.isFloat v || builtins.isBool v || v == null
    then builtins.toJSON v
    else if t == "lambda"
    then "a function"
    else "a ${t}";
  # the type of a value, for "got <type>"
  typeName = v: let
    t = builtins.typeOf v;
  in
    if t == "lambda"
    then "function"
    else t;

  fail = error: {
    ok = false;
    inherit error;
  };
  ok = value: {
    ok = true;
    inherit value;
  };
  slotFail = name: msg: {
    ok = false;
    error = "slots.${name}: ${msg}";
    slot = name;
  };

  checkSlot = name: v:
    if v == null
    then slotFail name "is not set"
    else if !(builtins.isString v)
    then slotFail name "must be a provider/model string, got ${show v}"
    else if !(matches providerModel v)
    then slotFail name "${v} must be provider/model (provider without '/', ':' or space, non-empty model without space)"
    else if isLevel (lastSeg v)
    then slotFail name "${v} must not end in a thinking level"
    else ok v;

  resolveCell = slots: cell:
    if !(builtins.isString cell)
    then fail "cell is ${show cell}, not a string"
    else let
      parts = lib.splitString ":" cell;
      thinking = lib.last parts;
      head = lib.concatStringsSep ":" (lib.init parts);
    in
      if builtins.length parts < 2
      then fail "cell ${cell} has no thinking level"
      else if !(isLevel thinking)
      then fail "cell ${cell} has an unknown thinking level ${thinking}"
      else if lib.hasInfix "/" head
      then
        if isPhysical cell
        then ok cell
        else fail "cell ${cell} is not a physical ref provider/model:thinking (provider without ':' or space, non-empty model without space)"
      else if !(slots ? ${head})
      then fail "cell ${cell} names an unknown slot ${head}"
      else let
        s = checkSlot head slots.${head};
      in
        if s.ok
        then ok "${s.value}:${thinking}"
        else s;

  # A role's tiers: a string is all three; an attrset must hold exactly the tiers.
  # -> {cells = {tier -> cell} | null; uniform; errors}
  roleTiers = path: v:
    if builtins.isString v
    then {
      cells = lib.genAttrs tiers (_: v);
      uniform = true;
      errors = [];
    }
    else if builtins.isAttrs v
    then {
      cells = v;
      uniform = false;
      errors =
        map (t: "${path}.${t}: missing tier") (builtins.filter (t: !(v ? ${t})) tiers)
        ++ map (k: "${path}.${k}: unknown tier (tiers: ${tiersText})") (builtins.filter (k: !(builtins.elem k tiers)) (builtins.attrNames v));
    }
    else {
      cells = null;
      uniform = true;
      errors = ["${path}: must be a string or an attrset of ${tiersText}, got ${typeName v}"];
    };

  lengthError = path: l: let
    n = builtins.length l;
  in
    lib.optional (n < 1 || n > maxRungs) "${path}: must have 1..${toString maxRungs} entries, got ${toString n}";

  # The ladder per tier -> {lists = {tier -> list}; uniform; errors}; a tier that is no list has no rungs.
  ladderTiers = v:
    if builtins.isList v
    then {
      lists = lib.genAttrs tiers (_: v);
      uniform = true;
      errors = lengthError "ladder" v;
    }
    else if builtins.isAttrs v
    then {
      lists = lib.genAttrs tiers (t:
        if v ? ${t} && builtins.isList v.${t}
        then v.${t}
        else []);
      uniform = false;
      errors =
        lib.concatMap (
          t:
            if !(v ? ${t})
            then ["ladder.${t}: missing tier"]
            else if !(builtins.isList v.${t})
            then ["ladder.${t}: must be a list, got ${typeName v.${t}}"]
            else lengthError "ladder.${t}" v.${t}
        )
        tiers
        ++ map (k: "ladder.${k}: unknown tier (tiers: ${tiersText})") (builtins.filter (k: !(builtins.elem k tiers)) (builtins.attrNames v));
    }
    else {
      lists = lib.genAttrs tiers (_: []);
      uniform = true;
      errors = ["ladder: must be a list or an attrset of ${tiersText} lists, got ${typeName v}"];
    };

  # An entry to alias: {kind; name; source; tiers (present); cells (tier -> cell); pathOf (tier -> option path)}.
  roleEntry = role: c: let
    rt = roleTiers "models.${role}" c;
  in {
    entries = lib.optional (rt.cells != null && rt.errors == []) {
      kind = "role";
      name = role;
      source = "models.${role}";
      inherit tiers;
      inherit (rt) cells;
      pathOf = t:
        if rt.uniform
        then "models.${role}"
        else "models.${role}.${t}";
    };
    errors = rt.errors;
  };

  rungEntries = lt: let
    count = lib.foldl' lib.max 0 (map builtins.length (builtins.attrValues lt.lists));
  in
    map (n: let
      ts = builtins.filter (t: builtins.length lt.lists.${t} > n) tiers;
      num = toString (n + 1);
    in {
      kind = "ladder";
      name = "fix${num}";
      source = "ladder rung ${num}";
      tiers = ts;
      cells = lib.genAttrs ts (t: builtins.elemAt lt.lists.${t} n);
      pathOf = t:
        if lt.uniform
        then "ladder[${num}]"
        else "ladder.${t}[${num}]";
    }) (lib.genList (n: n) count);

  # entry -> {faults = [{path; r}]; items = [{kind; name; source; tier; alias; ref}]}; items only if every cell resolved
  resolveEntry = slots: e: let
    rs =
      map (t: {
        inherit t;
        r = resolveCell slots e.cells.${t};
      })
      e.tiers;
    refs = map (x: x.r.value) rs;
    collapsed = builtins.length e.tiers == builtins.length tiers && builtins.all (r: r == builtins.head refs) refs;
    bad = builtins.filter (x: !x.r.ok) rs;
  in {
    faults =
      map (x: {
        path = e.pathOf x.t;
        inherit (x) r;
      })
      bad;
    items = lib.optionals (bad == []) (map (x: {
        inherit (e) kind name source;
        tier = x.t;
        alias =
          if collapsed
          then "sdlc-hybrid-${e.name}"
          else "sdlc-hybrid-${e.name}-${x.t}";
        ref = x.r.value;
      })
      rs);
  };

  nothing = errors: {
    aliases = {};
    roleAliases = {};
    ladderAliases = lib.genAttrs tiers (_: []);
    inherit errors;
  };

  aliasTable = {
    slots,
    models,
    ladder,
  }:
    if !(builtins.isAttrs slots)
    then nothing ["slots: must be an attrset, got ${typeName slots}"]
    else if !(builtins.isAttrs models)
    then nothing ["models: must be an attrset, got ${typeName models}"]
    else let
      lt = ladderTiers ladder;
      roleNames = builtins.attrNames models;
      nameErrors = map (r: "models.${r}: role name must match ^[a-z][A-Za-z0-9]*$") (builtins.filter (r: !(isRoleName r)) roleNames);
      roles = map (r: roleEntry r models.${r}) (builtins.filter isRoleName roleNames);
      entries = lib.concatMap (r: r.entries) roles ++ rungEntries lt;
      resolved = map (resolveEntry slots) entries;
      items = lib.concatMap (r: r.items) resolved;
      faults = lib.concatMap (r: r.faults) resolved;

      cellErrors = map (f: "${f.path}: ${f.r.error}") (builtins.filter (f: !(f.r ? slot)) faults);
      bySlot = lib.groupBy (f: f.r.slot) (builtins.filter (f: f.r ? slot) faults);
      slotErrors = lib.mapAttrsToList (_: fs: "${(builtins.head fs).r.error} (cells: ${lib.concatStringsSep ", " (lib.unique (map (f: f.path) fs))})") bySlot;
      # an entry's three tiers may share one alias; a collision is two different entries
      sourcesOf = lib.mapAttrs (_: is: lib.unique (map (i: i.source) is)) (lib.groupBy (i: i.alias) items);
      collisionErrors = lib.mapAttrsToList (a: ss: "alias ${a} is produced twice: ${lib.concatStringsSep ", " ss}") (lib.filterAttrs (_: ss: builtins.length ss > 1) sourcesOf);

      roleItems = builtins.filter (i: i.kind == "role") items;
      ladderItems = builtins.filter (i: i.kind == "ladder") items;
    in {
      aliases = builtins.listToAttrs (map (i: lib.nameValuePair i.alias i.ref) items);
      roleAliases = lib.mapAttrs (_: is: builtins.listToAttrs (map (i: lib.nameValuePair i.tier i.alias) is)) (lib.groupBy (i: i.name) roleItems);
      ladderAliases = lib.genAttrs tiers (t: map (i: i.alias) (builtins.filter (i: i.tier == t) ladderItems));
      errors = lib.unique (lt.errors ++ nameErrors ++ lib.concatMap (r: r.errors) roles ++ cellErrors ++ slotErrors ++ collisionErrors);
    };
in {
  inherit resolveCell aliasTable thinkingLevels;
}

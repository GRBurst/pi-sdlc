# Home Manager evaluated as its modules/default.nix does (`rawModule`), without
# `moduleChecks`: that wrapper throws on the first failed assertion, and the cases
# read config.assertions themselves (pattern: pi-task-router checks/lib/hm-eval.nix).
# pi-sdlc's options live next to pi-setup's, so every evaluation imports pi-setup's
# module (`setupModule`) and the module under test (`homeModule`).
{
  lib,
  pkgs,
  home-manager,
  homeModule,
  setupModule,
}: let
  hmLib = import "${home-manager}/modules/lib/stdlib-extended.nix" lib;
  hmModules = import "${home-manager}/modules/modules.nix" {
    inherit pkgs;
    lib = hmLib;
    check = true;
  };
  user = {
    home.username = "u";
    home.homeDirectory = "/home/u";
    home.stateVersion = "26.05";
  };
  evalWith = modules:
    hmLib.evalModules {
      modules = modules ++ [user] ++ hmModules;
      class = "homeManager";
      specialArgs.modulesPath = "${home-manager}/modules";
    };
in {
  # The config of a case module, with pi-setup's module and the module under test.
  eval = module: (evalWith [setupModule homeModule module]).config;
  # The option declarations, for checks on an option's type and flags.
  options = module: (evalWith [setupModule homeModule module]).options;
}

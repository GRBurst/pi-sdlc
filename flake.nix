{
  description = "pi-sdlc: a test-driven development workflow for the pi coding agent on pi-extensible-workflows, as a Home Manager module";

  inputs = {
    # A consumer makes these follow its own inputs.
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";

    # Checks only: the module-evaluation cases evaluate Home Manager.
    home-manager = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    # The pi module: the extension registry pi-sdlc registers into
    # (`programs.pi.extensions`) and the agent dir. Checks only: the consumer
    # imports both modules.
    pi-setup = {
      url = "github:GRBurst/pi-setup";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.home-manager.follows = "home-manager";
    };
  };

  outputs = {
    self,
    nixpkgs,
    home-manager,
    pi-setup,
  }: let
    system = "x86_64-linux";
    pkgs = nixpkgs.legacyPackages.${system};
    pew = pkgs.callPackage ./packages/pew/package.nix {};
    allChecks = import ./checks {
      inherit pkgs pew home-manager;
      homeModule = self.homeModules.default;
      setupModule = pi-setup.homeModules.default;
    };
  in {
    # The module `programs.piSdlc`; it sets options of pi-setup's
    # `homeModules.default`, which the consumer imports next to it.
    homeModules.default = {
      key = "pi-sdlc#homeModules.default";
      imports = [./modules];
    };

    packages.${system} = {
      inherit pew;
      pi-sdlc = pkgs.callPackage ./packages/pi-sdlc/package.nix {inherit pew;};
    };

    # Nix checks (checks/default.nix); the plants are not checks.
    checks.${system} = allChecks.checks;
    legacyPackages.${system}.plants = allChecks.plants;

    formatter.${system} = pkgs.alejandra;

    devShells.${system}.default = pkgs.mkShell {
      packages = with pkgs; [nodejs typescript git jq coreutils];
    };
  };
}

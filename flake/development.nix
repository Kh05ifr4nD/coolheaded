{
  inputs,
  packages,
  pkgsFor,
  systems,
}:
inputs.flakeParts.lib.mkFlake { inherit inputs; } {
  imports = [
    inputs.gitHooksNix.flakeModule
    inputs.treefmtNix.flakeModule
  ];

  inherit systems;

  perSystem =
    {
      config,
      pkgs,
      system,
      ...
    }:
    {
      _module.args.pkgs = pkgsFor.${system};
      packages = packages.${system};
      checks =
        import ./checks.nix {
          inherit inputs pkgs;
          inherit (config) packages;
          inherit (pkgs) lib;
        }
        // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isDarwin {
          # A Darwin sandbox cannot install a second sandbox profile. CI runs the host probes separately.
          pre-commit = pkgs.lib.mkForce (
            config.pre-commit.settings.run.overrideAttrs { COOLHEADED_TEST_TASK = "test:build"; }
          );
        };
      devShells.default = import ./devShell.nix { inherit config pkgs; };
      pre-commit.settings = import ./gitHooks.nix { inherit config pkgs; };
      treefmt = import ./treefmt.nix { inherit config pkgs; };
    };
}

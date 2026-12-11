{ config, pkgs }:

pkgs.mkShellNoCC {
  packages = (
    with config;
    pre-commit.settings.enabledPackages
    ++ [ treefmt.build.wrapper ]
    ++ [
      (import ./testSandbox.nix { inherit pkgs; })
      pkgs.cue
      pkgs.bun
      pkgs.git
    ]
  );

  shellHook = ''
    export COOLHEADED_CUE="${pkgs.cue}/bin/cue"
    export COOLHEADED_BUN="${pkgs.bun}/bin/bun"
    export COOLHEADED_GIT="${pkgs.git}/bin/git"

    ${config.pre-commit.shellHook}

    bun install --frozen-lockfile --ignore-scripts
  '';
}

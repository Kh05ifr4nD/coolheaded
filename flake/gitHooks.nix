{ config, pkgs }:

let
  # Oxlint >=1.95.0 requires tsgolint >=7.0.2008 (npm/oxlint/package.json).
  # Retire this workaround once nixpkgs supplies a compatible backend.
  oxlint =
    if
      pkgs.lib.versionAtLeast pkgs.oxlint.version "1.95.0"
      && pkgs.lib.versionOlder pkgs.tsgolint.version "7.0.2008"
    then
      let
        tsgolint = pkgs.tsgolint.overrideAttrs (
          finalAttrs: previousAttrs: {
            version = "7.0.2008";
            src = pkgs.fetchFromGitHub {
              owner = "oxc-project";
              repo = "tsgolint";
              tag = "v${finalAttrs.version}";
              hash = "sha256-RdQirmCLPYpALsnrbprS4t/D/9dhsg6nUEjxkvCSmCc=";
              fetchSubmodules = true;
            };
            patches = previousAttrs.patches ++ [
              (finalAttrs.src + "/patches/0007-perf-batch-selected-file-declaration-diagnostics.patch")
            ];
            vendorHash = "sha256-Xt3Coh+Q2VneVz+PfnT80sN9FAlMZbvPWxYWQUuGXYo=";
          }
        );
      in
      pkgs.symlinkJoin {
        name = "oxlint-${pkgs.oxlint.version}";
        paths = [ pkgs.oxlint ];
        nativeBuildInputs = [ pkgs.makeBinaryWrapper ];
        postBuild = ''
          wrapProgram "$out/bin/oxlint" \
            --set OXLINT_TSGOLINT_PATH "${pkgs.lib.getExe tsgolint}"
        '';
        inherit (pkgs.oxlint) meta;
      }
    else
      pkgs.oxlint;

  denoDependencies = import ./denoDependencies.nix {
    inherit pkgs;
    inherit (pkgs) lib;
    deno = pkgs.deno;
  };

  preCommitRootSrc =
    pkgs.runCommand "coolheaded-pre-commit-source" { nativeBuildInputs = [ pkgs.deno ]; }
      ''
        cp -a ${pkgs.lib.cleanSource ../.} "$out"
        chmod -R u+w "$out"
        cp -a ${denoDependencies}/node_modules "$out/node_modules"
        mkdir -p "$out/.generated"
        deno types > "$out/.generated/deno.d.ts"
      '';

  denoTaskHook =
    task: extraPackages:
    let
      command = pkgs.writeShellScript "coolheaded-deno-task" ''
        export COOLHEADED_CUE=${pkgs.cue}/bin/cue
        export COOLHEADED_DENO=${pkgs.deno}/bin/deno
        export COOLHEADED_GIT=${pkgs.git}/bin/git
        export COOLHEADED_GIT_DIR="$(${pkgs.git}/bin/git rev-parse --path-format=absolute --git-common-dir)"
        exec ${pkgs.deno}/bin/deno task ${task} "$@"
      '';
    in
    {
      enable = true;
      package = pkgs.deno;
      extraPackages = extraPackages ++ [ pkgs.git ];
      entry = "${command}";
      pass_filenames = false;
      always_run = true;
    };

  appendDco = pkgs.writeShellApplication {
    name = "append-dco";
    runtimeInputs = [ pkgs.git ];
    text = ''
      set -eu

      commitMessageFile="$1"
      ident="$(git var GIT_COMMITTER_IDENT)"
      signer="''${ident%%>*}>"

      git interpret-trailers \
        --in-place \
        --if-exists addIfDifferent \
        --if-missing add \
        --trailer "Signed-off-by: $signer" \
        "$commitMessageFile"
    '';
  };
in

{
  rootSrc = pkgs.lib.mkForce preCommitRootSrc;

  hooks = {
    appendDco = {
      enable = true;
      name = "Append DCO sign-off";
      package = appendDco;
      entry = pkgs.lib.getExe appendDco;
      stages = [ "prepare-commit-msg" ];
    };

    denoCheck = denoTaskHook "check" [ pkgs.cue ];
    denoTest = denoTaskHook "test:runtime" [ pkgs.cue ];

    denolint = {
      enable = true;
      package = pkgs.deno;
      pass_filenames = false;
      always_run = true;
      settings.configPath = "deno.jsonc";
    };

    actionlint = {
      enable = true;
      package = pkgs.actionlint;
    };

    deadnix = {
      enable = true;
      package = pkgs.deadnix;
    };

    oxlint = {
      enable = true;
      package = oxlint;
      pass_filenames = false;
      settings = {
        configPath = ".oxlintrc.jsonc";
        tsconfig = "tsconfig.json";
        typeAware = true;
        typeCheck = true;
      };
    };

    shellcheck = {
      enable = true;
      package = pkgs.shellcheck;
      files = "^(lib/package|packages/furyBrowser/script/checkMacos)\\.sh$";
    };

    treefmt = {
      enable = true;
      packageOverrides.treefmt = config.treefmt.build.wrapper;
    };
  };
}

{ config, pkgs }:

let
  # Oxlint's npm peer dependency outran nixpkgs. Use the upstream backend only during the gap.
  minimumTsgolint = "7.0.2008";
  oxlint =
    if
      pkgs.lib.versionAtLeast pkgs.oxlint.version "1.95.0"
      && pkgs.lib.versionOlder pkgs.tsgolint.version minimumTsgolint
    then
      let
        inherit (pkgs.stdenv.hostPlatform) system;
        inherit (builtins.fromJSON (builtins.readFile ../lib/ts/system/targets.json)) targets;
        platform =
          (pkgs.lib.findFirst (
            target: target.system == system
          ) (throw "Missing npm target for ${system}") targets).npmReleaseTarget;
        hashes = {
          darwin-arm64 = "sha512-RXcQ439KXqspwHtw39825cyFmvrkOa1AA2CnqFNNG0pVJB0FdhpfQZsDLjRc/3Mt/uEG0MWOG50Hl09J2Ra9UA==";
          linux-arm64 = "sha512-CmheyZowc+sbXlZ2ksFrbqR6Mnu+HHheZZKTP3FpDBe64eCp6DzSrjcR2VHRj6mC2UKF1ZO0J8Z1e9Bgji4kKw==";
          linux-x64 = "sha512-7by4bup5rF9q7i19G6zPDXgywBi3tFB6jGzefoc/BfleNS0Q/eleYpD2SDLmsXzN2hFpDrfAskx7H0WnUtKbtQ==";
        };
        backend = pkgs.fetchurl {
          url = "https://registry.npmjs.org/@oxlint-tsgolint/${platform}/-/${platform}-${minimumTsgolint}.tgz";
          hash = hashes.${platform};
        };
      in
      pkgs.symlinkJoin {
        name = "oxlint-${pkgs.oxlint.version}";
        paths = [ pkgs.oxlint ];
        nativeBuildInputs = [ pkgs.makeBinaryWrapper ];
        postBuild = ''
          mkdir -p "$out/libexec"
          tar -xzf ${backend} --strip-components=1 -C "$out/libexec" package/tsgolint package/LICENSE
          wrapProgram "$out/bin/oxlint" \
            --set OXLINT_TSGOLINT_PATH "$out/libexec/tsgolint"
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

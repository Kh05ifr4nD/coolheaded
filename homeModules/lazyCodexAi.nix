{ self }:

{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.programs.lazyCodexAi;
  statePackage = "state/lazycodex-ai-package";
  stateInstallFingerprint = "state/lazycodex-ai-install-fingerprint";
  stateCodexHome = "state/lazycodex-ai-codex-home";
  codexHome = config.home.sessionVariables.CODEX_HOME or "${config.home.homeDirectory}/.codex";
  pluginManifest =
    if cfg.package ? version then
      "${codexHome}/plugins/cache/sisyphuslabs/omo/${cfg.package.version}/.codex-plugin/plugin.json"
    else
      null;
  installArguments = [
    "${cfg.package}/bin/lazycodex-ai"
    "install"
    "--no-tui"
  ]
  ++ lib.optional (cfg.codexAutonomous == true) "--codex-autonomous"
  ++ lib.optional (cfg.codexAutonomous == false) "--no-codex-autonomous";
  installFingerprint = builtins.hashString "sha256" (
    builtins.toJSON { inherit codexHome installArguments; }
  );
  withIsolatedProject = command: ''
    (
      lazyCodexAiProject="$(mktemp -d "''${TMPDIR:-/tmp}/lazycodex-ai-project.XXXXXX")"
      trap 'rm -rf "$lazyCodexAiProject"' EXIT
      # Project cleanup walks up to the nearest Git root, even with OMO_CODEX_PROJECT set.
      mkdir "$lazyCodexAiProject/.git"
      export DO_NOT_TRACK=1
      ${command}
    )
  '';
in
{
  options.programs.lazyCodexAi = {
    enable = lib.mkEnableOption "LazyCodex AI";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.lazyCodexAi;
      defaultText = lib.literalExpression "inputs.coolheaded.packages.\${pkgs.stdenv.hostPlatform.system}.lazyCodexAi";
      description = "LazyCodex AI package to install and use for lifecycle operations.";
    };

    cleanupOnDisable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = ''
        Run the package version recorded by the previous Home Manager
        generation to remove LazyCodex-managed plugin state when this module
        transitions from enabled to disabled. Imperative installations that
        were never enabled through this module are left untouched.
      '';
    };

    codexAutonomous = lib.mkOption {
      type = lib.types.nullOr lib.types.bool;
      default = null;
      description = ''
        Whether the installer writes its autonomous Codex permission defaults.
        Null omits both CLI flags and follows the packaged LazyCodex behavior;
        true passes --codex-autonomous; false passes --no-codex-autonomous.
        Values declared through programs.codex.settings are merged after
        installation by Home Manager's codexMutableSettings activation and
        therefore remain authoritative.
      '';
    };

    context7 = lib.mkOption {
      type = lib.types.nullOr lib.types.bool;
      default = null;
      description = ''
        Whether the OMO Context7 MCP server is enabled. Null leaves the leaf
        unmanaged and follows the packaged LazyCodex behavior. True or false
        declares the leaf through programs.codex.settings. A direct user value
        in programs.codex.settings has higher priority.
      '';
    };
  };

  config = lib.mkMerge [
    {
      home.activation.lazyCodexAi = {
        after = [ "linkGeneration" ];
        before = [ "codexMutableSettings" ];
        data =
          if cfg.enable then
            withIsolatedProject ''
              previousGeneration="''${oldGenPath:-}"
              previousFingerprint="$previousGeneration/${stateInstallFingerprint}"
              pluginCache=${lib.escapeShellArg "${codexHome}/plugins/cache/sisyphuslabs/omo"}
              previousInstallFingerprint=
              if [[ -r "$previousFingerprint" ]]; then
                IFS= read -r previousInstallFingerprint < "$previousFingerprint"
              fi

              if [[ "$previousInstallFingerprint" != ${lib.escapeShellArg installFingerprint} || ! -d "$pluginCache"${
                lib.optionalString (pluginManifest != null) " || ! -s ${lib.escapeShellArg pluginManifest}"
              } ]]; then
                run env \
                  CODEX_HOME=${lib.escapeShellArg codexHome} \
                  OMO_CODEX_PROJECT="$lazyCodexAiProject" \
                  ${lib.escapeShellArgs installArguments}
              fi
            ''
          else
            lib.optionalString cfg.cleanupOnDisable (withIsolatedProject ''
              previousGeneration="''${oldGenPath:-}"
              previousPackage="$previousGeneration/${statePackage}"
              previousCodexHomeFile="$previousGeneration/${stateCodexHome}"
              if [[ -n "$previousGeneration" && -x "$previousPackage/bin/lazycodex-ai" && -r "$previousCodexHomeFile" ]]; then
                IFS= read -r previousCodexHome < "$previousCodexHomeFile"
                [[ "$previousCodexHome" = /* ]]
                run env \
                  CODEX_HOME="$previousCodexHome" \
                  OMO_CODEX_PROJECT="$lazyCodexAiProject" \
                  "$previousPackage/bin/lazycodex-ai" uninstall --json
              fi
            '');
      };
    }

    (lib.mkIf cfg.enable {
      assertions = [
        {
          assertion = !(config.home.activation ? codexImmutableSettings);
          message = "LazyCodex requires programs.codex.mutableSettings when Home Manager writes Codex settings.";
        }
        {
          assertion = lib.hasPrefix "/" codexHome && !lib.hasInfix "\n" codexHome;
          message = "LazyCodex requires an absolute, single-line CODEX_HOME.";
        }
        {
          assertion = config.programs.codex.enable;
          message = "`programs.lazyCodexAi.enable` requires `programs.codex.enable`";
        }
      ];

      programs.codex = {
        enable = lib.mkDefault true;
        mutableSettings = lib.mkDefault true;
        settings = lib.mkIf (cfg.context7 != null) {
          plugins."omo@sisyphuslabs".mcp_servers.context7.enabled = lib.mkDefault cfg.context7;
        };
      };

      home = {
        packages = [ cfg.package ];
        extraBuilderCommands = lib.mkAfter ''
          mkdir -p "$out/state"
          ln -s ${cfg.package} "$out/${statePackage}"
          printf '%s\n' ${lib.escapeShellArg installFingerprint} > "$out/${stateInstallFingerprint}"
          printf '%s\n' ${lib.escapeShellArg codexHome} > "$out/${stateCodexHome}"
        '';
      };
    })
  ];
}

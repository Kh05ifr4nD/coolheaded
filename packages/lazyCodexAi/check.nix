{
  homeManager,
  lib,
  package,
  pkgs,
  ...
}:

let
  system = pkgs.stdenv.hostPlatform.system;
  testHome = "/tmp/lazycodex-ai-home-module-${
    builtins.substring 0 12 (builtins.hashString "sha256" package.outPath)
  }";
  codexHome = "${testHome}/.codex";
  statePackage = "state/lazycodex-ai-package";
  stateInstallFingerprint = "state/lazycodex-ai-install-fingerprint";
  stateCodexHome = "state/lazycodex-ai-codex-home";

  lazyCodexAiModule = import ../../homeModules/lazyCodexAi.nix {
    self.packages.${system}.lazyCodexAi = package;
  };
  mkEvaluation =
    module:
    homeManager.lib.homeManagerConfiguration {
      inherit pkgs;
      modules = [
        lazyCodexAiModule
        {
          home = {
            homeDirectory = testHome;
            username = "lazycodex-test";
            stateVersion = "26.05";
          };
        }
        module
      ];
    };

  activeEvaluation = mkEvaluation {
    programs.lazyCodexAi = {
      enable = true;
      codexAutonomous = false;
      context7 = false;
    };
  };
  defaultEvaluation = mkEvaluation { programs.lazyCodexAi.enable = true; };
  autonomousEvaluation = mkEvaluation {
    programs.lazyCodexAi = {
      enable = true;
      codexAutonomous = true;
      context7 = true;
    };
  };
  userOverrideEvaluation = mkEvaluation {
    programs = {
      lazyCodexAi = {
        enable = true;
        context7 = false;
      };
      codex.settings.plugins."omo@sisyphuslabs".mcp_servers.context7.enabled = true;
    };
  };
  xdgEvaluation = mkEvaluation {
    home.preferXdgDirectories = true;
    programs.lazyCodexAi = {
      enable = true;
      codexAutonomous = false;
      context7 = false;
    };
  };
  disabledEvaluation = mkEvaluation { programs.codex.enable = true; };
  retainedEvaluation = mkEvaluation { programs.lazyCodexAi.cleanupOnDisable = false; };
  failingPackage = pkgs.writeShellApplication {
    name = "lazycodex-ai";
    text = "exit 23";
  };
  failingEvaluation = mkEvaluation {
    programs.lazyCodexAi = {
      enable = true;
      package = failingPackage;
    };
  };
  countingPackage = pkgs.writeShellApplication {
    name = "lazycodex-ai";
    derivationArgs.version = package.version;
    text = ''
      printf '%s\n' "$*" >> "''${LAZYCODEX_AI_TEST_INVOCATIONS:?}"
      exec ${package}/bin/lazycodex-ai "$@"
    '';
  };
  idempotentEvaluation = mkEvaluation {
    programs.lazyCodexAi = {
      enable = true;
      package = countingPackage;
    };
  };
  activeConfig = activeEvaluation.config;
  disabledConfig = disabledEvaluation.config;
  activeLazyActivation = activeConfig.home.activation.lazyCodexAi;
  defaultLazyActivation = defaultEvaluation.config.home.activation.lazyCodexAi;
  autonomousLazyActivation = autonomousEvaluation.config.home.activation.lazyCodexAi;
  retainedLazyActivation = retainedEvaluation.config.home.activation.lazyCodexAi;

  immutableSettings = mkEvaluation {
    programs.lazyCodexAi = {
      enable = true;
      context7 = false;
    };
    programs.codex.mutableSettings = false;
  };
  commonAssertions = [
    (!(builtins.tryEval immutableSettings.activationPackage.drvPath).success)
    (lib.all (assertion: assertion.assertion) activeConfig.assertions)
    activeConfig.programs.codex.enable
    (activeConfig.programs.codex.package == pkgs.codex)
    (lib.elem package activeConfig.home.packages)
    (lib.elem pkgs.codex activeConfig.home.packages)
    (activeEvaluation.options.programs.codex ? settings)
    activeConfig.programs.codex.mutableSettings
    (lib.hasInfix "CODEX_HOME=${codexHome}" activeLazyActivation.data)
    (lib.hasInfix "${testHome}/.config/codex" xdgEvaluation.config.home.activation.lazyCodexAi.data)
    (!(activeEvaluation.options.programs.codex ? config))
    (
      activeConfig.programs.codex.settings.plugins."omo@sisyphuslabs".mcp_servers.context7.enabled
      == false
    )
    (
      userOverrideEvaluation.config.programs.codex.settings.plugins."omo@sisyphuslabs".mcp_servers.context7.enabled
      == true
    )
    (
      autonomousEvaluation.config.programs.codex.settings.plugins."omo@sisyphuslabs".mcp_servers.context7.enabled
      == true
    )
    (
      !lib.hasAttrByPath [
        "plugins"
        "omo@sisyphuslabs"
        "mcp_servers"
        "context7"
      ] defaultEvaluation.config.programs.codex.settings
    )
    (activeEvaluation.options.programs.lazyCodexAi ? context7)
    (lib.hasInfix "--no-codex-autonomous" activeLazyActivation.data)
    (!lib.hasInfix "--codex-autonomous" defaultLazyActivation.data)
    (!lib.hasInfix "--no-codex-autonomous" defaultLazyActivation.data)
    (lib.hasInfix "--codex-autonomous" autonomousLazyActivation.data)
    (!lib.hasInfix "uninstall" retainedLazyActivation.data)
    (lib.hasInfix "OMO_CODEX_PROJECT=" activeLazyActivation.data)
    (activeLazyActivation.after == [ "linkGeneration" ])
    (activeLazyActivation.before == [ "codexMutableSettings" ])
    (activeConfig.home.activation.codexMutableSettings.after == [ "linkGeneration" ])
    (!(defaultEvaluation.config.home.activation ? codexMutableSettings))
    (!(activeEvaluation.options.programs.lazyCodexAi ? gitBash))
    (!(activeEvaluation.options.programs.lazyCodexAi ? gitBashEnabled))
  ];

  mkActivationScript =
    name: data:
    pkgs.writeShellScript name ''
      set -euo pipefail

      parentTrapSentinel="''${TMPDIR:-/tmp}/${name}-parent-trap"
      trap 'touch "$parentTrapSentinel"' EXIT
      parentExitTrap="$(trap -p EXIT)"

      run() {
        "$@"
      }

      if (( $# >= 1 )); then
        oldGenPath="$1"
      fi
      if (( $# >= 2 )); then
        newGenPath="$2"
      fi
      ${data}

      test "$(trap -p EXIT)" = "$parentExitTrap"
      trap - EXIT
    '';

  activeLazyScript = mkActivationScript "activate-lazycodex-ai" activeLazyActivation.data;
  disabledLazyScript = mkActivationScript "deactivate-lazycodex-ai" disabledConfig.home.activation.lazyCodexAi.data;
  failingLazyScript = mkActivationScript "activate-lazycodex-ai-failing" failingEvaluation.config.home.activation.lazyCodexAi.data;
  idempotentLazyScript = mkActivationScript "activate-lazycodex-ai-idempotent" idempotentEvaluation.config.home.activation.lazyCodexAi.data;
  runCheck = if pkgs.stdenv.hostPlatform.isDarwin then pkgs.runCommandCC else pkgs.runCommand;
  darwinAppServer = import ../../lib/nix/codexDarwinAppServer.nix {
    inherit lib pkgs;
    codex = pkgs.codex;
  };
in
{
  lazyCodexAiHomeModule =
    assert lib.all (assertion: assertion) commonAssertions;
    runCheck "lazycodex-ai-home-module-check" { } ''
      ${darwinAppServer}
      derivationOutput="$out"
      activeGeneration="$TMPDIR/active-generation"
      defaultGeneration="$TMPDIR/default-generation"
      disabledGeneration="$TMPDIR/disabled-generation"
      configFile="${codexHome}/config.toml"
      pluginCache="${codexHome}/plugins/cache/sisyphuslabs/omo"

      rm -rf ${testHome}
      mkdir -p "$activeGeneration" "$defaultGeneration" "$disabledGeneration" ${testHome}

      out="$activeGeneration"
      ${activeConfig.home.extraBuilderCommands}
      test -x "$activeGeneration/${statePackage}/bin/lazycodex-ai"
      test -s "$activeGeneration/${stateInstallFingerprint}"
      test "$(cat "$activeGeneration/${stateCodexHome}")" = ${lib.escapeShellArg codexHome}

      HOME=${testHome} ${activeLazyScript}
      test ! -e "$TMPDIR/activate-lazycodex-ai-parent-trap"
      test -d "$pluginCache"
      test -f "$configFile"
      test -w "$configFile"
      ${activeConfig.home.activation.codexMutableSettings.data}
      sed -n '/^\[plugins\."omo@sisyphuslabs"\.mcp_servers\.context7\]$/,/^\[/p' "$configFile" \
        | grep -Fx 'enabled = false'

      HOME=${testHome} ${activeLazyScript} "$activeGeneration" "$activeGeneration"
      sed -n '/^\[plugins\."omo@sisyphuslabs"\.mcp_servers\.context7\]$/,/^\[/p' "$configFile" \
        | grep -Fx 'enabled = false'

      idempotentGeneration="$TMPDIR/idempotent-generation"
      idempotentInvocations="$TMPDIR/idempotent-invocations"
      mkdir -p "$idempotentGeneration"
      out="$idempotentGeneration"
      ${idempotentEvaluation.config.home.extraBuilderCommands}
      HOME=${testHome} LAZYCODEX_AI_TEST_INVOCATIONS="$idempotentInvocations" \
        ${idempotentLazyScript} "" "$idempotentGeneration"
      HOME=${testHome} LAZYCODEX_AI_TEST_INVOCATIONS="$idempotentInvocations" \
        ${idempotentLazyScript} "$idempotentGeneration" "$idempotentGeneration"
      mapfile -t idempotentInvocationLines < "$idempotentInvocations"
      test "''${#idempotentInvocationLines[@]}" -eq 1
      test "''${idempotentInvocationLines[0]}" = "install --no-tui"

      rm -rf "$pluginCache"
      HOME=${testHome} LAZYCODEX_AI_TEST_INVOCATIONS="$idempotentInvocations" \
        ${idempotentLazyScript} "$idempotentGeneration" "$idempotentGeneration"
      mapfile -t idempotentInvocationLines < "$idempotentInvocations"
      test "''${#idempotentInvocationLines[@]}" -eq 2

      rm "${codexHome}/plugins/cache/sisyphuslabs/omo/${package.version}/.codex-plugin/plugin.json"
      HOME=${testHome} LAZYCODEX_AI_TEST_INVOCATIONS="$idempotentInvocations" \
        ${idempotentLazyScript} "$idempotentGeneration" "$idempotentGeneration"
      mapfile -t idempotentInvocationLines < "$idempotentInvocations"
      test "''${#idempotentInvocationLines[@]}" -eq 3
      test -s "${codexHome}/plugins/cache/sisyphuslabs/omo/${package.version}/.codex-plugin/plugin.json"

      out="$defaultGeneration"
      ${defaultEvaluation.config.home.extraBuilderCommands}
      HOME=${testHome} ${mkActivationScript "activate-lazycodex-ai-default" defaultLazyActivation.data} \
        "$activeGeneration" "$defaultGeneration"
      sed -n '/^\[plugins\."omo@sisyphuslabs"\.mcp_servers\.context7\]$/,/^\[/p' "$configFile" \
        | grep -Fx 'enabled = true'

      HOME=${testHome} ${mkActivationScript "reactivate-lazycodex-ai-default" defaultLazyActivation.data} \
        "$defaultGeneration" "$defaultGeneration"
      sed -n '/^\[plugins\."omo@sisyphuslabs"\.mcp_servers\.context7\]$/,/^\[/p' "$configFile" \
        | grep -Fx 'enabled = true'

      out="$disabledGeneration"
      ${disabledConfig.home.extraBuilderCommands}
      test ! -e "$disabledGeneration/${statePackage}"

      HOME=${testHome} ${disabledLazyScript} "$activeGeneration" "$disabledGeneration"
      test ! -e "$pluginCache"
      ! grep -F 'mcp_servers.context7' "$configFile"

      xdgGeneration="$TMPDIR/xdg-generation"
      xdgCodexHome=${lib.escapeShellArg "${testHome}/.config/codex"}
      xdgPluginCache="$xdgCodexHome/plugins/cache/sisyphuslabs/omo"
      mkdir -p "$xdgGeneration" "${codexHome}/plugins/cache/sisyphuslabs/omo"
      touch "${codexHome}/plugins/cache/sisyphuslabs/omo/manual-marker"
      out="$xdgGeneration"
      ${xdgEvaluation.config.home.extraBuilderCommands}
      test "$(cat "$xdgGeneration/${stateCodexHome}")" = "$xdgCodexHome"
      test "$(cat "$xdgGeneration/${stateInstallFingerprint}")" != \
        "$(cat "$activeGeneration/${stateInstallFingerprint}")"
      HOME=${testHome} ${mkActivationScript "activate-lazycodex-ai-xdg" xdgEvaluation.config.home.activation.lazyCodexAi.data} \
        "" "$xdgGeneration"
      test -d "$xdgPluginCache"
      HOME=${testHome} ${disabledLazyScript} "$xdgGeneration" "$disabledGeneration"
      test ! -e "$xdgPluginCache"
      rm "$xdgGeneration/${stateCodexHome}"
      HOME=${testHome} ${disabledLazyScript} "$xdgGeneration" "$disabledGeneration"
      test -e "${codexHome}/plugins/cache/sisyphuslabs/omo/manual-marker"

      failureTmp="$TMPDIR/failing-activation"
      mkdir -p "$failureTmp"
      if HOME=${testHome} TMPDIR="$failureTmp" ${failingLazyScript}; then
        echo "failing LazyCodex activation unexpectedly succeeded" >&2
        exit 1
      fi
      test -e "$failureTmp/activate-lazycodex-ai-failing-parent-trap"
      for candidate in "$failureTmp"/lazycodex-ai-project.*; do
        if [[ -e "$candidate" ]]; then
          echo "failing LazyCodex activation leaked its temporary project" >&2
          exit 1
        fi
      done

      rm -rf ${testHome}
      touch "$derivationOutput"
    '';
}

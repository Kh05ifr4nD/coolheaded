{
  homeManager,
  lib,
  pkgs,
  paseoModule,
}:

let
  homeDirectory = "/tmp/Paseo's test home-${
    builtins.substring 0 12 (builtins.hashFile "sha256" ./paseoActivation.nix)
  }";
  evaluate =
    preferences:
    (homeManager.lib.homeManagerConfiguration {
      inherit pkgs;
      modules = [
        paseoModule
        {
          home = {
            inherit homeDirectory;
            username = "paseo-test";
            stateVersion = "26.05";
          };
          programs.paseo = {
            enable = true;
            package = null;
          };
          xdg.configHome = "${homeDirectory}/xdg";
        }
        preferences
      ];
    }).config;

  json = pkgs.formats.json { };
  initialDesktop = json.generate "paseo-existing-desktop.json" {
    version = 1;
    settings.updates.mode = "automatic";
    settings.daemon = {
      manageBuiltInDaemon = true;
      keepRunningAfterQuit = true;
    };
    migrations.daemonStopOnQuitDefaultApplied = true;
  };
  initialDaemon = json.generate "paseo-existing-daemon.json" {
    version = 1;
    agents.resumeOnStartup = false;
    agents.providers.pi.enabled = false;
    agents.skills.selection = {
      mode = "custom";
      skills = [ "test" ];
    };
    features.dictation.stt = {
      provider = "openai";
      confidenceThreshold = 0.5;
    };
    features.voiceMode.tts = {
      provider = "local";
      speed = 1.5;
    };
    daemon.tools.enabled = true;
  };
  managed = evaluate {
    services.paseo = {
      enable = true;
      settings = {
        agents.resumeOnStartup = true;
        agents.skills.selection.mode = "all";
        features.dictation.stt.provider = "local";
        features.voiceMode.tts.provider = "local";
      };
    };
    programs.paseo.settings = {
      updates.mode = "notify";
      notifications.playSound = false;
      releaseChannel = "nightly";
    };
  };

  configDir = if pkgs.stdenv.hostPlatform.isDarwin then "Library/Application Support" else "xdg";
  desktopPath = lib.escapeShellArg "${homeDirectory}/${configDir}/Paseo/desktop-settings.json";
  daemonPath = lib.escapeShellArg "${managed.services.paseo.dataDir}/config.json";
in
assert !((evaluate { services.paseo.enable = true; }).home.activation ? paseoSettings);
''
  testHome=${lib.escapeShellArg homeDirectory}
  mkdir -m700 "$testHome"
  trap 'rm -rf "$testHome"' EXIT
  install -Dm600 ${initialDesktop} ${desktopPath}
  install -Dm644 ${initialDaemon} ${daemonPath}
  for pass in 1 2; do
    ${managed.home.activation.paseoDesktopSettings.data}
    ${managed.home.activation.paseoSettings.data}
    jq -e '
      .version == 1 and
      .settings.updates.mode == "notify" and
      .settings.notifications.playSound == false and
      .settings.releaseChannel == "nightly" and
      .settings.daemon == {manageBuiltInDaemon: false, keepRunningAfterQuit: true} and
      .migrations.legacyRendererSettingsImported and .migrations.daemonStopOnQuitDefaultApplied
    ' ${desktopPath}
    jq -e '
      .version == 1 and .agents.resumeOnStartup == true and
      .agents.providers.pi.enabled == false and .daemon.tools.enabled == true and
      .agents.skills.selection == {mode: "all"} and
      .features.dictation.stt == {provider: "local"} and
      .features.voiceMode.tts == {provider: "local", speed: 1.5}
    ' ${daemonPath}
    test "$(stat -c %a ${daemonPath})" = 600
  done
''

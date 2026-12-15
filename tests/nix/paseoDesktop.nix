{
  homeManager,
  lib,
  pkgs,
  paseoModule,
  homeDirectory,
}:

let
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

  initial = (pkgs.formats.json { }).generate "paseo-existing-settings.json" {
    version = 1;
    settings.updates.mode = "automatic";
    settings.daemon = {
      manageBuiltInDaemon = true;
      keepRunningAfterQuit = true;
    };
    migrations.daemonStopOnQuitDefaultApplied = true;
  };
  managed = evaluate {
    services.paseo.enable = true;
    programs.paseo.settings.updates.mode = "automatic";
  };

  configDir = if pkgs.stdenv.hostPlatform.isDarwin then "Library/Application Support" else "xdg";
  settingsPath = "${homeDirectory}/${configDir}/Paseo/desktop-settings.json";
  checkSettings = lib.escapeShellArgs [
    (lib.getExe pkgs.jq)
    "-e"
    ''
      .version == 1 and
      .settings.updates.mode == "off" and
      .settings.daemon == {manageBuiltInDaemon: false, keepRunningAfterQuit: true} and
      .migrations.legacyRendererSettingsImported and .migrations.daemonStopOnQuitDefaultApplied
    ''
    settingsPath
  ];
in
assert managed.programs.paseo.settings.updates.mode == "off";
lib.concatLines [
  (lib.escapeShellArgs [
    "${pkgs.coreutils}/bin/install"
    "-Dm600"
    initial
    settingsPath
  ])
  managed.home.activation.paseoDesktopSettings.data
  checkSettings
  managed.home.activation.paseoDesktopSettings.data
  checkSettings
]

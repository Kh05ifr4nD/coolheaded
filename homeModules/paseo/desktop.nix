{
  config,
  lib,
  pkgs,
  ...
}:

let
  inherit (lib) mkIf mkOption;
  cfg = config.programs.paseo;
  json = pkgs.formats.json { };
  configHome =
    if pkgs.stdenv.hostPlatform.isDarwin then
      "${config.home.homeDirectory}/Library/Application Support"
    else
      config.xdg.configHome;

  # Match the preference migrations in Paseo's desktop-settings.ts.
  document = {
    inherit (cfg) settings;
    migrations =
      lib.optionalAttrs (cfg.settings ? releaseChannel || cfg.settings ? daemon.manageBuiltInDaemon) {
        legacyRendererSettingsImported = true;
      }
      // lib.optionalAttrs (cfg.settings ? daemon.keepRunningAfterQuit) {
        daemonStopOnQuitDefaultApplied = true;
      };
  };

  mergeSettings = lib.hm.generators.mkImpureConfigMerger {
    inherit pkgs;
    format = "json";
    path = "${configHome}/Paseo/desktop-settings.json";
    staticSettings = json.generate "paseo-desktop-settings.json" document;
    mode = "600";
    empty = "{}";
    jqOperation = ''
      if ($dynamic | type) != "object"
        or ($dynamic | has("version") and .version != 1)
        or ($dynamic | has("settings") and (.settings | type) != "object")
        or ($dynamic | has("migrations") and (.migrations | type) != "object")
      then error("Invalid or unsupported Paseo Desktop settings")
      else {version: 1} * $dynamic * $static end
    '';
  };
in
{
  options.programs.paseo = {
    enable = lib.mkEnableOption "Paseo Desktop";

    package = lib.mkPackageOption pkgs "Paseo Desktop" {
      default = [
        "paseo"
        "desktop"
      ];
      nullable = true;
      extraDescription = "Set to null to use an existing installation.";
    };

    settings = mkOption {
      type = lib.types.attrsOf json.type;
      default = { };
      example.notifications.playSound = false;
      description = ''
        Preferences merged into the settings object of {file}`Paseo/desktop-settings.json`
        at activation. Desktop can edit the file. Declared values and module
        defaults take precedence on each activation. Restart Desktop to reload changes.

        Home Manager sets `updates.mode` to `"off"` on every activation,
        including when {option}`programs.paseo.package` is null.

        Enabling {option}`services.paseo.enable` sets `daemon.manageBuiltInDaemon`
        to false by default. Set it to true to resume management in Desktop
        after disabling the service.
      '';
    };
  };

  config = mkIf cfg.enable {
    home.packages = mkIf (cfg.package != null) [ cfg.package ];

    programs.paseo.settings = {
      updates.mode = lib.mkForce "off";
      daemon = mkIf config.services.paseo.enable { manageBuiltInDaemon = lib.mkDefault false; };
    };

    home.activation.paseoDesktopSettings = mkIf (cfg.settings != { }) (
      lib.hm.dag.entryAfter [ "linkGeneration" ] mergeSettings
    );
  };
}

_:

{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.programs.dejaVu;
  toml = pkgs.formats.toml { };
  settingsFile = toml.generate "deja-config.toml" cfg.settings;
  isDarwin = pkgs.stdenv.hostPlatform.isDarwin;
  hasJobs = cfg.mcp.enable || cfg.embed.enable || cfg.sync.enable;
  deja = lib.getExe' cfg.package "deja";
  home = config.home.homeDirectory;
  agentConfig = {
    EnvironmentVariables = {
      PATH = "${config.home.profileDirectory}/bin:/usr/bin:/bin";
      XDG_CACHE_HOME = config.xdg.cacheHome;
      XDG_CONFIG_HOME = config.xdg.configHome;
      XDG_DATA_HOME = config.xdg.dataHome;
    };
    WorkingDirectory = home;
  };
  scheduleOptions = hours: minute: {
    hours = lib.mkOption {
      type = lib.types.nullOr (lib.types.nonEmptyListOf (lib.types.ints.between 0 23));
      default = hours;
      description = "Local hours when the job runs. Set to null to run every hour.";
    };

    minute = lib.mkOption {
      type = lib.types.ints.between 0 59;
      default = minute;
      description = "Minute of each scheduled hour when the job runs.";
    };
  };
  scheduledAgent = command: schedule: extraConfig: {
    enable = true;
    config =
      agentConfig
      // {
        LowPriorityIO = true;
        ProcessType = "Background";
        ProgramArguments = [
          deja
          command
        ];
        StartCalendarInterval = lib.mkDefault (
          if schedule.hours == null then
            { Minute = schedule.minute; }
          else
            map (hour: {
              Hour = hour;
              Minute = schedule.minute;
            }) (lib.unique schedule.hours)
        );
      }
      // extraConfig;
  };
in
{
  options.programs.dejaVu = {
    enable = lib.mkEnableOption "dejaVu";

    package = lib.mkOption {
      type = lib.types.nullOr lib.types.package;
      default = pkgs.deja-vu or null;
      defaultText = lib.literalExpression "pkgs.deja-vu or null";
      description = ''
        Package providing the `deja` executable. Set to null to manage only
        configuration for an existing installation.
      '';
    };

    settings = lib.mkOption {
      type = lib.types.attrsOf toml.type;
      default = { };
      description = ''
        Non-secret settings written to {file}`$XDG_CONFIG_HOME/deja/config.toml`.
        An empty set leaves the configuration file unmanaged.
      '';
    };

    mcp = {
      enable = lib.mkEnableOption "the dejaVu Unix socket MCP server on macOS";

      socketPath = lib.mkOption {
        type = lib.types.strMatching "/.+";
        default = "${config.xdg.cacheHome}/deja/mcp.sock";
        defaultText = lib.literalExpression ''"''${config.xdg.cacheHome}/deja/mcp.sock"'';
        description = "Absolute socket path clients use with `deja mcp --connect`.";
      };

      disableAutoIndex = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = "Disable automatic index refresh in the MCP server.";
      };
    };

    embed = {
      enable = lib.mkEnableOption "the macOS embedding job";
      schedule = scheduleOptions (lib.genList (hour: hour * 3) 8) 0;
    };

    sync = {
      enable = lib.mkEnableOption "bidirectional synchronization with registered SSH peers on macOS";
      schedule = scheduleOptions null 30;
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = !hasJobs || isDarwin;
        message = "The programs.dejaVu managed jobs are only supported on macOS.";
      }
      {
        assertion = !hasJobs || cfg.package != null;
        message = "The programs.dejaVu managed jobs require programs.dejaVu.package.";
      }
    ];

    home.packages = lib.optional (cfg.package != null) cfg.package;
    xdg.configFile."deja/config.toml" = lib.mkIf (cfg.settings != { }) { source = settingsFile; };

    launchd.agents = lib.mkIf (isDarwin && cfg.package != null) {
      deja-mcp = lib.mkIf cfg.mcp.enable {
        enable = true;
        restartTriggers = lib.optional (cfg.settings != { }) settingsFile;
        config = lib.recursiveUpdate agentConfig {
          EnvironmentVariables = lib.optionalAttrs cfg.mcp.disableAutoIndex { DEJA_NO_AUTO_INDEX = "1"; };
          KeepAlive = true;
          ProgramArguments = [
            deja
            "mcp"
            "--unix-socket"
            cfg.mcp.socketPath
          ];
          ThrottleInterval = 10;
        };
      };

      deja-embed = lib.mkIf cfg.embed.enable (
        scheduledAgent "embed" cfg.embed.schedule {
          StandardErrorPath = "${home}/Library/Logs/deja-embed.log";
        }
      );

      deja-sync = lib.mkIf cfg.sync.enable (scheduledAgent "sync" cfg.sync.schedule { });
    };
  };
}

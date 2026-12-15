{ ... }:

{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.paseo;
  jsonFormat = pkgs.formats.json { };
  settingsFile = jsonFormat.generate "paseo-config.json" cfg.settings;
  endpoint =
    address: port:
    "${
      if lib.hasInfix ":" address && !lib.hasPrefix "[" address then "[${address}]" else address
    }:${toString port}";
  reservedEnvironmentVariables = [
    "PASEO_NODE_ENV"
    "PASEO_HOME"
    "PASEO_HOSTNAMES"
    "PASEO_LISTEN"
    "PASEO_RELAY_ENABLED"
    "PASEO_RELAY_ENDPOINT"
    "PASEO_RELAY_PUBLIC_USE_TLS"
    "PASEO_RELAY_USE_TLS"
    "PATH"
  ];
  providerPath = lib.concatStringsSep ":" (
    lib.optional (cfg.extraPackages != [ ]) (lib.makeBinPath cfg.extraPackages)
    ++ lib.optionals cfg.inheritUserEnvironment [
      "${config.home.homeDirectory}/.nix-profile/bin"
      "${config.home.homeDirectory}/.local/bin"
      "${config.home.homeDirectory}/.local/state/nix/profile/bin"
      "/etc/profiles/per-user/${config.home.username}/bin"
    ]
    ++ [
      "/run/current-system/sw/bin"
      "/nix/var/nix/profiles/default/bin"
    ]
    ++ lib.optionals pkgs.stdenv.hostPlatform.isLinux [ "/run/wrappers/bin" ]
    ++ lib.optionals pkgs.stdenv.hostPlatform.isDarwin [ "/opt/homebrew/bin" ]
    ++ [
      "/usr/local/bin"
      "/usr/bin"
      "/bin"
      "/usr/sbin"
      "/sbin"
    ]
  );
  serviceEnvironment = {
    PASEO_NODE_ENV = "production";
    PASEO_HOME = cfg.dataDir;
    PASEO_LISTEN = endpoint cfg.listenAddress cfg.port;
    PASEO_RELAY_ENABLED = lib.boolToString cfg.relay.enable;
    PATH = providerPath;
  }
  // lib.optionalAttrs (cfg.hostnames == true) { PASEO_HOSTNAMES = "true"; }
  // lib.optionalAttrs (lib.isList cfg.hostnames && cfg.hostnames != [ ]) {
    PASEO_HOSTNAMES = lib.concatStringsSep "," cfg.hostnames;
  }
  // lib.optionalAttrs (cfg.relay.enable && cfg.relay.mode == "remote") {
    PASEO_RELAY_ENDPOINT = endpoint cfg.relay.host cfg.relay.port;
    PASEO_RELAY_USE_TLS = if cfg.relay.useTls then "true" else "false";
  }
  // lib.optionalAttrs (
    cfg.relay.enable && cfg.relay.mode == "remote" && cfg.relay.publicUseTls != null
  ) { PASEO_RELAY_PUBLIC_USE_TLS = if cfg.relay.publicUseTls then "true" else "false"; }
  // cfg.environment;
  serverArguments = [
    "${cfg.package}/bin/paseo-server"
  ]
  ++ lib.optional (!cfg.relay.enable) "--no-relay";
  startScript = pkgs.writeShellApplication {
    name = "paseo-start";
    text = ''
      ${pkgs.coreutils}/bin/install -d -m 0700 -- ${lib.escapeShellArg cfg.dataDir}
      ${lib.optionalString (cfg.settings != { }) ''
        configFile="$(${pkgs.coreutils}/bin/mktemp ${lib.escapeShellArg "${cfg.dataDir}/.config.json.XXXXXX"})"
        trap '${pkgs.coreutils}/bin/rm -f -- "$configFile"' EXIT
        ${pkgs.coreutils}/bin/install -m 0600 -- ${settingsFile} "$configFile"
        ${pkgs.coreutils}/bin/mv -fT -- "$configFile" ${lib.escapeShellArg "${cfg.dataDir}/config.json"}
        trap - EXIT
      ''}
      exec ${lib.escapeShellArgs serverArguments}
    '';
  };
  startCommand = "${startScript}/bin/paseo-start";
in
{
  imports = [
    ./paseo/desktop.nix
    (lib.mkRenamedOptionModule [ "services" "paseo" "allowedHosts" ] [ "services" "paseo" "hostnames" ])
  ];

  options.services.paseo = {
    enable = lib.mkEnableOption "Paseo headless daemon";

    package = lib.mkPackageOption pkgs "paseo" { };

    dataDir = lib.mkOption {
      type = lib.types.str;
      default = "${config.home.homeDirectory}/.paseo";
      defaultText = lib.literalExpression ''"\${config.home.homeDirectory}/.paseo"'';
      description = ''
        Absolute directory for Paseo state, configuration, and logs.
        Sets PASEO_HOME for both the service and Home Manager shell sessions,
        so the CLI connects to the same daemon.
      '';
    };

    settings = lib.mkOption {
      type = lib.types.attrsOf jsonFormat.type;
      default = { };
      description = ''
        Declarative content for {file}`$PASEO_HOME/config.json`. The daemon
        receives a writable regular file atomically replaced from these
        settings before every service start.

        Runtime mutations made by the CLI or app are overwritten on the next
        restart. Manage the file through this option or through Paseo, not
        both. Leave this option empty to let Paseo own the file completely.
        Do not put secrets here because Nix stores option values in the
        world-readable store.

        The schema is PersistedConfigSchema in Paseo's
        packages/server/src/server/persisted-config.ts.
      '';
      example = lib.literalExpression ''
        {
          daemon.mcp = {
            enabled = true;
            injectIntoAgents = false;
          };
        }
      '';
    };

    environment = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      description = ''
        Additional environment variables for the Paseo daemon. Values are
        stored in the Nix store, so do not put plaintext secrets here. Variables
        controlled by dedicated module options cannot be overridden here.
      '';
    };

    extraPackages = lib.mkOption {
      type = lib.types.listOf lib.types.package;
      default = [ ];
      description = ''
        Additional provider CLIs and tools to prepend to the daemon's PATH.
        These tools are included even when inheritUserEnvironment is false.
      '';
    };

    inheritUserEnvironment = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = ''
        Include the user's Nix profile and local bin directories in the
        daemon's PATH, so agents can find user-installed provider CLIs and
        tools. System paths and extraPackages are always included. Other
        variables can be supplied through environment.
      '';
    };

    hostnames = lib.mkOption {
      type = lib.types.either (lib.types.enum [ true ]) (lib.types.listOf lib.types.str);
      default = [ ];
      example = [
        ".example.com"
        "paseo.internal"
      ];
      description = ''
        Additional hostnames accepted by Paseo's DNS-rebinding protection,
        combined with those in the runtime configuration. Localhost and IP
        addresses are accepted automatically. A leading dot matches a domain
        and its subdomains; true accepts any hostname.
      '';
    };

    listenAddress = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = "Address for the Paseo daemon to bind to.";
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 6767;
      description = "Port for the Paseo daemon to listen on.";
    };

    relay = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = ''
          Whether to enable relay-based remote access. When false, Paseo runs
          with --no-relay and accepts only direct connections. This option
          takes precedence over daemon.relay.enabled in settings or the
          runtime configuration file.
        '';
      };

      mode = lib.mkOption {
        type = lib.types.enum [
          "hosted"
          "remote"
        ];
        default = "hosted";
        description = ''
          Relay endpoint selection. Hosted leaves the endpoint and TLS
          settings to Paseo's runtime configuration and upstream defaults.
          Remote overrides them with host, port, and useTls below.
        '';
      };

      host = lib.mkOption {
        type = lib.types.str;
        default = "";
        example = "relay.example.com";
        description = "Relay hostname, required when relay.mode is remote.";
      };

      port = lib.mkOption {
        type = lib.types.port;
        default = 443;
        description = "Relay port used when relay.mode is remote.";
      };

      useTls = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Whether the daemon-to-relay connection uses TLS in remote mode.";
      };

      publicUseTls = lib.mkOption {
        type = lib.types.nullOr lib.types.bool;
        default = null;
        description = ''
          Whether the public relay endpoint uses TLS in remote mode. Null
          leaves Paseo's persisted public TLS setting in effect, falling back
          to useTls when none is saved. Set this explicitly for a plain
          internal connection behind TLS termination.
        '';
      };
    };
  };

  config = lib.mkIf cfg.enable (
    lib.mkMerge [
      {
        assertions = [
          {
            assertion = lib.hasPrefix "/" cfg.dataDir;
            message = "`services.paseo.dataDir` must be an absolute path";
          }
          {
            assertion = !(cfg.relay.enable && cfg.relay.mode == "remote" && cfg.relay.host == "");
            message = "`services.paseo.relay.host` is required when relay mode is remote";
          }
          {
            assertion =
              lib.intersectLists reservedEnvironmentVariables (builtins.attrNames cfg.environment) == [ ];
            message = "`services.paseo.environment` cannot override variables controlled by dedicated Paseo module options";
          }
        ];

        home = {
          packages = [ cfg.package ];
          sessionVariables.PASEO_HOME = cfg.dataDir;
        };
      }

      (lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
        systemd.user.services.paseo = {
          Unit = {
            Description = "Paseo headless daemon";
            X-Restart-Triggers = lib.optional (cfg.settings != { }) settingsFile;
          };

          Service = {
            Environment = lib.mapAttrsToList (name: value: "${name}=${value}") serviceEnvironment;
            ExecStart = lib.escapeShellArgs [ startCommand ];
            KillSignal = "SIGTERM";
            Restart = "on-failure";
            RestartSec = 5;
            TimeoutStopSec = 15;
          };

          Install.WantedBy = [ "default.target" ];
        };
      })

      (lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
        launchd.agents.paseo = {
          enable = true;
          domain = lib.mkDefault "user";
          config = {
            EnvironmentVariables = serviceEnvironment;
            KeepAlive.SuccessfulExit = false;
            ProcessType = "Background";
            ProgramArguments = [ startCommand ];
            RunAtLoad = true;
            ThrottleInterval = 5;
          };
        };
      })
    ]
  );
}

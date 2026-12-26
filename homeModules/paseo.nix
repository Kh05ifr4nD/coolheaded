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
  staticSettings = jsonFormat.generate "paseo-config.json" cfg.settings;
  restartTriggers = lib.optional (cfg.settings != { }) staticSettings;
  mergeSettings = lib.hm.generators.mkImpureConfigMerger {
    inherit pkgs staticSettings;
    format = "json";
    path = "${cfg.dataDir}/config.json";
    mode = "600";
    applyModeToExisting = true;
    empty = "{}";
    jqOperation = ''
      def changedVariant($path):
        ($static | getpath($path)) as $next
        | select($next != null and $next != ($dynamic | getpath($path)))
        | $path[:-1];
      ($dynamic | delpaths([
        changedVariant(["agents", "skills", "selection", "mode"]),
        changedVariant(["features", "dictation", "stt", "provider"]),
        changedVariant(["features", "voiceMode", "stt", "provider"]),
        changedVariant(["features", "voiceMode", "tts", "provider"])
      ])) * $static
    '';
  };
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
  relaySettings = cfg.settings.daemon.relay or { };
  remoteRelay = cfg.relay.enable && cfg.relay.mode == "remote";
  serviceEnvironment = {
    PASEO_NODE_ENV = "production";
    PASEO_HOME = cfg.dataDir;
    PATH = providerPath;
  }
  // lib.optionalAttrs (!(cfg.settings ? daemon.listen)) {
    PASEO_LISTEN = endpoint cfg.listenAddress cfg.port;
  }
  // lib.optionalAttrs (cfg.relay.enable != (relaySettings.enabled or null)) {
    PASEO_RELAY_ENABLED = lib.boolToString cfg.relay.enable;
  }
  // lib.optionalAttrs (cfg.hostnames == true) { PASEO_HOSTNAMES = "true"; }
  // lib.optionalAttrs (lib.isList cfg.hostnames && cfg.hostnames != [ ]) {
    PASEO_HOSTNAMES = lib.concatStringsSep "," cfg.hostnames;
  }
  // lib.optionalAttrs remoteRelay {
    PASEO_RELAY_ENDPOINT = endpoint cfg.relay.host cfg.relay.port;
    PASEO_RELAY_USE_TLS = lib.boolToString cfg.relay.useTls;
  }
  // lib.optionalAttrs (remoteRelay && cfg.relay.publicUseTls != null) {
    PASEO_RELAY_PUBLIC_USE_TLS = lib.boolToString cfg.relay.publicUseTls;
  }
  // cfg.environment;
  server = "${cfg.package}/bin/paseo-server";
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
        Settings merged into {file}`$PASEO_HOME/config.json` at activation.
        Declared values take precedence. Changing a speech provider or skill
        selection mode replaces that object. Empty settings leave the file untouched.

        Keep secrets out of this option. Its contents enter the Nix store.
      '';
      example.agents.resumeOnStartup = true;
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
      description = "Bind address used when settings.daemon.listen is unset.";
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 6767;
      description = "Port used when settings.daemon.listen is unset.";
    };

    relay = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = relaySettings.enabled or true;
        defaultText = lib.literalExpression "config.services.paseo.settings.daemon.relay.enabled or true";
        description = ''
          Whether to enable relay-based remote access. An explicit value
          overrides the relay setting in {file}`config.json`.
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
        default = relaySettings.useTls or true;
        defaultText = lib.literalExpression "config.services.paseo.settings.daemon.relay.useTls or true";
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
            assertion = remoteRelay -> cfg.relay.host != "";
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
          activation.paseoSettings = lib.mkIf (cfg.settings != { }) (
            lib.hm.dag.entryBetween [ "reloadSystemd" "setupLaunchAgents" ] [ "linkGeneration" ] mergeSettings
          );
        };
      }

      (lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
        systemd.user.services.paseo = {
          Unit = {
            Description = "Paseo headless daemon";
            X-Restart-Triggers = restartTriggers;
          };

          Service = {
            Environment = lib.mapAttrsToList (
              name: value: lib.replaceStrings [ "%" ] [ "%%" ] (builtins.toJSON "${name}=${value}")
            ) serviceEnvironment;
            ExecStart = server;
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
          inherit restartTriggers;
          config = {
            EnvironmentVariables = serviceEnvironment;
            KeepAlive.SuccessfulExit = false;
            ProgramArguments = [ server ];
            RunAtLoad = true;
            ThrottleInterval = 5;
          };
        };
      })
    ]
  );
}

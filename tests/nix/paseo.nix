{
  lib,
  pkgs,
  homeManager ? null,
  module ? ../../homeModules/paseo.nix,
}:

let
  isLinux = pkgs.stdenv.hostPlatform.isLinux;
  isDarwin = pkgs.stdenv.hostPlatform.isDarwin;
  homeDirectory = if isDarwin then "/Users/paseo-test" else "/home/paseo-test";
  dataDir = "${homeDirectory}/Paseo Data";
  settings.agents.resumeOnStartup = true;
  server = "${pkgs.paseo}/bin/paseo-server";
  paseoModule = import module { };

  mkEvaluation =
    configuration:
    lib.evalModules {
      specialArgs = { inherit pkgs; };
      modules = [
        (import ./paseoOptions.nix)
        paseoModule
        {
          services.paseo = {
            enable = true;
          }
          // configuration;
        }
      ];
    };

  mainEvaluation = mkEvaluation {
    inherit dataDir settings;
    environment = {
      NODE_ENV = "user-defined";
      PASEO_TEST_ENV = ''100% "$HOME" = literal'';
    };
    extraPackages = [ pkgs.git ];
    hostnames = [
      ".example.com"
      "localhost.test"
    ];
    listenAddress = "::";
    relay.enable = false;
  };
  emptySettingsEvaluation = mkEvaluation { };
  nativeEnvironment = platformEnvironment (mkEvaluation {
    settings.daemon = {
      listen = "[::1]:1234,127.0.0.1:5678";
      relay.enabled = false;
    };
  });
  disabledEvaluation = mkEvaluation { enable = false; };
  withDesktop =
    evaluation: options:
    (evaluation.extendModules {
      modules = [
        { programs.paseo.enable = true; }
        { programs.paseo = options; }
      ];
    }).config;
  desktop = withDesktop disabledEvaluation { };
  managed = withDesktop mainEvaluation { package = null; };
  override = withDesktop mainEvaluation {
    settings.daemon.manageBuiltInDaemon = true;
    settings.updates.mode = "notify";
  };
  inheritedEnvironmentEvaluation = mkEvaluation {
    inherit dataDir;
    extraPackages = [ pkgs.git ];
  };
  isolatedEnvironmentEvaluation = mkEvaluation {
    inherit dataDir;
    extraPackages = [ pkgs.git ];
    inheritUserEnvironment = false;
  };
  remoteEvaluation = mkEvaluation {
    listenAddress = "2001:db8::1";
    relay = {
      enable = true;
      host = "2001:db8::2";
      mode = "remote";
      port = 8443;
      publicUseTls = true;
      useTls = false;
    };
  };
  legacyHostsEvaluation = mkEvaluation { allowedHosts = [ "legacy.example.com" ]; };
  invalidDataDirEvaluation = mkEvaluation { dataDir = "relative/path"; };
  missingRelayHostEvaluation = mkEvaluation {
    relay = {
      enable = true;
      mode = "remote";
    };
  };
  conflictingEnvironmentEvaluation = mkEvaluation {
    environment = {
      PASEO_HOME = "/tmp/conflicting-home";
      PASEO_NODE_ENV = "development";
    };
  };
  conflictingRelayEnvironmentEvaluation = mkEvaluation { environment.PASEO_RELAY_ENABLED = "false"; };
  rejectsSettingsValue =
    value:
    !(builtins.tryEval (
      builtins.deepSeq (mkEvaluation { settings = value; }).config.services.paseo.settings true
    )).success;

  platformEnvironment =
    evaluation:
    if isLinux then
      map (
        entry: builtins.fromJSON (builtins.unsafeDiscardStringContext entry)
      ) evaluation.config.systemd.user.services.paseo.Service.Environment
    else
      lib.mapAttrsToList (
        name: value: "${name}=${value}"
      ) evaluation.config.launchd.agents.paseo.config.EnvironmentVariables;
  findEnvironment = name: entries: lib.findFirst (entry: lib.hasPrefix "${name}=" entry) "" entries;
  environmentValue = name: entries: lib.removePrefix "${name}=" (findEnvironment name entries);
  hasAssertionFailure =
    evaluation: lib.any (assertion: !assertion.assertion) evaluation.config.assertions;
  managedEnvironment = platformEnvironment mainEvaluation;
  remoteEnvironment = platformEnvironment remoteEvaluation;
  inheritedPath = environmentValue "PATH" (platformEnvironment inheritedEnvironmentEvaluation);
  isolatedPath = environmentValue "PATH" (platformEnvironment isolatedEnvironmentEvaluation);
  mainConfig = mainEvaluation.config;
  serviceFor =
    evaluation:
    if isLinux then
      evaluation.config.systemd.user.services.paseo
    else
      evaluation.config.launchd.agents.paseo;
  triggersFor = service: if isLinux then service.Unit.X-Restart-Triggers else service.restartTriggers;
  mainService = serviceFor mainEvaluation;
  triggers = triggersFor mainService;

  commonAssertions = [
    (desktop.home.packages == [ pkgs.paseo.desktop ])
    (desktop.programs.paseo.settings == { updates.mode = "off"; })
    (managed.home.packages == [ pkgs.paseo ])
    (managed.programs.paseo.settings.updates.mode == "off")
    (override.programs.paseo.settings.updates.mode == "notify")
    (managed.programs.paseo.settings.daemon.manageBuiltInDaemon == false)
    override.programs.paseo.settings.daemon.manageBuiltInDaemon
    (mainConfig.home.packages == [ pkgs.paseo ])
    (mainConfig.home.sessionVariables.PASEO_HOME == dataDir)
    (builtins.length triggers == 1)
    (triggersFor (serviceFor emptySettingsEvaluation) == [ ])
    (environmentValue "PASEO_HOME" managedEnvironment == dataDir)
    (environmentValue "PASEO_NODE_ENV" managedEnvironment == "production")
    (environmentValue "NODE_ENV" managedEnvironment == "user-defined")
    (
      environmentValue "PASEO_TEST_ENV" managedEnvironment
      == (if isLinux then ''100%% "$HOME" = literal'' else ''100% "$HOME" = literal'')
    )
    (environmentValue "PASEO_LISTEN" managedEnvironment == "[::]:6767")
    (findEnvironment "PASEO_LISTEN" nativeEnvironment == "")
    (findEnvironment "PASEO_RELAY_ENABLED" nativeEnvironment == "")
    (environmentValue "PASEO_HOSTNAMES" managedEnvironment == ".example.com,localhost.test")
    (environmentValue "PASEO_RELAY_ENABLED" managedEnvironment == "false")
    (environmentValue "PASEO_RELAY_ENABLED" remoteEnvironment == "true")
    (environmentValue "PASEO_NODE_ENV" (platformEnvironment emptySettingsEvaluation) == "production")
    (findEnvironment "NODE_ENV" (platformEnvironment emptySettingsEvaluation) == "")
    (findEnvironment "PASEO_HOSTNAMES" (platformEnvironment emptySettingsEvaluation) == "")
    (environmentValue "PASEO_LISTEN" remoteEnvironment == "[2001:db8::1]:6767")
    (environmentValue "PASEO_RELAY_ENDPOINT" remoteEnvironment == "[2001:db8::2]:8443")
    (environmentValue "PASEO_RELAY_PUBLIC_USE_TLS" remoteEnvironment == "true")
    (environmentValue "PASEO_RELAY_USE_TLS" remoteEnvironment == "false")
    (lib.hasInfix "${homeDirectory}/.nix-profile/bin" inheritedPath)
    (!(lib.hasInfix "${homeDirectory}/.nix-profile/bin" isolatedPath))
    (!(lib.hasInfix "/etc/profiles/per-user/paseo-test/bin" isolatedPath))
    (lib.hasInfix (builtins.unsafeDiscardStringContext "${pkgs.git}/bin") isolatedPath)
    (lib.hasInfix "/run/current-system/sw/bin" isolatedPath)
    (legacyHostsEvaluation.config.services.paseo.hostnames == [ "legacy.example.com" ])
    (lib.any (warning: lib.hasInfix "allowedHosts" warning) legacyHostsEvaluation.config.warnings)
    (hasAssertionFailure invalidDataDirEvaluation)
    (hasAssertionFailure missingRelayHostEvaluation)
    (hasAssertionFailure conflictingEnvironmentEvaluation)
    (hasAssertionFailure conflictingRelayEnvironmentEvaluation)
    (rejectsSettingsValue [ ])
    (rejectsSettingsValue null)
    (disabledEvaluation.config.home.packages == [ ])
    (!(disabledEvaluation.config.home.sessionVariables ? PASEO_HOME))
    (disabledEvaluation.config.systemd.user.services == { })
    (disabledEvaluation.config.launchd.agents == { })
    (!(hasAssertionFailure mainEvaluation))
  ];
  platformAssertions =
    if isLinux then
      let
        service = mainService;
      in
      [
        (service.Service.ExecStart == server)
        (service.Service.KillSignal == "SIGTERM")
        (service.Service.Restart == "on-failure")
        (service.Service.RestartSec == 5)
        (service.Service.TimeoutStopSec == 15)
        (service.Install.WantedBy == [ "default.target" ])
      ]
    else if isDarwin then
      let
        agent = mainService;
      in
      [
        agent.enable
        (agent.domain == "user")
        (!agent.config.KeepAlive.SuccessfulExit)
        (!(agent.config ? ProcessType))
        (agent.config.ProgramArguments == [ server ])
        agent.config.RunAtLoad
        (agent.config.ThrottleInterval == 5)
      ]
    else
      [ false ];
in
assert lib.all (assertion: assertion) (commonAssertions ++ platformAssertions);
pkgs.runCommand "paseo-home-module-check"
  {
    nativeBuildInputs = [ pkgs.jq ];
    expected = builtins.toJSON settings;
  }
  ''
    jq -e --argjson expected "$expected" '. == $expected' ${builtins.head triggers}
    ${lib.optionalString (homeManager != null) (
      pkgs.callPackage ./paseoActivation.nix {
        inherit homeManager paseoModule;
      }
    )}
    cp ${builtins.head triggers} "$out"
  ''

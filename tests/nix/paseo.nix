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
  dataDir = "/tmp/paseo-home-module-${
    builtins.substring 0 12 (
      builtins.hashString "sha256" "${pkgs.stdenv.hostPlatform.system}:${builtins.hashFile "sha256" module}:${builtins.hashFile "sha256" ./paseo.nix}:${builtins.hashFile "sha256" ./paseoOptions.nix}:${builtins.hashFile "sha256" ./paseoRuntime.sh}"
    )
  } space's test";
  settings.version = 1;
  settings.daemon.mcp.enabled = true;
  settings.daemon.mcp.injectIntoAgents = false;
  settingsFile = (pkgs.formats.json { }).generate "paseo-config.json" settings;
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
            package = testPackage;
          }
          // configuration;
        }
      ];
    };

  mainEvaluation = mkEvaluation {
    inherit dataDir settings;
    environment = {
      NODE_ENV = "user-defined";
      PASEO_TEST_ENV = "coordinated";
    };
    extraPackages = [ pkgs.git ];
    hostnames = [
      ".example.com"
      "localhost.test"
    ];
    listenAddress = "::";
    relay.enable = false;
  };
  emptySettingsEvaluation = mkEvaluation {
    inherit dataDir;
    relay.enable = false;
  };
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
      evaluation.config.systemd.user.services.paseo.Service.Environment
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
  mainService =
    if isLinux then mainConfig.systemd.user.services.paseo else mainConfig.launchd.agents.paseo;
  startCommand =
    if isLinux then
      mainService.Service.ExecStart
    else
      builtins.head mainService.config.ProgramArguments;
  emptySettingsCommand =
    if isLinux then
      emptySettingsEvaluation.config.systemd.user.services.paseo.Service.ExecStart
    else
      builtins.head emptySettingsEvaluation.config.launchd.agents.paseo.config.ProgramArguments;
  shellExports =
    environment:
    lib.concatStringsSep "\n" (
      lib.mapAttrsToList (name: value: "export ${name}=${lib.escapeShellArg value}") environment
    );
  testPackage = pkgs.runCommand "paseo-server-fixture" { } ''
    mkdir -p "$out/bin"
    cat >"$out/bin/paseo-server" <<'EOF'
    #!${pkgs.runtimeShell}
    set -eu
    printf '%s\n' "$#" >"$PASEO_HOME/fixture-argv-count"
    printf '%s\n' "$@" >"$PASEO_HOME/fixture-argv"
    printf '%s\n' "''${PASEO_NODE_ENV-}" >"$PASEO_HOME/fixture-node-env"
    printf '%s\n' "''${NODE_ENV-}" >"$PASEO_HOME/fixture-node-env-override"
    printf '%s\n' "''${PASEO_TEST_ENV-}" >"$PASEO_HOME/fixture-custom-env"
    printf '%s\n' "$PATH" >"$PASEO_HOME/fixture-path"
    if [ -f "$PASEO_HOME/config.json" ]; then
      ${pkgs.coreutils}/bin/cat "$PASEO_HOME/config.json" >"$PASEO_HOME/fixture-config.json"
    fi
    EOF
    chmod +x "$out/bin/paseo-server"
  '';
  environmentMap =
    evaluation:
    if isLinux then
      builtins.listToAttrs (
        map (
          entry:
          let
            parts = lib.splitString "=" entry;
          in
          {
            name = builtins.unsafeDiscardStringContext (builtins.head parts);
            value = lib.concatStringsSep "=" (builtins.tail parts);
          }
        ) (platformEnvironment evaluation)
      )
    else
      evaluation.config.launchd.agents.paseo.config.EnvironmentVariables;
  mainEnvironment = environmentMap mainEvaluation;
  emptySettingsEnvironment = environmentMap emptySettingsEvaluation;
  runner =
    environment: command:
    pkgs.writeShellScript "paseo-test-runner" ''
      ${shellExports environment}
      exec ${command}
    '';
  emptyRunner = runner emptySettingsEnvironment emptySettingsCommand;
  mainRunner = runner mainEnvironment startCommand;
  # Consumers can exercise activation with their own locked Home Manager.
  desktopChecks = lib.optionalString (homeManager != null) (
    pkgs.callPackage ./paseoDesktop.nix {
      inherit homeManager paseoModule;
      homeDirectory = "${dataDir}/desktop";
    }
  );

  commonAssertions = [
    (desktop.home.packages == [ pkgs.paseo.desktop ])
    (desktop.programs.paseo.settings == { updates.mode = "off"; })
    (managed.home.packages == [ testPackage ])
    (managed.programs.paseo.settings.updates.mode == "off")
    (override.programs.paseo.settings.updates.mode == "off")
    (managed.programs.paseo.settings.daemon.manageBuiltInDaemon == false)
    override.programs.paseo.settings.daemon.manageBuiltInDaemon
    (mainConfig.home.packages == [ testPackage ])
    (mainConfig.home.sessionVariables.PASEO_HOME == dataDir)
    (environmentValue "PASEO_HOME" managedEnvironment == dataDir)
    (environmentValue "PASEO_NODE_ENV" managedEnvironment == "production")
    (environmentValue "NODE_ENV" managedEnvironment == "user-defined")
    (environmentValue "PASEO_TEST_ENV" managedEnvironment == "coordinated")
    (environmentValue "PASEO_LISTEN" managedEnvironment == "[::]:6767")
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
        (service.Unit.X-Restart-Triggers == [ settingsFile ])
        (service.Service.KillSignal == "SIGTERM")
        (service.Service.Restart == "on-failure")
        (service.Service.RestartSec == 5)
        (service.Service.TimeoutStopSec == 15)
        (service.Install.WantedBy == [ "default.target" ])
        (emptySettingsEvaluation.config.systemd.user.services.paseo.Unit.X-Restart-Triggers == [ ])
      ]
    else if isDarwin then
      let
        agent = mainService;
      in
      [
        agent.enable
        (agent.domain == "user")
        (!agent.config.KeepAlive.SuccessfulExit)
        (agent.config.ProcessType == "Background")
        (builtins.length agent.config.ProgramArguments == 1)
        (lib.hasSuffix "/bin/paseo-start" (builtins.head agent.config.ProgramArguments))
        agent.config.RunAtLoad
        (agent.config.ThrottleInterval == 5)
      ]
    else
      [ false ];
in
assert lib.all (assertion: assertion) (commonAssertions ++ platformAssertions);
pkgs.runCommand "paseo-home-module-check" {
  nativeBuildInputs = [
    pkgs.coreutils
    pkgs.jq
  ];
  PASEO_HOME = dataDir;
  EMPTY_RUNNER = "${emptyRunner}";
  MAIN_RUNNER = "${mainRunner}";
  EXPECTED_PATH = environmentValue "PATH" managedEnvironment;
} (desktopChecks + builtins.readFile ./paseoRuntime.sh)

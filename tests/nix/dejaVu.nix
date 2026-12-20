{ lib, pkgs }:

let
  inherit (lib) mkOption types;
  package = pkgs.writeShellScriptBin "deja" "exit 1";
  home = "/Users/deja-test";
  settings = {
    search.limit = 12;
    sources = [
      "项目"
      "archive"
    ];
    sync.enabled = false;
  };

  fixture.options = {
    assertions = mkOption {
      type = types.listOf types.raw;
      default = [ ];
    };
    home.homeDirectory = mkOption { default = home; };
    home.profileDirectory = mkOption { default = "${home}/profile"; };
    home.packages = mkOption {
      type = types.listOf types.package;
      default = [ ];
    };
    xdg.configHome = mkOption { default = "${home}/config"; };
    xdg.cacheHome = mkOption { default = "${home}/cache"; };
    xdg.dataHome = mkOption { default = "${home}/data"; };
    xdg.configFile = mkOption {
      type = types.attrsOf types.raw;
      default = { };
    };
    launchd.agents = mkOption {
      type = types.attrsOf (
        types.submodule {
          options = {
            enable = lib.mkEnableOption "agent";
            config = mkOption { type = types.attrsOf types.raw; };
            restartTriggers = mkOption {
              type = types.listOf types.path;
              default = [ ];
            };
          };
        }
      );
      default = { };
    };
  };

  evaluate =
    {
      darwin ? true,
      program ? { },
      extra ? { },
    }:
    (lib.evalModules {
      specialArgs.pkgs = pkgs // {
        deja-vu = package;
        stdenv.hostPlatform = {
          isDarwin = darwin;
          isLinux = !darwin;
        };
      };
      modules = [
        fixture
        (import ../../homeModules/dejaVu.nix { })
        { programs.dejaVu = program; }
        extra
      ];
    }).config;
  valid = config: lib.all (item: item.assertion) config.assertions;
  disabled = evaluate { };
  defaults = evaluate { program.enable = true; };
  configOnly = evaluate {
    darwin = false;
    program = {
      enable = true;
      package = null;
      inherit settings;
    };
  };
  jobs = {
    enable = true;
    mcp.enable = true;
    sync.enable = true;
    embed.enable = true;
  };
  managed = evaluate {
    program = jobs // {
      inherit settings;
    };
  };
  inherit (managed.launchd) agents;
  mcp = agents.deja-mcp;
  embed = agents.deja-embed.config;
  sync = agents.deja-sync.config;
  scheduled =
    overrides:
    (evaluate {
      program = jobs;
      extra.programs.dejaVu = overrides;
    }).launchd.agents;
  shifted = scheduled {
    embed.schedule.minute = 9;
    sync.schedule.minute = 7;
  };
  custom = scheduled {
    embed.schedule.hours = null;
    sync.schedule.hours = [ 23 ];
  };
  override =
    (evaluate {
      program = jobs // {
        mcp = {
          enable = true;
          socketPath = "${home}/run/custom.sock";
          disableAutoIndex = true;
        };
      };
      extra.launchd.agents = {
        deja-sync.config.StartCalendarInterval = {
          Minute = 7;
        };
        deja-embed.config.StartCalendarInterval = [ { Minute = 9; } ];
      };
    }).launchd.agents;
  binary = "${package}/bin/deja";
  source = config: config.xdg.configFile."deja/config.toml".source;
in
assert
  disabled.home.packages == [ ] && disabled.xdg.configFile == { } && disabled.launchd.agents == { };
assert
  defaults.home.packages == [ package ]
  && defaults.xdg.configFile == { }
  && defaults.launchd.agents == { };
assert configOnly.home.packages == [ ] && configOnly.launchd.agents == { };
assert lib.all valid [
  disabled
  defaults
  configOnly
  managed
];
assert lib.all
  (
    job:
    let
      program = {
        enable = true;
        ${job}.enable = true;
      };
    in
    builtins.attrNames (evaluate { inherit program; }).launchd.agents == [ "deja-${job}" ]
    && !(valid (evaluate {
      inherit program;
      darwin = false;
    }))
    && !(valid (evaluate {
      program = program // {
        package = null;
      };
    }))
  )
  [
    "mcp"
    "embed"
    "sync"
  ];
assert lib.all (
  agent:
  agent.enable
  && agent.config.WorkingDirectory == home
  && agent.config.EnvironmentVariables.PATH == "${home}/profile/bin:/usr/bin:/bin"
  && agent.config.EnvironmentVariables.XDG_CONFIG_HOME == "${home}/config"
  && agent.config.EnvironmentVariables.XDG_CACHE_HOME == "${home}/cache"
  && agent.config.EnvironmentVariables.XDG_DATA_HOME == "${home}/data"
) (builtins.attrValues agents);
assert
  mcp.config.ProgramArguments == [
    binary
    "mcp"
    "--unix-socket"
    "${home}/cache/deja/mcp.sock"
  ];
assert mcp.config.KeepAlive && !(mcp.config.EnvironmentVariables ? DEJA_NO_AUTO_INDEX);
assert mcp.restartTriggers == [ (source managed) ];
assert
  embed.ProgramArguments == [
    binary
    "embed"
  ];
assert embed.StandardErrorPath == "${home}/Library/Logs/deja-embed.log";
assert
  embed.StartCalendarInterval == lib.genList (index: {
    Hour = 3 * index;
    Minute = 0;
  }) 8;
assert
  sync.ProgramArguments == [
    binary
    "sync"
  ];
assert sync.StartCalendarInterval == { Minute = 30; };
assert
  shifted.deja-embed.config.StartCalendarInterval
  == map (slot: slot // { Minute = 9; }) embed.StartCalendarInterval;
assert shifted.deja-sync.config.StartCalendarInterval == { Minute = 7; };
assert custom.deja-embed.config.StartCalendarInterval == { Minute = 0; };
assert
  custom.deja-sync.config.StartCalendarInterval == [
    {
      Hour = 23;
      Minute = 30;
    }
  ];
assert
  override.deja-mcp.config.ProgramArguments == [
    binary
    "mcp"
    "--unix-socket"
    "${home}/run/custom.sock"
  ];
assert override.deja-mcp.config.EnvironmentVariables.DEJA_NO_AUTO_INDEX == "1";
assert override.deja-mcp.restartTriggers == [ ];
assert override.deja-sync.config.StartCalendarInterval == { Minute = 7; };
assert override.deja-embed.config.StartCalendarInterval == [ { Minute = 9; } ];
pkgs.runCommand "deja-vu-home-module-check" { expected = builtins.toJSON settings; } ''
  ${pkgs.python3}/bin/python - <<'PY'
  import json, os, tomllib
  with open("${source configOnly}", "rb") as file:
      assert tomllib.load(file) == json.loads(os.environ["expected"])
  PY
  cp ${source managed} "$out"
  cmp ${source configOnly} "$out"
''

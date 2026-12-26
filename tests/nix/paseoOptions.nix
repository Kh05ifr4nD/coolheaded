{ lib, pkgs, ... }:

{
  options = {
    assertions = lib.mkOption {
      type = lib.types.listOf (
        lib.types.submodule {
          options = {
            assertion = lib.mkOption { type = lib.types.bool; };
            message = lib.mkOption { type = lib.types.str; };
          };
        }
      );
      default = [ ];
    };
    warnings = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
    };
    home.homeDirectory = lib.mkOption { type = lib.types.str; };
    home.username = lib.mkOption { type = lib.types.str; };
    home.activation = lib.mkOption {
      type = lib.types.attrsOf lib.types.raw;
      default = { };
    };
    home.packages = lib.mkOption {
      type = lib.types.listOf lib.types.package;
      default = [ ];
    };
    home.sessionVariables = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
    };
    systemd.user.services = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = {
            Unit = lib.mkOption {
              type = lib.types.attrsOf lib.types.raw;
              default = { };
            };
            Service = lib.mkOption {
              type = lib.types.attrsOf lib.types.raw;
              default = { };
            };
            Install = lib.mkOption {
              type = lib.types.attrsOf lib.types.raw;
              default = { };
            };
          };
        }
      );
      default = { };
    };
    launchd.agents = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = {
            enable = lib.mkOption {
              type = lib.types.bool;
              default = false;
            };
            domain = lib.mkOption {
              type = lib.types.str;
              default = "user";
            };
            restartTriggers = lib.mkOption {
              type = lib.types.listOf lib.types.package;
              default = [ ];
            };
            config = lib.mkOption {
              type = lib.types.attrsOf lib.types.raw;
              default = { };
            };
          };
        }
      );
      default = { };
    };
  };

  config.home = {
    homeDirectory =
      if pkgs.stdenv.hostPlatform.isDarwin then "/Users/paseo-test" else "/home/paseo-test";
    username = "paseo-test";
  };
}

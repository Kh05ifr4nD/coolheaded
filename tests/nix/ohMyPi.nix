{
  homeManager,
  lib,
  pkgs,
}:

let
  module = import ../../homeModules/ohMyPi.nix { };
  package = pkgs.writeShellApplication {
    name = "oh-my-pi-test";
    text = "exit 0";
  };
  modelYaml = pkgs.writeText "oh-my-pi-models.yml" ''
    models:
      test:
        provider: openai
  '';
  evaluate =
    programs:
    (homeManager.lib.homeManagerConfiguration {
      inherit pkgs;
      modules = [
        module
        {
          home = {
            username = "ohmypi-test";
            homeDirectory = "/tmp/ohmypi-test";
            stateVersion = "26.05";
          };
          programs.ohMyPi = programs;
        }
      ];
    }).config;
  configured = evaluate {
    enable = true;
    inherit package;
    config = {
      theme.dark = "porcelain";
      modelRoles.default = "openai/test";
    };
    models = modelYaml;
  };
  noPackage = evaluate {
    enable = true;
    package = null;
    config.theme.dark = "porcelain";
  };
  disabled = evaluate { enable = false; };
  expectedConfig = pkgs.writeText "oh-my-pi-config.expected.yml" ''
    %YAML 1.1
    ---
    modelRoles:
      default: openai/test
    theme:
      dark: porcelain
  '';
in
assert lib.count (candidate: candidate == package) configured.home.packages == 1;
assert configured.home.file.".omp/agent/config.yml".source != null;
assert configured.home.file.".omp/agent/models.yml".source == modelYaml;
assert noPackage.home.packages == disabled.home.packages;
assert noPackage.home.file.".omp/agent/config.yml".source != null;
pkgs.runCommand "oh-my-pi-home-module-check" { } ''
  diff -u ${expectedConfig} ${configured.home.file.".omp/agent/config.yml".source}
  diff -u ${modelYaml} ${configured.home.file.".omp/agent/models.yml".source}
  touch "$out"
''

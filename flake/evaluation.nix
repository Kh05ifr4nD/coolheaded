{
  inputs,
  lib,
  packages,
  pkgs,
}:
let
  system = pkgs.stdenv.hostPlatform.system;
  targets = builtins.fromJSON (builtins.readFile ../lib/ts/system/targets.json);
  systems = builtins.attrNames targets;
  base = pkgs.callPackage ../lib/nix/base.nix { };
  project = packages.minerU.uvLockSpec packages.minerU.version;
  consumer = (import ../flake.nix).outputs (
    inputs
    // {
      flakeParts = throw "consumer evaluated flake-parts";
      homeManager = throw "consumer evaluated Home Manager";
      gitHooksNix = throw "consumer evaluated Git hooks";
      treefmtNix = throw "consumer evaluated treefmt";
    }
  );
  checksWithLicense =
    license:
    import ./checks.nix {
      inherit inputs lib pkgs;
      packages = packages // {
        hackMd = packages.hackMd // {
          meta = packages.hackMd.meta // {
            inherit license;
          };
        };
      };
    };
  acceptsLicense =
    license: (builtins.tryEval (builtins.attrNames (checksWithLicense license))).success;
in
assert lib.assertMsg (
  builtins.attrNames consumer.packages == systems
  && builtins.attrNames inputs.self.checks == systems
  && base.supportedSystems == systems
  && lib.all (
    name:
    base.rustTargetTriples.${name} == targets.${name}.rustTargetTriple
    && base.npmReleaseTargets.${name} == targets.${name}.npmReleaseTarget
  ) systems
  &&
    project.tool.uv.environments
    == map (target: target.pythonEnvironmentMarker) (builtins.attrValues targets)
) "Nix package, check, release and uv targets must agree";
assert lib.assertMsg (
  consumer.packages.${system}.hackMd.drvPath == packages.hackMd.drvPath
) "package consumption must be independent of development inputs";
assert lib.assertMsg (
  (consumer.overlays.default pkgs pkgs).coolheaded.hackMd.drvPath == packages.hackMd.drvPath
) "overlay consumption must be independent of development inputs";
assert lib.assertMsg (
  builtins.attrNames consumer.homeModules == builtins.attrNames inputs.self.homeModules
) "Home Manager module discovery must be independent of development inputs";
assert lib.assertMsg (lib.all
  (
    name:
    let
      package = packages.${name};
      meta = package.meta;
      updater = ../packages + "/${name}/update.ts";
    in
    package.version != ""
    && package.pname != ""
    && (package.doInstallCheck or false)
    && meta.description != ""
    && meta.homepage != ""
    && lib.meta.availableOn pkgs.stdenv.hostPlatform package
    && (
      if builtins.pathExists updater then
        package.updateScript == updater
      else
        !(package ? updateScript) && package.version == packages.minerU.version
    )
  )
  (builtins.attrNames packages)
) "each package must provide an install check, metadata and the matching update script";
assert lib.assertMsg (acceptsLicense [
  lib.licenses.mit
  lib.licenses.unfree
]) "license validation must accept explicit free and non-free metadata";
assert lib.assertMsg (!acceptsLicense [ ]) "license validation must reject missing licenses";
assert lib.assertMsg (
  !acceptsLicense { free = true; }
) "license validation must require redistributable metadata";
assert lib.assertMsg (
  !acceptsLicense { redistributable = true; }
) "license validation must require free metadata";
pkgs.runCommand "coolheaded-evaluation" { } ''
  touch "$out"
''

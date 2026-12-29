{
  lib,
  pkgs,
  pyprojectBuildSystems,
  pyprojectNix,
  uv2nix,
}:

let
  system = pkgs.stdenv.hostPlatform.system;
  packageDirectory = name: ../packages + "/${name}";
  supportsHost =
    name: type:
    let
      directory = packageDirectory name;
      systems = directory + "/systems.json";
      pin = builtins.fromJSON (builtins.readFile (directory + "/pin.json"));
    in
    type == "directory"
    && builtins.pathExists (directory + "/package.nix")
    && (
      if builtins.pathExists systems then
        lib.elem system (builtins.fromJSON (builtins.readFile systems))
      else
        !(pin ? platformPackageHashes) || pin.platformPackageHashes ? ${system}
    );

  directories = lib.filterAttrs supportsHost (builtins.readDir ../packages);
  packages = lib.mapAttrs (
    name: _:
    pkgs.callPackage (packageDirectory name + "/package.nix") {
      packageLib = pkgs.callPackage ../lib/nix/default.nix {
        inherit pyprojectBuildSystems pyprojectNix uv2nix;
        packageDirectory = packageDirectory name;
      };
    }
  ) directories;
  withUpdateScript =
    name: package:
    package.overrideAttrs (old: {
      passthru = (old.passthru or { }) // {
        updateScript = packageDirectory name + "/update.ts";
      };
    });
in
lib.mapAttrs withUpdateScript packages
// lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
  minerUFull = packages.minerU.override { withFull = true; };
  minerUTorch = packages.minerU.override { withTorch = true; };
}

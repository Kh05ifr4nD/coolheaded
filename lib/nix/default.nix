{
  callPackage,
  callPackages,
  fetchurl,
  lib,
  packageDirectory ? null,
  pyprojectBuildSystems,
  pyprojectNix,
  removeReferencesTo,
  stdenv,
  uv2nix,
  versionCheckHook,
}:

let
  base = import ./base.nix {
    inherit
      fetchurl
      lib
      packageDirectory
      removeReferencesTo
      stdenv
      versionCheckHook
      ;
  };
  github = import ./github.nix { inherit base; };
  npm = import ./npm.nix {
    inherit
      base
      fetchurl
      lib
      versionCheckHook
      ;
  };
  python = import ./python.nix {
    inherit
      base
      callPackage
      callPackages
      fetchurl
      lib
      pyprojectBuildSystems
      pyprojectNix
      uv2nix
      ;
  };
in
base // github // npm // python

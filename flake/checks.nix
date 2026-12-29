{
  inputs,
  lib,
  packages,
  pkgs,
}:

let
  incompleteLicenseMetadataNames = builtins.attrNames (
    lib.filterAttrs (
      _name: package:
      let
        licenses = lib.toList (package.meta.license or [ ]);
      in
      licenses == [ ] || lib.any (license: !(license ? free) || !(license ? redistributable)) licenses
    ) packages
  );
  moduleArgs = {
    inherit lib pkgs;
    inherit (inputs) homeManager;
  };
  builtinChecks = {
    bunDependencies = import ./bunDependencies.nix { inherit pkgs; };
    evaluation = import ./evaluation.nix {
      inherit
        inputs
        lib
        packages
        pkgs
        ;
    };
    dejaVuHomeModule = import ../tests/nix/dejaVu.nix { inherit lib pkgs; };
    paseoHomeModule = import ../tests/nix/paseo.nix moduleArgs;
    ohMyPiHomeModule = import ../tests/nix/ohMyPi.nix moduleArgs;
    wheel = import ../tests/nix/wheel.nix { inherit lib pkgs; };
  };
  checksFor =
    name:
    let
      path = ../packages + "/${name}/check.nix";
    in
    lib.optional (builtins.pathExists path) (
      import path (
        moduleArgs
        // {
          inherit packages;
          package = packages.${name};
        }
      )
    );
  mergeChecks =
    validated: additional:
    let
      duplicates = builtins.attrNames (builtins.intersectAttrs validated additional);
    in
    if duplicates == [ ] then
      validated // additional
    else
      throw "duplicate checks: ${lib.concatStringsSep ", " duplicates}";
in
if incompleteLicenseMetadataNames != [ ] then
  throw "packages need explicit free and redistributable license metadata: ${lib.concatStringsSep ", " incompleteLicenseMetadataNames}"
else
  lib.foldl' mergeChecks packages (
    [ builtinChecks ] ++ lib.concatMap checksFor (builtins.attrNames packages)
  )

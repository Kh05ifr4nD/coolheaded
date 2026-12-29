{
  base,
  fetchurl,
  lib,
}:

let
  npmTarballName = packageName: lib.last (lib.splitString "/" packageName);

  mkLockedNpmPackage =
    {
      buildNpmPackage,
      fetchNpmDeps,
      jq,
      pname,
      pin,
      packageName ? pname,
      nativeBuildInputs ? [ ],
      ...
    }@args:
    let
      packageLock = base.packageDirectory + "/package-lock.json";
      src = fetchurl {
        url = "https://registry.npmjs.org/${packageName}/-/${npmTarballName packageName}-${pin.version}.tgz";
        hash =
          pin.platformPackageHashes.${base.system}
            or (throw "Missing ${pname} ${pin.version} package hash for ${base.system}");
      };
      postPatch = ''
        jq --slurpfile packageLock ${packageLock} '
          ($packageLock[0].packages[""] // {}) as $root
          | if .name != $root.name or .version != $root.version then
              error("npm release and package-lock root disagree")
            else . end
          | .dependencies = ($root.dependencies // {})
          | if $root.optionalDependencies then
              .optionalDependencies = $root.optionalDependencies
            else
              del(.optionalDependencies)
            end
          | if $root.peerDependencies then
              .peerDependencies = $root.peerDependencies
            else
              del(.peerDependencies)
            end
          | del(.devDependencies, .scripts)
        ' package.json > package.json.tmp
        mv package.json.tmp package.json
        cp ${packageLock} package-lock.json
      '';
    in
    buildNpmPackage (
      removeAttrs args [
        "buildNpmPackage"
        "fetchNpmDeps"
        "jq"
        "pin"
        "packageName"
      ]
      // {
        inherit src postPatch;
        inherit (pin) version;
        npmDeps = fetchNpmDeps {
          name = "${pname}-${pin.version}-npm-deps";
          inherit src postPatch;
          hash = pin.npmVendorHash;
          nativeBuildInputs = [ jq ];
          env.LC_ALL = "C";
        };
        nativeBuildInputs = [ jq ] ++ nativeBuildInputs;
        dontNpmBuild = true;
        npmInstallFlags = [ "--omit=dev" ];
        doInstallCheck = base.canExecute;
      }
    );

  mkNpmTarballPackage =
    {
      pname,
      platformPackages ? null,
      packageName ? if platformPackages == null then pname else base.releaseTarget pname platformPackages,
      tarballName ? npmTarballName packageName,
      targets ?
        if platformPackages != null then
          platformPackages
        else
          lib.genAttrs (builtins.attrNames
            (base.readPin (args.pinPath or base.defaultPinPath)).platformPackageHashes
          ) lib.id,
      asset ? ({ version, ... }: "${tarballName}-${version}.tgz"),
      ...
    }@args:
    base.mkReleaseBinaryPackage (
      removeAttrs args [
        "packageName"
        "platformPackages"
        "tarballName"
      ]
      // {
        inherit asset targets;
        url = { releaseAsset, ... }: "https://registry.npmjs.org/${packageName}/-/${releaseAsset}";
      }
    );
in
{
  inherit mkLockedNpmPackage mkNpmTarballPackage;
}

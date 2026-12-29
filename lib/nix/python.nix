{
  base,
  callPackage,
  callPackages,
  lib,
  pyprojectBuildSystems,
  pyprojectNix,
  uv2nix,
}:

let
  inherit (callPackages pyprojectNix.build.util { }) mkApplication;
  wheel = import ./wheel.nix { inherit lib; };

  lockInputProjectName = "coolheaded-lock-input";
  lockInputProjectVersion = "0";

  pythonRequirement =
    python:
    let
      pythonMinorVersion = python.pythonVersion;
      match = builtins.match "([0-9]+)\\.([0-9]+)" pythonMinorVersion;
    in
    if match == null then
      throw "Invalid Python minor version: ${pythonMinorVersion}"
    else
      let
        major = builtins.elemAt match 0;
        nextMinor = toString (lib.toInt (builtins.elemAt match 1) + 1);
      in
      ">=${pythonMinorVersion},<${major}.${nextMinor}";

  mkUvLockProject =
    {
      dependencies,
      python,
      constraintDependencies ? [ ],
      extraBuildDependencies ? { },
      name ? lockInputProjectName,
      optionalDependencies ? { },
      version ? lockInputProjectVersion,
    }:
    {
      project = {
        inherit dependencies name version;
        requires-python = pythonRequirement python;
      }
      // lib.optionalAttrs (optionalDependencies != { }) {
        optional-dependencies = optionalDependencies;
      };
      tool.uv = {
        environments = base.pythonEnvironmentMarkers;
      }
      // lib.optionalAttrs (constraintDependencies != [ ]) {
        constraint-dependencies = constraintDependencies;
      }
      // lib.optionalAttrs (extraBuildDependencies != { }) {
        extra-build-dependencies = extraBuildDependencies;
      };
    };

  overrideIfPresent =
    prev: overrides:
    lib.mapAttrs (name: override: prev.${name}.overrideAttrs override) (
      lib.filterAttrs (name: _: prev ? ${name}) overrides
    );

  cudaComponent =
    name:
    let
      versioned = builtins.match "(.*)-cu[0-9]+" name;
    in
    if versioned == null then name else builtins.head versioned;

  overrideCudaComponent =
    prev: component: overrideAttrs:
    lib.genAttrs (lib.filter (name: cudaComponent name == component) (lib.attrNames prev)) (
      name: prev.${name}.overrideAttrs overrideAttrs
    );

  isNativeWheel =
    package:
    let
      src = package.src or null;
    in
    lib.isDerivation package
    && lib.isAttrs src
    && lib.hasSuffix ".whl" src.name
    && !lib.hasSuffix "-none-any.whl" src.name;

  mkLinuxNativeWheelOverlay =
    python:
    let
      sitePackages = python.sitePackages;
    in
    final: prev:
    lib.mapAttrs (
      name: package:
      if isNativeWheel package then
        package.overrideAttrs (
          oldAttrs:
          let
            providers = lib.filter (dependency: dependency.pname != package.pname && isNativeWheel dependency) (
              final.resolveVirtualEnv { ${name} = [ ]; }
            );
          in
          {
            buildInputs = (oldAttrs.buildInputs or [ ]) ++ providers;
            preFixup =
              (oldAttrs.preFixup or "")
              + lib.concatMapStrings (provider: ''
                addAutoPatchelfSearchPath ${provider}/${sitePackages}
              '') providers;
            autoPatchelfFlags = (oldAttrs.autoPatchelfFlags or [ ]) ++ [ "--preserve-origin" ];
            appendRunpaths = (oldAttrs.appendRunpaths or [ ]) ++ [
              "$ORIGIN"
              "/run/opengl-driver/lib"
            ];
            autoPatchelfIgnoreMissingDeps = (oldAttrs.autoPatchelfIgnoreMissingDeps or [ ]) ++ [
              "libcuda.so.1"
            ];
          }
        )
      else
        package
    ) prev;

  mkUvPythonSet =
    {
      python,
      pyproject,
      packageOverrides ? (_final: _prev: { }),
      sourcePreference ? "wheel",
      uvLock ? null,
      workspaceRoot ? base.packageDirectory,
    }:
    let
      lock = if uvLock == null then lib.importTOML (workspaceRoot + "/uv.lock") else uvLock;
      workspace = uv2nix.lib.workspace.loadWorkspace {
        inherit pyproject workspaceRoot;
        uvLock =
          if base.stdenv.hostPlatform.isDarwin then
            wheel.filterDarwinLock {
              inherit lock;
              inherit (python) pythonVersion;
              inherit (base) darwinMinVersion;
              targetArch = base.stdenv.hostPlatform.darwinArch;
            }
          else
            lock;
      };
    in
    (callPackage pyprojectNix.build.packages { inherit python; }).overrideScope (
      lib.composeManyExtensions [
        pyprojectBuildSystems.overlays.wheel
        (workspace.mkPyprojectOverlay { inherit sourcePreference; })
        packageOverrides
      ]
    );

  mkUvApplication =
    {
      pname,
      python,
      pyproject,
      meta,
      doInstallCheck ? base.canExecute,
      expectedExecutables ? [ ],
      extraVenvDependencies ? { },
      extras ? [ ],
      installCheck ? "",
      nativeInstallCheckInputs ? [ ],
      packageName ? pname,
      packageOverrides ? (_final: _prev: { }),
      pinPath ? base.defaultPinPath,
      postInstall ? "",
      preVersionCheck ? "",
      sourcePreference ? "wheel",
      uvLock ? null,
      versionCheckKeepEnvironment ? [ ],
      versionCheckProgram ? "${placeholder "out"}/bin/${pname}",
      versionCheckProgramArg ? "--version",
      workspaceRoot ? base.packageDirectory,
    }:
    let
      pin = base.readPin pinPath;
      resolve = value: if builtins.isFunction value then value pin else value;
      pythonSet = mkUvPythonSet {
        inherit
          packageOverrides
          python
          sourcePreference
          uvLock
          workspaceRoot
          ;
        pyproject = resolve pyproject;
      };
    in
    (mkApplication {
      venv = pythonSet.mkVirtualEnv "${pname}-env" (
        builtins.listToAttrs [
          {
            name = packageName;
            value = extras;
          }
        ]
        // extraVenvDependencies
      );
      package = pythonSet.${packageName};
    }).overrideAttrs
      (
        oldAttrs:
        {
          inherit pname;
          inherit (pin) version;

          strictDeps = true;
          __structuredAttrs = true;

          nativeInstallCheckInputs =
            (oldAttrs.nativeInstallCheckInputs or [ ]) ++ [ base.versionCheckHook ] ++ nativeInstallCheckInputs;

          postInstall = (oldAttrs.postInstall or "") + postInstall;

          inherit
            doInstallCheck
            versionCheckKeepEnvironment
            versionCheckProgram
            versionCheckProgramArg
            ;
          installCheckPhase = base.mkInstallCheckPhase {
            inherit expectedExecutables;
            executable = versionCheckProgram;
            extra = installCheck;
          };

          passthru = (oldAttrs.passthru or { }) // {
            uvLockSpec =
              version: if builtins.isFunction pyproject then pyproject { inherit version; } else pyproject;
          };

          meta = {
            mainProgram = pname;
            platforms = base.supportedSystems;
            sourceProvenance = with lib.sourceTypes; [ binaryNativeCode ];
          }
          // resolve meta;
        }
        // lib.optionalAttrs (preVersionCheck != "") { inherit preVersionCheck; }
      );
in
{
  inherit
    cudaComponent
    isNativeWheel
    mkLinuxNativeWheelOverlay
    mkUvApplication
    mkUvLockProject
    mkUvPythonSet
    overrideCudaComponent
    overrideIfPresent
    pythonRequirement
    ;
}

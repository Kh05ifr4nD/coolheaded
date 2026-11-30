{
  base,
  callPackage,
  callPackages,
  fetchurl,
  lib,
  pyprojectBuildSystems,
  pyprojectNix,
  uv2nix,
}:

let
  inherit (callPackages pyprojectNix.build.util { }) mkApplication;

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

  mkDarwinWheelOverlay =
    {
      python,
      uvLockPath,
      maxMacOsMajor ? base.darwinTargetMajorVersion,
    }:
    let
      targetArch = if base.stdenv.hostPlatform.isAarch64 then "arm64" else "x86_64";
      cpTag = "cp" + builtins.replaceStrings [ "." ] [ "" ] python.pythonVersion;
      lockPackages = (builtins.fromTOML (builtins.readFile uvLockPath)).package or [ ];

      parseDarwinWheelScore =
        filename:
        let
          stem = lib.removeSuffix ".whl" filename;
          parts = lib.splitString "-" stem;
          count = builtins.length parts;
          abiTag = builtins.elemAt parts (count - 2);
          platformField = builtins.elemAt parts (count - 1);
          abiCompatible =
            abiTag == "abi3" || abiTag == "none" || abiTag == cpTag || lib.hasPrefix "${cpTag}" abiTag;
          parseTag =
            tag:
            let
              match = builtins.match "macosx_([0-9]+)_([0-9]+)_(arm64|x86_64|universal2)" tag;
            in
            if match == null then
              null
            else
              let
                major = lib.toInt (builtins.elemAt match 0);
                minor = lib.toInt (builtins.elemAt match 1);
                arch = builtins.elemAt match 2;
              in
              if major <= maxMacOsMajor && (arch == targetArch || arch == "universal2") then
                (if arch == targetArch then 1000000 else 0) + major * 1000 + minor
              else
                null;
          scores = lib.filter (score: score != null) (map parseTag (lib.splitString "." platformField));
        in
        if !(lib.hasSuffix ".whl" filename) || count < 5 || !abiCompatible || scores == [ ] then
          null
        else
          lib.foldl' lib.max (-1) scores;

      wheelFilename = url: lib.last (lib.splitString "/" url);

      bestWheelFor =
        name: version:
        let
          locked = lib.findFirst (
            package: (package.name or null) == name && (package.version or null) == version
          ) null lockPackages;
          candidates =
            if locked == null then
              [ ]
            else
              lib.filter (entry: entry.score != null) (
                map (wheel: {
                  inherit wheel;
                  score = parseDarwinWheelScore (wheelFilename wheel.url);
                }) (locked.wheels or [ ])
              );
        in
        if candidates == [ ] then
          null
        else
          lib.foldl' (best: cur: if cur.score > best.score then cur else best) (builtins.head candidates) (
            builtins.tail candidates
          );
    in
    final: prev:
    lib.mapAttrs (
      name: package:
      if !lib.isDerivation package || !(package ? version) || !(package ? passthru) then
        package
      else
        let
          currentFormat = package.passthru.format or null;
          best = bestWheelFor name package.version;
          currentSrcName = if lib.isAttrs (package.src or null) then package.src.name or "" else "";
          currentScore = if currentFormat == "wheel" then parseDarwinWheelScore currentSrcName else null;
          shouldSwitchToWheel =
            best != null && (currentFormat != "wheel" || (currentScore != null && best.score > currentScore));
        in
        if !shouldSwitchToWheel then
          package
        else
          package.overrideAttrs (
            oldAttrs:
            {
              src = fetchurl { inherit (best.wheel) url hash; };
            }
            // lib.optionalAttrs (currentFormat != "wheel") {
              dontStrip = true;
              nativeBuildInputs = [ final.pyprojectWheelHook ];
              passthru = oldAttrs.passthru // {
                format = "wheel";
              };
            }
          )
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
      workspace = uv2nix.lib.workspace.loadWorkspace (
        { inherit pyproject workspaceRoot; } // lib.optionalAttrs (uvLock != null) { inherit uvLock; }
      );
      overlay = workspace.mkPyprojectOverlay { inherit sourcePreference; };
      uvLockPath = if uvLock != null then uvLock else workspaceRoot + "/uv.lock";
      darwinWheelOverlays =
        lib.optional (base.stdenv.hostPlatform.isDarwin && builtins.pathExists uvLockPath)
          (mkDarwinWheelOverlay {
            inherit python uvLockPath;
          });
    in
    (callPackage pyprojectNix.build.packages { inherit python; }).overrideScope (
      lib.composeManyExtensions (
        [
          pyprojectBuildSystems.overlays.wheel
          overlay
        ]
        ++ darwinWheelOverlays
        ++ [ packageOverrides ]
      )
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
    mkDarwinWheelOverlay
    mkLinuxNativeWheelOverlay
    mkUvApplication
    mkUvLockProject
    mkUvPythonSet
    overrideCudaComponent
    overrideIfPresent
    pythonRequirement
    ;
}

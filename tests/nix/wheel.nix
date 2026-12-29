{ lib, pkgs }:

let
  inherit (import ../../lib/nix/wheel.nix { inherit lib; }) selectDarwinWheel filterDarwinLock;
  wheel = filename: {
    inherit filename;
    url = "https://example.invalid/${filename}";
  };
  permutations =
    values:
    if values == [ ] then
      [ [ ] ]
    else
      lib.concatMap (
        value: map (rest: [ value ] ++ rest) (permutations (lib.remove value values))
      ) values;
  choose =
    pythonVersion: darwinMinVersion: targetArch: wheels:
    selectDarwinWheel {
      inherit
        pythonVersion
        darwinMinVersion
        targetArch
        wheels
        ;
    };
  base = [
    (wheel "mlx_metal-0.1-cp314-cp314-macosx_14_0_arm64.whl")
    (wheel "mlx_metal-0.1-cp314-cp314-macosx_13_0_arm64.whl")
    (wheel "mlx_metal-0.1-cp314-cp314-macosx_14_1_arm64.whl")
    (wheel "mlx_metal-0.1-cp314t-cp314t-macosx_14_0_arm64.whl")
    (wheel "mlx_metal-0.1-cp314-abi3-macosx_12_0_universal2.whl")
  ];
  filteredPackages =
    lock:
    (filterDarwinLock {
      inherit lock;
      pythonVersion = "3.14";
      darwinMinVersion = "14.0";
      targetArch = "arm64";
    }).package;
  lockedPackages = filteredPackages (lib.importTOML ../../packages/minerU/uv.lock);
  selectedLockedWheel =
    name:
    let
      locked = lib.findFirst (
        package: package.name == name
      ) (throw "missing locked package ${name}") lockedPackages;
    in
    assert builtins.length locked.wheels == 1;
    builtins.head locked.wheels;
  newer = wheel "demo-1-cp314-cp314-macosx_14_1_arm64.whl";
  portable = wheel "demo-1-py3-none-any.whl";
  registryPackage = {
    source.registry = "https://pypi.org/simple";
    sdist.url = "demo.tar.gz";
  };
  filteredPackage =
    wheels:
    builtins.head (filteredPackages {
      package = [ (registryPackage // { inherit wheels; }) ];
    });
  baseExpected = "mlx_metal-0.1-cp314-cp314-macosx_14_0_arm64.whl";
  orderings = permutations base;
  assertions = [
    (builtins.length orderings == 120)
    (lib.all (ordered: (choose "3.14" "14.0" "arm64" ordered).filename == baseExpected) orderings)
    (
      (filteredPackage [
        newer
        portable
      ]).wheels == [ portable ]
    )
    ((filteredPackage [ newer ]) == registryPackage // { wheels = [ ]; })
    (
      (choose "3.13" "14.0" "arm64" [
        (wheel "demo-1-cp314-cp314-macosx_14_0_arm64.whl")
        (wheel "demo-1-cp313-cp313-macosx_14_0_arm64.whl")
      ]).filename == "demo-1-cp313-cp313-macosx_14_0_arm64.whl"
    )
    (lib.all
      (tags: (choose "3.14" "14.0" "arm64" [ (wheel "demo-1-${tags}-macosx_14_0_arm64.whl") ]) == null)
      [
        "cp314t-cp314t"
        "cp314-cp314t"
        "cp315-abi3"
        "cp27-abi3"
        "cp31-abi3"
        "py3-cp314"
        "py3-abi3"
        "cp313-cp314"
      ]
    )
    (
      (choose "3.14" "14.0" "arm64" [ (wheel "demo-1-cp37-abi3-macosx_14_0_arm64.whl") ]).filename
      == "demo-1-cp37-abi3-macosx_14_0_arm64.whl"
    )
    (lib.hasSuffix "-cp314-cp314-macosx_14_0_arm64.whl" (selectedLockedWheel "mlx").url)
    (lib.hasSuffix "_arm64.whl" (selectedLockedWheel "opencv-python").url)
    (lib.hasSuffix "-py3-none-macosx_14_0_arm64.whl" (selectedLockedWheel "mlx-metal").url)
    (
      (choose "3.14" "14.0" "arm64" [
        (wheel "demo-1-cp314-cp314-macosx_14_1_arm64.whl")
        (wheel "demo-1-cp314-cp314-macosx_13_9_arm64.whl")
      ]).filename == "demo-1-cp314-cp314-macosx_13_9_arm64.whl"
    )
    (
      (choose "3.14" "14.0" "x86_64" [
        (wheel "demo-1-cp314-cp314-macosx_14_0_arm64.whl")
        (wheel "demo-1-cp314-cp314-macosx_13_0_universal2.whl")
      ]).filename == "demo-1-cp314-cp314-macosx_13_0_universal2.whl"
    )
    (
      (choose "3.14" "14.0" "arm64" [
        (wheel "z_demo-1-cp314-cp314-macosx_14_0_arm64.whl")
        (wheel "a_demo-1-cp314-cp314-macosx_14_0_arm64.whl")
      ]).filename == "a_demo-1-cp314-cp314-macosx_14_0_arm64.whl"
    )
  ];
in
assert lib.all (result: result) assertions;
pkgs.runCommand "darwin-wheel-selection" { } ''
  touch "$out"
''

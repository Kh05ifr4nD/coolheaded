{ lib }:

let
  filenameOf = wheel: wheel.filename or (baseNameOf (wheel.url or wheel.path));

  preferred =
    left: right:
    let
      order = builtins.compareVersions left.version right.version;
    in
    if left.native != right.native then
      left.native
    else if order != 0 then
      order > 0
    else
      left.filename < right.filename;

  selectDarwinWheel =
    {
      pythonVersion,
      darwinMinVersion,
      targetArch,
      wheels,
    }:
    let
      pyVersion = builtins.replaceStrings [ "." ] [ "" ] pythonVersion;
      cpTag = "cp${pyVersion}";
      compatible =
        python: abi:
        (python == cpTag && (abi == cpTag || abi == "none"))
        || ((python == "py3" || python == "py${pyVersion}") && abi == "none")
        || (
          abi == "abi3"
          && builtins.match "cp3([2-9]|[1-9][0-9]+)" python != null
          && lib.toInt (lib.removePrefix "cp" python) <= lib.toInt pyVersion
        );
      candidatesFor =
        wheel:
        let
          filename = filenameOf wheel;
          fields = lib.splitString "-" (lib.removeSuffix ".whl" filename);
          count = builtins.length fields;
          tags = offset: lib.splitString "." (builtins.elemAt fields (count - offset));
          candidate =
            tag:
            let
              match = builtins.match "macosx_([0-9]+_[0-9]+)_([A-Za-z0-9_]+)" tag;
              version = builtins.replaceStrings [ "_" ] [ "." ] (builtins.elemAt match 0);
              arch = builtins.elemAt match 1;
              native = arch == targetArch;
            in
            lib.optional
              (match != null && (native || arch == "universal2") && lib.versionAtLeast darwinMinVersion version)
              {
                inherit
                  wheel
                  filename
                  native
                  version
                  ;
              };
        in
        if
          lib.hasSuffix ".whl" filename
          && count >= 5
          && lib.any (python: lib.any (compatible python) (tags 2)) (tags 3)
        then
          lib.concatMap candidate (tags 1)
        else
          [ ];
      ordered = lib.sort preferred (lib.concatMap candidatesFor wheels);
    in
    if ordered == [ ] then null else (builtins.head ordered).wheel;

  # uv2nix checks the SDK version, which can exceed the deployment target.
  filterDarwinLock =
    {
      lock,
      pythonVersion,
      darwinMinVersion,
      targetArch,
    }:
    let
      filterPackage =
        package:
        if !(package.source ? registry && package ? wheels) then
          package
        else
          let
            selected = selectDarwinWheel {
              inherit pythonVersion darwinMinVersion targetArch;
              inherit (package) wheels;
            };
          in
          package
          // {
            wheels =
              if selected == null then
                lib.filter (entry: lib.hasSuffix "-any.whl" (filenameOf entry)) package.wheels
              else
                [ selected ];
          };
    in
    lock // { package = map filterPackage lock.package; };
in
{
  inherit filterDarwinLock selectDarwinWheel;
}

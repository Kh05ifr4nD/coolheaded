{
  fetchurl,
  lib,
  makeWrapper,
  packageLib,
  stdenvNoCC,
}:

let
  pin = packageLib.readPin ./pin.json;
in
stdenvNoCC.mkDerivation {
  pname = "furyBrowser";
  inherit (pin) version;

  src = fetchurl {
    url = "https://github.com/furyteamtop/fury-antidetect-browser/releases/download/v${pin.version}/fury-${pin.version}-macos-arm64.app.tar.gz";
    hash = pin.platformPackageHashes.aarch64-darwin;
  };

  sourceRoot = ".";
  nativeBuildInputs = [ makeWrapper ];
  dontBuild = true;
  dontFixup = true;

  installPhase = ''
    runHook preInstall

    mkdir -p "$out/Applications"
    cp -a Fury.app "$out/Applications/"

    makeWrapper /usr/bin/open "$out/bin/furyBrowser" \
      --add-flag -a \
      --add-flag "$out/Applications/Fury.app" \
      --add-flag --args

    runHook postInstall
  '';

  meta = {
    description = "Free, open-source anti-detect browser";
    homepage = "https://furybrowser.dev";
    changelog = "https://github.com/furyteamtop/fury-antidetect-browser/releases/tag/v${pin.version}";
    license = lib.licenses.agpl3Plus;
    mainProgram = "furyBrowser";
    platforms = builtins.attrNames pin.platformPackageHashes;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}

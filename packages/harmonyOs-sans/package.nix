{
  lib,
  stdenvNoCC,
  fetchurl,
  unzip,
}:
let
  pin = builtins.fromJSON (builtins.readFile ./pin.json);
in
stdenvNoCC.mkDerivation {
  pname = "harmonyOs-sans";
  inherit (pin) version;

  src = fetchurl {
    name = "harmonyOs-sans.zip";
    url = "https://media.githubusercontent.com/media/huawei-fonts/HarmonyOS-Sans/${pin.rev}/HarmonyOS%20Sans.zip";
    hash = pin.packageHash;
  };

  nativeBuildInputs = [ unzip ];
  sourceRoot = "HarmonyOS Sans";

  passthru.updateVersionScheme = "calendar";

  installPhase = ''
    runHook preInstall
    find . -name '*.ttf' -exec install -Dm644 -t "$out/share/fonts/truetype" {} +
    runHook postInstall
  '';

  meta = {
    description = "Huawei HarmonyOS Sans font";
    homepage = "https://github.com/huawei-fonts/HarmonyOS-Sans";
    license = lib.licenses.unfreeRedistributable;
    platforms = lib.platforms.all;
  };
}

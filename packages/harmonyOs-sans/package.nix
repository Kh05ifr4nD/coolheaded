{
  fontconfig,
  lib,
  packageLib,
  stdenvNoCC,
  fetchurl,
  unzip,
}:
let
  pin = packageLib.readPin ./pin.json;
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
    install -Dm644 HarmonyOS_Sans/LICENSE.txt "$out/share/licenses/harmonyOs-sans/LICENSE.txt"
    runHook postInstall
  '';

  doInstallCheck = true;
  nativeInstallCheckInputs = [ fontconfig ];
  installCheckPhase = ''
    runHook preInstallCheck
    fonts="$out/share/fonts/truetype"
    test "$(fc-query -f '%{family}' "$fonts/HarmonyOS_Sans_Regular.ttf")" = 'HarmonyOS Sans'
    test "$(fc-query -f '%{family}' "$fonts/HarmonyOS_Sans_SC_Regular.ttf")" = 'HarmonyOS Sans SC'
    runHook postInstallCheck
  '';

  meta = {
    description = "Huawei HarmonyOS Sans font";
    homepage = "https://github.com/huawei-fonts/HarmonyOS-Sans";
    license = lib.licenses.unfree;
    platforms = lib.platforms.all;
  };
}

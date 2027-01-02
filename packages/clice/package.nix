{
  jq,
  lib,
  packageLib,
}:

let
  pin = packageLib.readPin ./pin.json;
in
packageLib.mkGitHubReleaseBinaryPackage {
  pname = "clice";
  owner = "clice-io";
  targets = builtins.fromJSON (builtins.readFile ./targets.json);
  asset = { version, target }: "clice-${version}.${target}.tar.gz";
  binaryVersion = "g${builtins.substring 0 7 pin.rev}";

  installPhase = ''
    runHook preInstall

    install -Dm755 bin/clice "$out/bin/clice"
    cp -R lib "$out/lib"
    install -Dm644 clice.toml "$out/share/clice/clice.toml"
    install -Dm644 LICENSE "$out/share/licenses/clice/LICENSE"

    runHook postInstall
  '';

  preFixup = lib.optionalString packageLib.isLinux ''
    dontPatchELF=1
  '';

  nativeInstallCheckInputs = [ jq ];
  installCheck = {
    helpContains = "serve";
    extra = ''
      cd "$TMPDIR"
      export HOME="$TMPDIR"
      printf '#include <stddef.h>\nsize_t answer() { return 42; }\n' > sample.cpp
      PATH="$out/bin" clice inspect document-links sample.cpp --workspace . |
        jq -e --arg root "$out/lib/clang/" '
          .files["sample.cpp"].result[0].target |
          startswith($root) and endswith("/include/stddef.h")
        '
      PATH="$out/bin" clice inspect document-symbols sample.cpp --workspace . |
        jq -e '.files["sample.cpp"].result | any(.name == "answer" and .kind == "Function")'
    '';
  };

  meta = {
    description = "Clang-based language server and command-line tools for C, C++, Objective-C and CUDA";
    license = lib.licenses.asl20;
  };
}

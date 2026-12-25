{
  autoPatchelfHook,
  darwin,
  fetchurl,
  lib,
  makeWrapper,
  packageLib,
  rustToolchain ? null,
  stdenv,
  unzip,
  zlib,
}:

let
  inherit (stdenv.hostPlatform) isDarwin isLinux system;
  pin = packageLib.readPin ./pin.json;
  rustToolchainMeta = builtins.fromJSON (builtins.readFile ./rustToolchain.json);
  rustTarget = packageLib.releaseTarget "verus" packageLib.rustTargetTriples;

  fetchRustComponent =
    component:
    fetchurl {
      url = "https://static.rust-lang.org/dist/${rustToolchainMeta.date}/${component}-${rustToolchainMeta.version}-${rustTarget}.tar.xz";
      hash =
        rustToolchainMeta.components.${component}.${system}
          or (throw "Missing Rust ${component} ${rustToolchainMeta.version} hash for ${system}");
    };

  bundledRustToolchain = stdenv.mkDerivation {
    pname = "verus-rust-toolchain";
    inherit (rustToolchainMeta) version;

    dontUnpack = true;
    dontConfigure = true;
    dontBuild = true;
    dontStrip = true;
    strictDeps = true;
    __structuredAttrs = true;

    nativeBuildInputs = lib.optionals isLinux [ autoPatchelfHook ];
    buildInputs = lib.optionals isLinux [
      stdenv.cc.cc.lib
      zlib
    ];

    installPhase = ''
      runHook preInstall

      work="$TMPDIR/rust-toolchain"
      mkdir -p "$work" "$out/bin" "$out/lib"

      tar -xJf ${fetchRustComponent "rustc"} -C "$work"
      tar -xJf ${fetchRustComponent "rust-std"} -C "$work"
      tar -xJf ${fetchRustComponent "cargo"} -C "$work"
      chmod -R u+w "$work"

      rustcRoot="$work/rustc-${rustToolchainMeta.version}-${rustTarget}/rustc"
      rustStdRoot="$work/rust-std-${rustToolchainMeta.version}-${rustTarget}/rust-std-${rustTarget}"
      cargoRoot="$work/cargo-${rustToolchainMeta.version}-${rustTarget}/cargo"

      cp -a "$rustcRoot/bin/rustc" "$rustcRoot/bin/rustdoc" "$out/bin/"
      cp -a "$cargoRoot/bin/cargo" "$out/bin/"
      cp -a "$rustcRoot/lib/." "$out/lib/"
      cp -a "$rustStdRoot/lib/." "$out/lib/"

      runHook postInstall
    '';

    preFixup = lib.optionalString isLinux ''
      addAutoPatchelfSearchPath "$out/lib"
    '';
  };

  effectiveRustToolchain = if rustToolchain != null then rustToolchain else bundledRustToolchain;

  targets = {
    aarch64-darwin = "arm64-macos";
    aarch64-linux = "arm64-linux";
    x86_64-linux = "x86-linux";
  };
in
packageLib.mkGitHubReleaseBinaryPackage {
  pname = "verus";
  owner = "verus-lang";
  inherit targets;
  tag = _: "release/${pin.binaryVersion}";
  asset = { target, ... }: "verus-${pin.binaryVersion}-${target}.zip";
  expectedExecutables = [
    "cargo-verus"
    "verus"
  ];

  nativeBuildInputs = [
    makeWrapper
    unzip
  ]
  ++ lib.optionals isLinux [ autoPatchelfHook ]
  ++ lib.optionals isDarwin [
    darwin.autoSignDarwinBinariesHook
    darwin.cctools
  ];
  buildInputs = lib.optionals isLinux [ stdenv.cc.cc.lib ];

  installPhase = ''
    runHook preInstall

    mkdir -p "$out/libexec/verus" "$out/bin"
    cp -a . "$out/libexec/verus/"
    rm -f "$out/libexec/verus/macos_allow_gatekeeper.sh"
    chmod +x \
      "$out/libexec/verus/verus" \
      "$out/libexec/verus/cargo-verus" \
      "$out/libexec/verus/rust_verify" \
      "$out/libexec/verus/z3"

    for bin in verus cargo-verus; do
      makeWrapper "$out/libexec/verus/$bin" "$out/bin/$bin" \
        --prefix PATH : "${lib.makeBinPath [ effectiveRustToolchain ]}:$out/libexec/verus" \
        --set VERUS_USE_RUSTUP 0 \
        --set VERUS_Z3_PATH "$out/libexec/verus/z3"
    done

    runHook postInstall
  '';

  preFixup =
    lib.optionalString isLinux ''
      addAutoPatchelfSearchPath "${effectiveRustToolchain}/lib"
    ''
    + lib.optionalString isDarwin ''
      install_name_tool -add_rpath "${effectiveRustToolchain}/lib" "$out/libexec/verus/rust_verify"
    '';

  installCheck.extra = ''
    sample="$TMPDIR/ok.rs"
    cat > "$sample" <<'EOF'
    use vstd::prelude::*;
    verus! { proof fn ok() ensures 1 + 1 == 2 {} }
    fn main() {}
    EOF
    "$out/bin/verus" "$sample"
  '';

  passthru.updateVersionScheme = "calendar";

  meta = {
    description = "Verified Rust for low-level systems code";
    license = lib.licenses.mit;
  };
}

{
  autoPatchelfHook,
  lib,
  makeWrapper,
  packageLib,
  rustfmt,
  stdenv,
}:

let
  inherit (stdenv.hostPlatform) isLinux;
  targets = {
    aarch64-darwin = packageLib.rustTargetTriples.aarch64-darwin;
    x86_64-linux = packageLib.rustTargetTriples.x86_64-linux;
  };
in
packageLib.mkGitHubReleaseBinaryPackage {
  pname = "verusfmt";
  owner = "verus-lang";
  inherit targets;
  asset = { target, ... }: "verusfmt-${target}.tar.xz";

  nativeBuildInputs = [ makeWrapper ] ++ lib.optionals isLinux [ autoPatchelfHook ];
  buildInputs = lib.optionals isLinux [ stdenv.cc.cc.lib ];

  installPhase = ''
    runHook preInstall

    install -Dm755 verusfmt "$out/libexec/verusfmt/verusfmt"
    install -Dm644 LICENSE "$out/share/licenses/verusfmt/LICENSE"

    makeWrapper "$out/libexec/verusfmt/verusfmt" "$out/bin/verusfmt" \
      --prefix PATH : "${lib.makeBinPath [ rustfmt ]}"

    runHook postInstall
  '';

  installCheck.extra = ''
    sample="$TMPDIR/sample.rs"
    cat > "$sample" <<'EOF'
    verus!{proof fn ok(){}}
    EOF
    cp "$sample" "$sample.orig"
    "$out/bin/verusfmt" "$sample"
    if cmp -s "$sample.orig" "$sample"; then
      failCheck "verusfmt left the unformatted sample unchanged"
    fi
    "$out/bin/verusfmt" --check "$sample"
  '';

  meta = {
    description = "Opinionated code formatter for Verus";
    license = lib.licenses.mit;
  };
}

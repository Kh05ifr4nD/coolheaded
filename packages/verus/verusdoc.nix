{
  fetchzip,
  pin,
  rustPlatform,
  yq-go,
}:

rustPlatform.buildRustPackage {
  pname = "verusdoc";
  version = pin.binaryVersion;

  src = fetchzip {
    url = "https://codeload.github.com/verus-lang/verus/tar.gz/refs/tags/release/${pin.binaryVersion}";
    extension = "tar.gz";
    hash = pin.packageHash;
  };

  cargoLock.lockFile = ./Cargo.lock;
  nativeBuildInputs = [ yq-go ];
  sourceRoot = "workspace";
  unpackPhase = ''
    runHook preUnpack
    mkdir "$sourceRoot"
    (cd "$sourceRoot" && bash ${./workspace.sh} "$src/source" ${./Cargo.lock})
    runHook postUnpack
  '';

  meta.mainProgram = "verusdoc";
}

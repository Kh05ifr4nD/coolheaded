{ pkgs }:

let
  hash = "sha256-lLmRm0j3ASg24OJcPxFJIlUn9SHWISyNrZNwdmXpR2U=";
  source = pkgs.lib.fileset.toSource {
    root = ../.;
    fileset = pkgs.lib.fileset.unions [
      ../package.json
      ../bun.lock
      ../bunfig.toml
    ];
  };
in
pkgs.runCommand "coolheaded-bun-dependencies"
  {
    nativeBuildInputs = [ pkgs.bun ];
    outputHash = hash;
    outputHashAlgo = "sha256";
    outputHashMode = "recursive";
  }
  ''
    export HOME="$TMPDIR/home"
    mkdir -p "$HOME" "$out"
    cp -r ${source}/. .
    bun install --frozen-lockfile --ignore-scripts --backend copyfile
    mv node_modules "$out/"
  ''

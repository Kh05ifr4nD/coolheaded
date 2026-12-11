{ pkgs }:

let
  inherit (pkgs) lib;
  bun = lib.getExe pkgs.bun;
  darwinProfile = pkgs.writeText "coolheaded-tests.sb" ''
    (version 1)
    (allow default)
    (deny network* process-fork)
    (deny process-exec (require-not (literal "${bun}")))
    (deny file-write*)
    (allow file-write* (subpath (param "WRITABLE")) (literal "/dev/null"))
    (deny file-read* (subpath (param "REPO")))
    (allow file-read* (subpath (param "MODULES")))
  '';
in
pkgs.writeShellApplication {
  name = "coolheaded-test";
  runtimeInputs = [ pkgs.coreutils ];
  text = ''
    repo="$(pwd -P)"
    temp="$(mktemp -d)"
    temp="$(cd "$temp" && pwd -P)"
    trap 'rm -rf "$temp"' EXIT
    mkdir "$temp/src" "$temp/tmp"
    cp -R tests packages lib .github tsconfig.json bunfig.toml "$temp/src/"
    ln -s "$repo/node_modules" "$temp/src/node_modules"
    cd "$temp/src"
    export TMPDIR="$temp/tmp" COOLHEADED_TEST_ROOT="$repo"
    export COOLHEADED_GIT=${lib.getExe pkgs.git}
    mode="$1"
    shift
    case "$mode" in
      pure) suite=./tests/pure ;;
      write) suite=./tests/integration/write ;;
      *) exit 2 ;;
    esac
    if [ "$#" -eq 0 ]; then set -- "$suite"; fi
    ${
      if pkgs.stdenv.hostPlatform.isLinux then
        ''
          args=()
          if [[ "$mode" == write ]]; then args+=(--rw "$TMPDIR"); fi
          for key in TMPDIR COOLHEADED_TEST_ROOT COOLHEADED_GIT FAST_CHECK_SEED FAST_CHECK_RUNS FAST_CHECK_PATH FAST_CHECK_REPLAY_ARGUMENT; do
            if [[ -v "$key" ]]; then args+=(--env "$key"); fi
          done
          ${lib.getExe pkgs.landrun} --ro /proc/self --ro /nix/store \
            --ro "$PWD" --ro "$repo/node_modules" --rox ${bun} --rox ${pkgs.stdenv.cc.libc}/lib \
            "''${args[@]}" -- ${bun} test --preserve-symlinks "$@"
        ''
      else
        ''
          writable="$temp/disabled"
          if [[ "$mode" == write ]]; then writable="$TMPDIR"; fi
          /usr/bin/sandbox-exec -D "REPO=$repo" -D "MODULES=$repo/node_modules" \
            -D "WRITABLE=$writable" -f ${darwinProfile} ${bun} test --preserve-symlinks "$@"
        ''
    }
  '';
}

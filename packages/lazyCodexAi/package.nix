{
  lib,
  stdenv,
  autoPatchelfHook,
  ast-grep,
  fetchurl,
  makeWrapper,
  nodejs,
  packageLib,
}:
let
  pname = "lazycodex-ai";
  pin = builtins.fromJSON (builtins.readFile ./pin.json);
  commentCheckerPin = builtins.fromJSON (builtins.readFile ./commentChecker.json);

  platform = packageLib.releaseTarget pname packageLib.npmReleaseTargets;
  commentCheckerSrc = fetchurl {
    url = "https://registry.npmjs.org/@code-yeongyu/comment-checker/-/comment-checker-${commentCheckerPin.version}.tgz";
    hash = commentCheckerPin.packageHash;
  };
  packageRoot = "${placeholder "out"}/libexec/lazycodex-ai";
  nodeExecutable = "${nodejs}/bin/node";
  astGrepExecutable = lib.getExe ast-grep;
  nodePath = lib.makeBinPath [
    nodejs
    ast-grep
  ];
in
packageLib.mkNpmTarballPackage {
  inherit pname;
  passthru.allowNonCommercialCache = true;
  changelog =
    { version, ... }: "https://github.com/code-yeongyu/oh-my-openagent/releases/tag/v${version}";

  nativeBuildInputs = [
    makeWrapper
  ]
  ++ lib.optionals stdenv.hostPlatform.isLinux [ autoPatchelfHook ];
  buildInputs = lib.optionals stdenv.hostPlatform.isLinux [ stdenv.cc.cc.lib ];

  unpackPhase = ''
    runHook preUnpack
    tar -xzf "$src" --strip-components=1
    runHook postUnpack
  '';

  installPhase = ''
    runHook preInstall

    . ${../../lib/package.sh}

    packageRoot="$out/libexec/lazycodex-ai"
    mkdir -p "$packageRoot" "$out/bin"
    cp -R . "$packageRoot/"
    docs="$out/share/doc/lazycodex-ai"
    mkdir -p "$docs"
    ln -s ../../../libexec/lazycodex-ai/LICENSE.md "$docs/LICENSE.md"
    cat > "$docs/NOTICE" <<'EOF'
    Modified by Coolheaded for Nix. This build uses packaged runtimes, adapts
    installer and cleanup behavior, and removes Windows-only Git Bash integration.
    Distributed free of charge for non-commercial purposes. See LICENSE.md.
    EOF
    rm -f \
      "$packageRoot/.attrs.json" \
      "$packageRoot/.attrs.sh" \
      "$packageRoot/env-vars"

    LAZYCODEX_PACKAGE_ROOT="$packageRoot" \
      "${nodeExecutable}" ${./script/prepareOmoCodexInstaller.mjs}

    commentCheckerRoot="$packageRoot/runtime"
    mkdir -p "$commentCheckerRoot"
    tar -xzf ${commentCheckerSrc} --strip-components=3 -C "$commentCheckerRoot" \
      package/vendor/${platform}/comment-checker

    find "$packageRoot/packages/omo-codex/plugin" -type d -name .github -prune -exec rm -rf {} +

    LAZYCODEX_PACKAGE_ROOT="$packageRoot" \
      "${nodeExecutable}" ${./script/pruneOmoGitBash.mjs}

    LAZYCODEX_PACKAGE_ROOT="$packageRoot" \
    LAZYCODEX_MANAGED_FILES="${./script/managedFiles.mjs}" \
      "${nodeExecutable}" ${./script/hardenOmoCodexRuntime.mjs}

    pluginRoot="$packageRoot/packages/omo-codex/plugin"
    rm -rf \
      "$packageRoot/packages/git-bash-mcp" \
      "$packageRoot/dist/cli/install-codex/git-bash.d.ts" \
      "$pluginRoot/components/git-bash" \
      "$pluginRoot/components/rules/bundled-rules/windows-git-bash.md" \
      "$pluginRoot/components/rules/test/windows-git-bash-bundled-rule.test.ts" \
      "$pluginRoot/hooks/post-compact-resetting-git-bash-mcp-reminder.json" \
      "$pluginRoot/hooks/pre-tool-use-recommending-git-bash-mcp.json"

    LAZYCODEX_PLUGIN_ROOT="$packageRoot/packages/omo-codex/plugin" \
    LAZYCODEX_NODE_EXECUTABLE="${nodeExecutable}" \
    LAZYCODEX_SG_EXECUTABLE="${astGrepExecutable}" \
      "${nodeExecutable}" ${./script/rewriteOmoPluginRuntimeJson.mjs}

    makeWrapper "${nodejs}/bin/node" "$out/bin/lazycodex-ai" \
      --add-flags "$packageRoot/packages/omo-codex/scripts/install-local.mjs" \
      --set LAZYCODEX_AI_NIX_SKIP_CACHE_NPM 1 \
      --set OMO_AST_GREP_SG_PATH "${astGrepExecutable}" \
      --prefix PATH : "${nodePath}"

    runHook postInstall
  '';

  versionCheckProgram = "${placeholder "out"}/bin/lazycodex-ai";
  installCheck.extra = import ./installCheck.nix {
    inherit
      commentCheckerPin
      nodeExecutable
      packageRoot
      pin
      ;
  };

  meta = {
    homepage = "https://www.npmjs.com/package/lazycodex-ai";
    license = lib.licenses.sustainableUse;
    description = "Agent harness for complex codebases";
  };
}

{
  lib,
  packageLib,
  cacert,
  ffmpeg,
  libheif,
  python3,
  rdma-core,
  tbb,
  vulkan-loader,
  withTorch ? false,
  withFull ? false,
}:
if withTorch && withFull then
  throw "minerU withTorch and withFull are mutually exclusive"
else if (withTorch || withFull) && !packageLib.stdenv.hostPlatform.isLinux then
  throw "minerUTorch and minerUFull are Linux-only"
else
  let
    pname = "mineru";
    linuxAccelerated = withTorch || withFull;
    sitePackages = python3.sitePackages;

    pyproject =
      pin:
      packageLib.mkUvLockProject {
        dependencies = [
          "mineru[torch,full]==${pin.version}"
          "mineru-vl-utils[mlx]; sys_platform == 'darwin' and platform_machine == 'arm64'"
        ];
        constraintDependencies = [
          # Upstream mineru enforces vllm>=0.29.0 with transformers>=5.23.0 at runtime
          # (ensure_vllm_transformers_compatibility) without declaring it in requires_dist.
          "vllm>=0.29.0; sys_platform == 'linux'"
        ];
        extraBuildDependencies = {
          jieba = [ "setuptools" ];
        };
        python = python3;
      };

    extras = lib.optionals withTorch [ "torch" ] ++ lib.optionals withFull [ "full" ];

    extraVenvDependencies = lib.optionalAttrs packageLib.stdenv.hostPlatform.isDarwin {
      mineru-vl-utils = [ "mlx" ];
    };

    cudnnCheck = ''
      import ctypes
      from pathlib import Path
      import nvidia.cudnn

      cudnnLibs = [
          libPath
          for path in map(Path, nvidia.cudnn.__path__)
          for libPath in sorted((path / "lib").glob("libcudnn.so.*"))
          if libPath.is_file()
      ]
      if not cudnnLibs:
          raise SystemExit("missing libcudnn.so.*")
      if ctypes.CDLL(str(cudnnLibs[0])).cudnnGetVersion() <= 0:
          raise SystemExit("cudnnGetVersion failed")
    '';

    distributionCheck =
      if packageLib.stdenv.hostPlatform.isDarwin then
        ''
          require("mlx-vlm")
          require("torch")
          require("torchvision")
          require("transformers")
          forbid("vllm")
          importlib.import_module("mlx.core")
          metalWheel = importlib.metadata.distribution("mlx-metal").read_text("WHEEL")
          expectedTag = "-macosx_${toString packageLib.darwinTargetMajorVersion}_0_arm64"
          if metalWheel is None or not any(
              line.startswith("Tag: ") and line.endswith(expectedTag)
              for line in metalWheel.splitlines()
          ):
              raise SystemExit(f"mlx-metal must use a {expectedTag} wheel")
        ''
      else if withFull then
        ''
          require("torch")
          require("torchvision")
          require("transformers")
          require("vllm")
          importlib.import_module("torch")
          from mineru.model.vlm.engine_utils import ensure_vllm_transformers_compatibility

          ensure_vllm_transformers_compatibility()
          ${cudnnCheck}
        ''
      else if withTorch then
        ''
          require("torch")
          require("torchvision")
          require("transformers")
          forbid("vllm")
          importlib.import_module("torch")
          ${cudnnCheck}
        ''
      else
        ''
          forbid("torch")
          forbid("vllm")
        '';

    nativeOverrides =
      final: prev:
      let
        dependsOnTorch = oldAttrs: {
          passthru = oldAttrs.passthru // {
            dependencies = oldAttrs.passthru.dependencies // {
              torch = [ ];
            };
          };
        };
      in
      packageLib.overrideIfPresent prev (
        {
          mineru-llama-cpp = oldAttrs: { buildInputs = (oldAttrs.buildInputs or [ ]) ++ [ vulkan-loader ]; };
          modelscope-hub = oldAttrs: {
            postInstall = (oldAttrs.postInstall or "") + ''
              rm -f "$out/bin/modelscope" "$out/bin/ms"
            '';
          };
        }
        // lib.optionalAttrs packageLib.stdenv.hostPlatform.isDarwin {
          mlx = oldAttrs: {
            preFixup = (oldAttrs.preFixup or "") + ''
              for library in "$out/${sitePackages}"/mlx/*.so; do
                install_name_tool -add_rpath "${final.mlx-metal}/${sitePackages}/mlx/lib" "$library"
              done
            '';
          };
        }
        // lib.optionalAttrs withFull {
          flashinfer-python = oldAttrs: {
            postInstall = (oldAttrs.postInstall or "") + ''
              rm -f "$out/${sitePackages}/build_backend.py"
            '';
          };
          opencv-python-headless = oldAttrs: {
            postFixup = (oldAttrs.postFixup or "") + ''
              rm -rf "$out/${sitePackages}/cv2"
            '';
          };
          torch-c-dlpack-ext = oldAttrs: {
            postInstall = (oldAttrs.postInstall or "") + ''
              rm -f "$out/${sitePackages}/build_backend.py"
            '';
          };
        }
        // lib.optionalAttrs linuxAccelerated {
          numba = oldAttrs: { buildInputs = (oldAttrs.buildInputs or [ ]) ++ [ tbb ]; };
          torchaudio = dependsOnTorch;
          torchcodec =
            oldAttrs:
            dependsOnTorch oldAttrs
            // {
              buildInputs = (oldAttrs.buildInputs or [ ]) ++ [
                ffmpeg
                libheif
              ];
              autoPatchelfIgnoreMissingDeps = (oldAttrs.autoPatchelfIgnoreMissingDeps or [ ]) ++ [
                "libav*"
                "libsw*"
              ];
            };
        }
      )
      // lib.optionalAttrs linuxAccelerated (
        packageLib.overrideCudaComponent prev "nvidia-cufile" (oldAttrs: {
          buildInputs = (oldAttrs.buildInputs or [ ]) ++ [ rdma-core ];
        })
        // packageLib.overrideCudaComponent prev "nvidia-nvshmem" (oldAttrs: {
          autoPatchelfIgnoreMissingDeps = (oldAttrs.autoPatchelfIgnoreMissingDeps or [ ]) ++ [
            "libfabric.so.1"
            "libmlx5.so.1"
            "libmpi.so.40"
            "liboshmem.so.40"
            "libpmix.so.2"
            "libucp.so.0"
            "libucs.so.0"
          ];
        })
      );

    packageOverrides = lib.composeManyExtensions (
      lib.optional linuxAccelerated (packageLib.mkLinuxNativeWheelOverlay python3) ++ [ nativeOverrides ]
    );
  in
  packageLib.mkUvApplication {
    inherit
      extraVenvDependencies
      extras
      packageOverrides
      pname
      pyproject
      ;

    python = python3;
    expectedExecutables = [
      "mineru"
      "mineru-api"
      "mineru-kit"
      "mineru-models-download"
      "mineru-openai-server"
      "mineru-router"
      "mineru-webui"
    ];

    preVersionCheck = ''
      export HOME="$PWD/versionCheckHome"
      export XDG_CACHE_HOME="$PWD/versionCheckCache"
      mkdir -p "$HOME" "$XDG_CACHE_HOME"
    '';

    installCheck = ''
      export HOME="$PWD/installCheckHome"
      export XDG_CACHE_HOME="$PWD/installCheckCache"
      export TMPDIR="$PWD/installCheckTmp"
      export SSL_CERT_FILE="${cacert}/etc/ssl/certs/ca-bundle.crt"
      export REQUESTS_CA_BUNDLE="$SSL_CERT_FILE"
      mkdir -p "$HOME" "$XDG_CACHE_HOME" "$TMPDIR"

      "$out/bin/mineru" --help > /dev/null
      "$out/bin/mineru-api" --help > /dev/null
      "$out/bin/mineru-kit" --help > /dev/null
      "$out/bin/mineru-models-download" --help > /dev/null
      "$out/bin/mineru-openai-server" --help > /dev/null
      "$out/bin/mineru-router" --help > /dev/null
      "$out/bin/mineru-webui" --help > /dev/null

      mineruPython="$(dirname "$(readlink -f "$out/bin/mineru")")/python"
      test -x "$mineruPython" || failCheck "venv python missing next to mineru"

      "$mineruPython" - <<'PY'
      import importlib
      import importlib.metadata


      def present(name: str) -> bool:
          try:
              importlib.metadata.version(name)
          except importlib.metadata.PackageNotFoundError:
              return False
          return True


      def require(name: str) -> None:
          if not present(name):
              raise SystemExit(f"missing distribution: {name}")


      def forbid(name: str) -> None:
          if present(name):
              raise SystemExit(f"unexpected distribution: {name}")


      require("mineru")
      require("mineru-llama-cpp")
      require("onnxruntime")
      ${distributionCheck}
      PY
    '';

    meta = pin: {
      homepage = "https://github.com/opendatalab/MinerU";
      license = {
        deprecated = false;
        free = false;
        fullName = "MinerU Open Source License";
        licenseType = "simple";
        redistributable = true;
        shortName = "minerU";
        spdxId = "LicenseRef-MinerU-Open-Source-License";
        url = "https://github.com/opendatalab/MinerU/blob/mineru-${pin.version}-released/LICENSE.md";
      };
      description = "Transforms complex documents like PDFs and Office docs into LLM-ready markdown/JSON for your Agentic workflows";
      changelog = "https://github.com/opendatalab/MinerU/releases/tag/mineru-${pin.version}-released";
      platforms =
        if linuxAccelerated then
          lib.filter (system: lib.hasSuffix "-linux" system) packageLib.supportedSystems
        else
          packageLib.supportedSystems;
    };
  }

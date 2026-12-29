# Coolheaded

以智能体为中心的开发工具打包 Flake，通过 CI 自动更新，提供 overlay 与 homeModule。

## 依赖

项目围绕 Bun、Effect 和 Oxlint 生态开发维护，基于 fast-check 框架实现性质基测试。

### Flake

- [flake-parts](https://github.com/hercules-ci/flake-parts)
- [git-hooks.nix](https://github.com/cachix/git-hooks.nix)
- [Home Manager](https://github.com/nix-community/home-manager)
- [nixpkgs](https://github.com/NixOS/nixpkgs/tree/nixos-unstable)
- [treefmt-nix](https://github.com/numtide/treefmt-nix)

### Bun 与 npm

在 `nix develop` 中使用 `bun run check` 检查类型和布局，使用 `bun run lint` 执行 Oxlint，使用 `bun run test:runtime` 运行测试。性质测试由 fast-check 生成输入并缩减失败样例，按失败输出中的命令重放。统一格式化入口为 `nix fmt`。

- [Bun](https://bun.com/docs)
- [semver](https://npmx.dev/package/semver)
- [@total-typescript/ts-reset](https://npmx.dev/package/@total-typescript/ts-reset)
- [effect](https://npmx.dev/package/effect)
- [fast-check](https://npmx.dev/package/fast-check)

## 支持平台

对齐[三元组](https://github.com/nix-systems/triplet)：NixOS 版本 ≥ 26.11。

- aarch64-darwin
- aarch64-linux
- x86_64-linux

## dejaVu Home Manager 模块

导入 `inputs.coolheaded.homeModules.dejaVu`，通过 `programs.dejaVu` 配置。

```nix
programs.dejaVu = {
  enable = true;
  package = inputs.llm-agents.packages.${pkgs.stdenv.hostPlatform.system}.deja-vu;
  settings.embed.batch = 8;
};
```

`settings` 为空时保留现有配置，`package = null` 适用于已通过其他途径安装的程序。请在运行时提供凭据，生成的 TOML 位于 Nix store。

macOS 可分别启用 `mcp.enable`、`embed.enable` 和 `sync.enable`。通过 `deja mcp --connect` 连接 `mcp.socketPath`。如果由定时任务统一更新索引，可以设置 `mcp.disableAutoIndex`。

同步任务通过 SSH 与 dejaVu 已登记的机器双向交换历史。默认每小时第 30 分钟同步，每三小时整点生成嵌入。通过 `sync.schedule` 和 `embed.schedule` 设置 `minute` 和 `hours`，其中 `hours = null` 表示每小时运行。

## 相关项目

- [llm-agents.nix](https://github.com/numtide/llm-agents.nix)：启发

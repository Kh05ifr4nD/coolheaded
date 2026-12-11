# Coolheaded

以智能体为中心的开发工具打包 Flake，通过 CI 自动更新，提供 overlay 与 homeModule。

## 依赖

项目围绕 Bun、Effect 和 Oxlint 生态开发维护，基于 fast-check 框架实现性质基测试。

### Flake

- [flake-parts](https://github.com/hercules-ci/flake-parts)
- [git-hooks.nix](https://github.com/cachix/git-hooks.nix)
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

## 相关项目

- [llm-agents.nix](https://github.com/numtide/llm-agents.nix)：启发

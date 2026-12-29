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

## 软件包与缓存

每个软件包使用同一目录中的 `pin.json`、`package.nix` 和 `update.ts` 管理固定版本、构建与更新。Linux 的 MinerU Torch 和 Full 变体共用主包版本和依赖锁。每个平台在求值时检查包元数据、安装检查和更新入口。

公共缓存免费提供，用于非商业分发。默认仅发布许可元数据允许再分发的包。LazyCodex AI 按 [Sustainable Use License](https://github.com/code-yeongyu/oh-my-openagent/blob/v5.1.201/LICENSE.md) 单独声明非商业分发许可，随包保留许可证和修改说明。HarmonyOS Sans 按字体归档内的许可条款保留本地安装与 CI 构建检查，排除在公共缓存之外。

## 测试依据

维护时使用 `nix develop -c prek run --all-files`。例如，使用 `FAST_CHECK_SEED=17 FAST_CHECK_RUNS=500 coolheaded-test pure` 在开发环境中扩大采样。macOS 的 Nix 构建沙箱无法嵌套，构建内执行功能测试，宿主机的提交前检查额外执行两项权限测试。随机测试按以下约束构造输入，并通过独立模型、故障注入或真实工具检查结果。

- **文件更新**。单写入者先暂存全部内容，替换附属文件，最后替换版本记录。每次改名只涉及一个文件。逐个注入写入与替换故障，恢复成功时整组内容应回到原值，重试后应等于目标值。进程突然终止和恢复本身失败超出此保证。
- **分支发布**。把远端文件树、拉取请求和自动合并开关分别建模。文件树相同就跳过推送，否则仅当远端仍指向准备时的提交才允许替换。因此在没有并发修改时，重复发布相同内容只需补齐未完成的步骤。请求自动合并与完成合并是两个状态。
- **缓存回收**。令 `L₀` 包含固定根和保留期内的元数据，反复计算 `Lᵢ₊₁ = Lᵢ ∪ refs(Lᵢ)`。有限图上的集合只增，至多增加全部节点，所得最小闭包应与独立深度优先遍历一致。缺失任何存活引用就中止回收。共享归档须在全部引用失效且标记满宽限期后才可删除。
- **依赖裁剪**。各平台先独立解析嵌套依赖，再合并可达路径。每条获选路径都保留了使其可达的完整路径，删除未获选项也无法产生更近的候选项，故再次裁剪结果相同。
- **平台与布局**。macOS 依据目标平台的最低部署版本筛选 wheel。对同一组候选项穷举排列，选择结果应保持一致。Git 索引与可见文件分别使用暂存和工作树中的 `layout.cue` 检查，两份规则独立生效。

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

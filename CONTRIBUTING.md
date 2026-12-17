# 贡献指南

感谢你为 Mioku 贡献代码。请在提交前阅读本文。

## 分支模型

| 分支 | 作用 |
| --- | --- |
| `main` | 发布分支，只接受来自 `dev` 的合并 |
| `dev` | 集成分支，所有贡献的目标分支 |
| `feat/*` `fix/*` 等 | 个人工作分支，从 `dev` 拉出 |

## 贡献流程

1. Fork 本仓库（维护者可直接在仓库内建分支）。
2. 从最新的 `dev` 拉出工作分支，例如 `feat/help-search`。
3. 完成开发并在本地验证。
4. 向 `dev` 提交 Pull Request，**不要**直接向 `main` 提交。
5. CI 通过并经维护者审查后合并。

一个 PR 只做一件事，改动尽量小，便于审查与回滚。

## 本地开发

环境要求：Node.js >= 22.18.0，使用 [Bun](https://bun.sh) 管理依赖。

```bash
bun install
bun run start
```

类型检查与构建在 `packages/mioku` 下执行，与 CI 保持一致：

```bash
cd packages/mioku
bun run typecheck
bun run build
```

项目目前没有测试套件，请通过实际运行验证改动。开发插件、服务、适配器之前，请先按 [AGENTS.md](./AGENTS.md) 安装开发技能。

## 提交信息

格式：`<type>(<scope>): <描述>`，scope 可省略。

- type 取值：`feat`、`fix`、`perf`、`refactor`、`docs`、`style`、`test`、`chore`、`build`、`ci`、`revert`
- 描述简短，冒号后加一个空格，末尾不加句号
- 示例：`fix(help): 修复帮助插件的分页错误`

## 代码风格

- 遵循 `mioku-code-style` 技能中的约定
- 注释只在逻辑确实不直观时添加，保持简短
- 提交前在 `packages/mioku` 下运行 `bun run typecheck`，确保无类型错误

## 持续集成

每次推送和每个 Pull Request 都会对 `packages/mioku` 运行 CI：安装依赖、类型检查、构建。CI 未通过的 PR 不会被合并。

## 发布与分支同步

维护者将 `dev` 合并到 `main` 完成发布。两类包走两条链路。

### 合并到 main：其它包

除 `mioku` 之外的包（`mioku-plugin-*`、`mioku-service-*`、`mioku-adapter-*`）在合并到 `main` 后自动发布，不用打 tag。`.github/workflows/publish-packages.yml` 会对比 npm registry：

- 版本不存在：有 `build` 脚本时先构建，然后发布；
- 版本已存在：跳过，所以重复推送不会重发；
- 发布失败：直接重跑工作流即可补发。

需要在 Settings → Secrets and variables → Actions 配置 `NPM_TOKEN`（npm Automation token，或带 publish 权限的 granular token）。本地可以先预览：

```bash
node .github/scripts/release.mjs plan --skip mioku
```

### 打 tag：发布框架并建 Release

推送 `v*` tag 会触发 `.github/workflows/release.yml`：校验 tag、构建并发布 `mioku`、创建 GitHub Release。其它包不在这里发布。同一个 tag 也会触发 Docker 工作流构建镜像。

1. 从 `release-notes/TEMPLATE.md` 复制 `release-notes/vX.Y.Z.md`，写本次发布说明，文件名与 tag 完全一致。
2. 在 `dev` 上把 `packages/mioku/package.json` 的版本改成 `X.Y.Z`。
3. 合并到 `main`，其它包的版本变更会在这一步自动发布。
4. 打 tag 并推送：

```bash
git tag vX.Y.Z
git push origin vX.Y.Z
```

tag 必须等于框架版本（`packages/mioku` 的 `version`），且必须落在 `main` 的历史上，否则工作流拒绝发布。本地预览框架是否待发布：

```bash
node .github/scripts/release.mjs plan --only mioku
```

两个工作流都只统计主仓库跟踪的包（`packages/` 下不带 `.git` 的目录），发布都是幂等的：只发 registry 上不存在的 `name@version`。

各包的 `dependencies` 不能残留 `workspace:` 协议，这种包发出去使用者装不上，脚本会直接拦下。

`mioku-adapter-icqq` 依赖仓库外的 `vendor/icqq`（109 MB，未入库），CI 里构建不了。它的版本有新变动时发布流程会失败，这个包需要在本地构建发布，或者等 vendor 能进 CI 时再交给工作流。

### Release 文案

Release 正文取自 `release-notes/vX.Y.Z.md`，文件名必须和 tag 一致（含 `v`）。没有对应文件时正文为空，不会回退到 GitHub 自动生成的提交列表；预发布 tag（带 `-`，例如 `v1.4.0-beta.1`）会自动标记为 prerelease。

写用户能看懂的变化，一条一句，3–8 条即可；内部重构、依赖升级不用写。需要用户重装、重新登录或改配置时，放到 `## 注意`。已经发布的 tag 不要再改文案，直接编辑 GitHub Release，或把变更写进下一个 patch。

### 分支同步

每次合并后，`main` 会由工作流自动合并回 `dev`，保持两个分支历史一致。若自动合并出现冲突，工作流会失败，维护者需手动解决：

```bash
git checkout dev
git merge origin/main
git push origin dev
```

## 独立仓库

适配器等生态包可以放在独立仓库中（如 `mioku-adapter-*`），也可以收录到 `official-registry.json`。独立仓库请自行维护发布流程，并在 `peerDependencies` 中声明兼容的 Mioku 版本。

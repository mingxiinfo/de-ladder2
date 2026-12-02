# console：L2 控制台

日期：2026-12-02。状态：本目录保留 Neon Void 界面库；`packages/launcher-bootstrap/ui/` 已采用其样式、变量和下拉框，参考 v1 Neon Void demo 完成五步安装控制台。已接通配置、预检、本机运行准备与启停、站点部署和 H2I 配置导出。当前验收边界见 [docs/35](../docs/35.native-runtime-and-site-installation.md)，`docs/26` 保留历史控制台设计。

## 现在有什么

| 目录 | 内容 |
|---|---|
| `ui-design/` | Neon Void 界面库（`@qpjoy/ui-design-neon-void` 2.3.19） |
| `../packages/launcher-bootstrap/ui/` | 本机安装页面：配置、Domestic、网络、检查、服务部署及持久任务 |

从仓库根目录运行 `node packages/launcher-bootstrap/src/cli.mjs serve --open`（Node.js 22+），或使用 Windows 便携预览包的 `Start.cmd`。无需先登记 inventory。具体命令和范围见 [工具说明](../packages/launcher-bootstrap/README.md)。当前页面独立于 `ui-design` 的构建，不能把已有界面库当作完整平台控制台。

## ui-design 的来源

2026-11-17 从 L1 的 `de-llaaddddeerr/electron-dock/mx-launcher/ui-design/` 拷贝，没有拷 `node_modules`，内容没有改动。用户要求拷过来随本工程演变，所以以后在这里直接改，不回头和 L1 同步。要对照 L1 的后续改动时，以这个日期和版本号为起点比较。

构建（需要 pnpm 和 TypeScript，本工程里没有跑过）：

```bash
cd console/ui-design && pnpm install && pnpm build
```

`dist/` 是拷贝时 L1 已经构建好的产物，可以直接引用：

```html
<link rel="stylesheet" href="ui-design/dist/styles.css">
<main class="qp-app qp-theme-neon-void qp-density--medium">…</main>
```

## 当前控制台边界

- 浏览器向本机受限 API 提交配置和检查请求；展示的计划不是可直接执行的 Shell 字符串。
- 配置和检查记录保存在本机引导状态目录。关闭浏览器后 Node 引导进程仍运行；当前没有系统服务或开机自启。
- 公网 Linux 信息由用户启动后填写，不要求预登记 `inventory/hosts.yaml`。配置通过不等于已经部署；安装按钮保持禁用。
- 当前临时令牌只保护本机引导 API，不是 Launcher 用户登录。正式身份/权限和网络能力仍需按 33 复用和接入。

## 历史约定（2026-11-17）

以下记录原 L2 控制台分工；新 Launcher 主线的本机状态与执行接口以 33/34 为准：

- 界面只是 `./scripts/manage.sh` 的外壳。每个按钮对应一条命令，并把命令显示出来。
- 不存自己的状态。机器和项目的事实只在 `inventory/`。
- 用户、身份、产品网络、Oversea 节点属于 Launcher Admin，这里只放链接。

# Canonical Launcher Core 来源

本目录是 QP Tunnel 统一的 Server/Core 源码维护位置。上游 L1 继续只读；后续变更在本仓审查、测试并随 main 发布，不从开发者任意外部工作区自动同步。

初次导入来自 de-ladder2 prod `80c3a6b65e48c10eb29d284d477c2f5d32c77dd9`。其 L1 基础为 `1d9555e8fba2b41ca6e5208b25ec3e691ca04d63`；与原生路线引用的 L1 `300dc06` 在 Server、migrations 和 launcher-core 上同树。导入的精确 Git blob SHA256 保存在 `source-origin.json`，它记录来源，不冒充当前工作区摘要或安装包清单。

导入范围：

- `server/src/`：生产 TypeScript、五个数据库 migrations、源码测试；以及 package/锁文件和 TypeScript 配置。
- `packages/launcher-core/`：公共 SDK 的 TypeScript、package、TypeScript 配置与 README。客户端执行器在 QP Tunnel Connect 中维护。
- `desktop/` 中 11 个明确列出的浏览器文件、`ui-design/src/` 中四个样式/选择器文件：仅用于 Core 制品现有管理页面的兼容资源。没有导入旧 Electron main/preload、MinCave 主进程或原生联网 helper，也不另建产品入口。

没有导入 `.env`、现场 inventory、部署/运维脚本、镜像、客户端引擎、二进制、node_modules 或 dist。`admin-dependencies/` 是新建的最小浏览器依赖包，仅固定 Three.js 0.179.1；完整性值来自 prod desktop 锁文件，构建时获取，并随制品包含许可证。

保留 prod 的可选补丁：可信代理 CIDR、host-runner node selector、密码 MinCave 员工路径、site-slot SSH 目标白名单、Domestic 默认值。原生运行仍通过 `packages/launcher-runtime` 的策略层：Core 只监听 loopback，关闭旧网络定时器和部署执行，保留本地管理员初始化、显式 H2I 授权、`native-<deploymentId>` 成员语义、Gateway 和 Identity 边界。容器/K8s 补丁存在不代表已接入或开启该运行后端。

导入后的最小元数据改动：删除 server package 中指向未迁入运维脚本的命令；保留源码测试并增加 `test:integration-patches`；TypeScript 配置只引用本目录源码和本地依赖，不再引用外部 electron-server。业务 TypeScript 初次导入保持 prod 原文。

## 构建与验证

在仓库根目录执行：

```sh
node packages/launcher-bootstrap/scripts/build-core.mjs
node --test packages/launcher-bootstrap/test/build-core.test.mjs packages/launcher-runtime/test/core-entry.test.mjs
```

构建默认读取本仓 `architecture/mx-launcher`，可用 `--pnpm <绝对路径>` 指定 pnpm JavaScript 入口。输出为新建 `.state/`/`dist/` 目录；锁定依赖、禁止安装脚本、不修改源码目录。公共 SDK 使用 Connect 的独立构建入口。

新 Core manifest 的 `source.layout` 为 `architecture/mx-launcher`，`source.auditAlgorithm` 为 `sha256-utf8-lf-v1`。仅源码审计将 CRLF 换成 LF，使 Windows/Linux checkout 可复现；不得把这个规则用于可执行文件、依赖、包或已安装目录。`manifest.files` 及所有安装/发布摘要始终校验原始字节。Native policy 继续精确核对已审查 hook 源文件；更换其内容必须审查并更新契约测试。

旧原生 Core manifest 保留原 revision 与原始源码摘要的兼容分支，以便已交付包验证及显式回退；它不再是新构建默认来源。本次源码统一不触碰现役系统服务、受保护目录、数据库或远端网络。

# Launcher 原生 Internal Runtime

从 v1 构建的独立 Core/Identity 制品运行真实用户、令牌、租约和 PostgreSQL 模型，v2 负责原生进程、初始化、CA、站点网络、DNS 与系统服务。完整架构和验收边界见 [docs/35](../../docs/35.native-runtime-and-site-installation.md)。

主要入口：`config.mjs` 准备受保护运行配置，`supervisor.mjs` 管理 PG/Core/Identity/DNS 生命周期，`domestic-install.mjs` 推送 Linux Domestic，`site-network.mjs` 安装 Windows 站点网络，`windows-service-install.mjs` 安装固定 WinSW LocalService 服务。用户操作由 `launcher-bootstrap` 的持久任务控制器调用，不通过 HTTP 传入任意命令或程序路径。

```powershell
npm --prefix packages/launcher-runtime ci
node --test packages/launcher-runtime/test/*.test.mjs
node packages/launcher-runtime/scripts/smoke-native.mjs --core-dir <独立Core目录> --postgres-dir <PostgreSQL目录>
```

smoke 使用新的本机数据目录及随机密码，运行真实 PG/HTTPS 登录、H2I 注册、快照和撤权；可加 `--client-core <客户端Core的dist/index.js>` 验证真实客户端适配器。不会安装系统服务或修改系统网络。系统服务、实际远端部署与 H2I 握手仍须在目标环境单独验收。

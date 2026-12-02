# 统一产品源码

日期：2026-12-03。状态：已从 prod 分批纳入 main。

`mx-launcher` 是保留兼容路径的共享 Core、公共 SDK 和 WireGuard 包装代码。来源及裁剪范围见 [Core 来源](mx-launcher/SOURCE.md) 和 [统一说明](../docs/47.main-prod-integration.md)。产品入口仍为 `packages/launcher-desktop`、`launcher-bootstrap` 和 `h2i-client-adapter`；这里不再启动第二套 Electron 产品。

运行配置由原生安装器的 profile 和 Internal 服务管理 API 管理。目录名、SDK 包名与协议标识保留兼容，不因界面名称改成 QP Tunnel 而改变。旧版现场 inventory、部署脚本、二进制、node_modules 和 dist 均不作为共享源码导入。

```mermaid
flowchart LR
  source[统一 Core / SDK 源码] --> build[隔离构建]
  build --> internal[QP Tunnel Internal]
  build --> client[QP Tunnel Connect]
  engines[固定版本平台引擎] --> packaging[按目标平台打包]
  packaging --> internal
  packaging --> client
```

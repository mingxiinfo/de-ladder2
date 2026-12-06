# de-ladder2

de-llaaddddeerr 的第二层：**Launcher v2、可选部署形态与多机运行平台，以及整套架构的知识库**。

当前第一优先级是 Launcher 和 MX-H2I / MinCave：先完善 1 Linux Domestic + 1 Internal 的安装、H2I 内网与应用访问，Internal 覆盖 Linux 原生/Docker、Windows/macOS 原生；由无公网的 Internal 经 SSH 推送 Domestic，再主动建立隧道。顺序为 P0 契约与复用准备 → P1 完整跳板 → P2 堡垒机 → P3 多机负载与容灾 → P4 可选 Kubernetes。单节点断线恢复、备份与升级属于 P1。mx-rig、DataPort、Hub、mx-pay 等业务迁移暂缓。

**当前工作（2026-12-05）：QP Tunnel v1.0 定义为内网穿透工具，连接设备作为默认首项；二级导航整理部署公网入口、本机设备、发布服务与真实拓扑，主表单显式规划公网端口，见 [docs/64](docs/64.qp-tunnel-port-topology.md)。发布者继续从 Internal 推送部署 Domestic。多 Internal 共用 Domestic 所需的统一注册、端口预留、服务目录和路由/ACL 为下一步设计，尚未实现；本轮全仓离线检查及隔离 Electron 验证通过，未打包部署。**

上一轮统一窗口与设备访问（2026-12-04）：新增 9 位设备码 + 12 位设备密码的非管理员受限会话，以及 Domestic renderer 3 的已发布端口隔离，见 [docs/62](docs/62.qp-tunnel-unified-device-access.md)。该轮源码实现与隔离验证完成，尚未部署；现役 renderer 2 的现场结果见 [docs/60](docs/60.macos-sonoma-lock-and-windows-authorization.md)，Mac 手动联网仍待验收。当前实现为一台 Domestic、一台 Internal 和多个访问者。

上一轮集成基线（2026-12-03）：按 main 主线选取 prod `80c3a6b` 的 Core、客户端地址回退、平台引擎与验收素材；Core 默认从本仓构建，不依赖外部 v1 工作区，见 [docs/47](docs/47.main-prod-integration.md)。该轮 501 项自动化、隔离 Core/Identity 和 Windows 制品检查属于历史结果，不替代本轮验证。没有整体合并 prod，也不自动更新已安装服务；P0/P1 门槛见 [docs/33](docs/33.p0-p1-jump-access-task-breakdown.md)。

## 从哪看起

- [内网穿透、拓扑与端口规划](docs/64.qp-tunnel-port-topology.md)：连接设备优先的二级导航、Internal 推送部署、真实端口路径，以及多设备共用入口的最小设计与验收标准。
- [统一窗口与受限设备访问](docs/62.qp-tunnel-unified-device-access.md)：手动换密/关闭、8 小时会话、限速与撤权、已发布端口 + DNS 边界，以及本轮尚未部署的状态。设备码不是全球发现地址，IP/私有 CA 首次仍需导入可信资料。
- [QP Tunnel v1.0 Release Notes](docs/57.qp-tunnel-v1.0-release-notes.md)：主要功能与开始使用的方法，当前仍为候选验收阶段。[统一设备与插件路线](docs/58.device-directory-and-plugin-roadmap.md) 说明数字码目录、订阅、未来集群/SaaS 和远程桌面的设计边界。
- Connect 连接恢复与分层诊断：[docs/56](docs/56.connect-history-and-diagnostics.md)。重启记住公开连接资料和最近设备，密码与登录状态不保存；故障按入口、授权、组件、租约、隧道、路由、DNS 和应用逐层说明，过期证据不冒充在线。
- QP Tunnel 1.0 目标用户与发布质量：[docs/55](docs/55.qp-tunnel-1.0-users-and-release-quality.md)。主力用户、发布与访问流程、P0–P2 优先级及本轮缺陷修复；自建技术用户先行，托管普及版与企业能力另行规划。
- QP Tunnel 1.0 候选范围：[docs/54](docs/54.qp-tunnel-1.0.md)。同包发布/连接入口、业务 HTTP/HTTPS、首次域名 Certbot、数字设备配对、内置连通性 Demo 与可选 npm 扩展契约。仍为开发版，新增能力没有自动部署到现役服务；已安装部署的域名/issuer 迁移、全球设备码发现和插件执行器尚未实现。
- 克隆与归档：[docs/48](docs/48.prod-archive-and-clone-size.md)。远端已统一为 main，prod 完整历史离线归档；普通 clone 的 Git 包实测约 2.35 MiB。直接 `git clone https://github.com/mingxiinfo/de-ladder2.git`；已有仓库可 `git fetch --prune origin` 清除旧跟踪引用。
- 本轮集成：[docs/47](docs/47.main-prod-integration.md)。唯一 Core 来源、统一构建命令、平台引擎摘要与许可证；[docs/46](docs/46.main-prod-unification-review.md) 保留分支审计历史。
- 向导恢复与配置：[docs/39](docs/39.setup-resume-and-installation-idempotency.md)。同一状态目录恢复非密码草稿与安装进度，重新设置保留高级参数；配置、任务和向导分别保存。
- 日志与诊断：[docs/41](docs/41.installation-logs-and-diagnostics.md)。安装页和高级设置可查看安装/运行日志并导出脱敏 JSON，安装中仍可使用；记录本次公网 AppArmor 失败原因及安装器修复。
- 当前执行计划：[docs/33](docs/33.p0-p1-jump-access-task-breakdown.md)：6 项 P0、18 项 P1，逐项列出依赖、复用来源与验收；先跳板，再堡垒机，后多机。
- QP Tunnel 桌面入口：[packages/launcher-desktop](packages/launcher-desktop/README.md)。首次运行 `npm run setup`、`npm run setup:desktop`；用 `npm run desktop:dev` 调试 UI/API，或 `npm run desktop:bundle` 验证完整安装快照。可以从普通终端启动，点击安装后申请管理员授权。窗口关闭隐藏到托盘，菜单可打开同一网页控制台。Windows 新分发运行 `QPTunnel.exe`，无需 npm；已有状态目录保持兼容。
- 当前可运行入口：[packages/launcher-bootstrap](packages/launcher-bootstrap/README.md)；Windows 包解压后运行 `Start.cmd`。Windows/Linux/macOS 开发统一使用 `npm run setup`、`npm run dev`（Node.js 22.12+，本机端口 18099，独立开发配置）。需要最新后台代码的完整安装快照时运行 `npm run dev:bundle`；运行组件与各平台实机安装边界见该入口说明。
- 架构参考：[docs/30](docs/30.launcher-v2-priority-and-roadmap.md)，其中旧阶段顺序由 33 取代。文档索引：[docs/README.md](docs/README.md)；01–29 用于追溯此前集群与业务迁移方案。
- 安装方案：[docs/31](docs/31.installation-console-bootstrap-and-tunnel-reuse.md)：Windows/macOS Internal 图形向导、Linux 问答 CLI、Internal → Domestic SSH 推送与 tunnel-cli 复用。
- 成品交付：[docs/32](docs/32.native-internal-package-address-and-dns.md)：公网 IP 首次部署、后续改域名/配置、原生后台服务与 H2I DNS 迁移。
- 图册：[docs/atlas/index.html](docs/atlas/index.html)，用浏览器打开。
- 仓库管理入口：`./scripts/manage.sh help`；本机引导也可直接用 Node CLI，Windows 不要求 Bash。

Node.js `22.12+`。Internal 与 Connect 使用同一份本仓 Core 公共模块；首次安装依赖和准备平台引擎可能联网，成品运行不从 npm 临时下载引擎。

**Windows 提交、Mac 拉取源码运行 Connect：** 在 Mac 的仓库根目录首次执行 `npm run connect:prepare`，再执行 `npm run connect:dev`。日常退出 Connect 后 `git pull --ff-only`，再运行 `connect:dev`；依赖清单或锁文件变化时重跑 `connect:prepare`。启动自动构建公共模块，并按本机架构下载、校验网络组件；单独连接入口不自动安装或启动 PostgreSQL/Core/Identity。无需同步 Windows 的 `dist/`、`.state/` 或 `node_modules/`。`verify-kit.mjs` 仅属于另行生成的 ZIP 验收材料，Git 源码流程不使用它。完整步骤和版本核对见 [docs/61](docs/61.git-sync-and-connect-development.md)，本轮统一入口见 [docs/62](docs/62.qp-tunnel-unified-device-access.md)。

```sh
npm run setup                 # Internal 运行依赖
npm run core:build            # 本仓 Core/Identity 独立制品；需 pnpm
npm run setup:desktop         # 当前系统 Electron
npm run desktop:dev           # QP Tunnel Internal 源码开发
npm run connect:setup         # Connect 固定构建依赖
npm run connect:prepare       # Connect 首次准备：当前系统 Electron + 固定构建依赖
npm run connect:build         # 本仓客户端公共模块
npm run engines:prepare       # 当前平台 WireGuard 资源，固定摘要
npm run connect:dev           # QP Tunnel Connect 源码开发
npm run connect:pack          # 当前平台可运行应用：Mac .app / Windows 解包目录
npm run connect:dist          # 当前平台分发包：Mac DMG/ZIP / Windows ZIP
npm run check:source          # 禁止生成物/引擎二进制混入源码树
npm test
```

`engines:prepare` 支持显式平台、架构、`--engines wireguard,mihomo` 和 `--offline`；默认只准备 WireGuard。Internal Windows 打包已接统一准备器；Windows Connect 仍要求官方系统 WireGuard。Mac Connect 开发与打包自动准备当前架构的固定网络组件，默认不需要 Homebrew；当前要求 macOS 14+ 和系统授权，Sonoma 锁工具兼容性修正见 [docs/60](docs/60.macos-sonoma-lock-and-windows-authorization.md)，真实跨机验收见 [docs/59](docs/59.real-network-acceptance-and-mac-tools.md)。Mihomo 仅为可选资源，不启用新代理功能。API 地址回退不等于 VPN 容灾。完整快照沿用 `desktop:bundle` / `dev:bundle`，新构建不会替换现场受保护 runtime。

Mac 开发不需要 v1 目录。旧截图的 `--source-root` 只作显式兼容入口；默认 `connect:dev` 会自动编译本仓公共模块，成品只加载包内依赖。开发、可运行应用与分发包的切换见 [docs/49](docs/49.connect-development-and-packaging.md)。打包应在目标系统、对应 Node/Electron 架构上执行；默认 Mac 产物是本机 ad-hoc 签名测试包，尚非 Developer ID 签名、公证的正式发布。

```bash
./scripts/manage.sh list     # 登记了哪些项目，各自迁到哪一步
./scripts/manage.sh hosts    # 登记了哪些机器
./scripts/manage.sh check    # 离线检查脚本、清单、文档
./scripts/manage.sh node plan s2   # 一台机器按角色要做哪些步骤
./scripts/manage.sh backup plan    # 备份什么、放哪
./scripts/manage.sh probe url <地址>   # 一个请求各阶段花了多久
```

## 目录

| 目录 | 内容 |
|---|---|
| `docs/` | 编号文档 `NN.xxx.md`，新决策新增一篇 |
| `docs/atlas/` | 图册：Archify 的源文件和生成的 HTML |
| `inventory/` | 历史主机/项目登记与 Launcher 复用来源清单；新部署信息在本机控制台填写，不要求预登记 |
| `architecture/mx-launcher/` | 用户批准维护的唯一 Launcher Core、Identity、migrations 与选定客户端公共源码；来源登记在 `source-origin.json` |
| `infra/k8s/` | 新集群的清单：kubeadm 配置、两个网关、数据库 |
| `infra/nginx/` | 边缘和宿主机 Nginx 的样板 |
| `templates/project/` | 一个项目接入集群的完整样板 |
| `services/` | 可选集群验收素材；当前有仅挂 internal Gateway 的 sample，不参与原生安装 |
| `projects/` | 别人的业务项目的部署清单（现在是空的） |
| `console/` | Neon Void 界面库与控制台说明；当前本机引导页面位于 `packages/launcher-bootstrap/ui/` |
| `packages/launcher-bootstrap/` | 配置、计划、只读预检、本机 Web 控制台、持久检查记录与 Windows 便携预览 |
| `packages/launcher-desktop/` | QP Tunnel Internal Electron 窗口、托盘及独立 Node 安装后台 |
| `packages/launcher-runtime/` | 原生 Core/Identity/PG、服务网关与站点执行适配；保留现有配置和授权边界 |
| `packages/h2i-client-adapter/` | QP Tunnel Connect、本地账号、固定 CA、API 地址回退与平台网络适配 |
| `scripts/prepare-client-engines.mjs` | 按版本和摘要准备目标平台 npm 引擎资源，缓存不进 Git |
| `scripts/roles/` | 各角色的机器准备脚本（只有约定） |
| `scripts/manage.sh` | 统一入口 |

## 三条不能破的规矩

1. 任何改动不得影响 MX-H2I 现有用户登录和现有联网。
2. 不删旧数据。迁移只复制，清理由人在业务验收后显式执行。
3. 没实测的东西写"没测"，不写成已完成。

## 相关工程

| 工程 | 位置 | 关系 |
|---|---|---|
| L1 | `/Users/qpjoy/workspace/qpjoy/de/de-llaaddddeerr/` | 现役。MX 各项目的源码在它的 `electron-dock/` |
| 部署仓 | `/Users/qpjoy/workspace/mingxi/de-mingxi/` | 上一版的部署仓。边缘和内网 Nginx 的配置在这里，只引用 |
| cc-studio | `/Users/qpjoy/workspace/qpjoy/cc-studio/` | 网关选型和 k8s 清单的前身 |
| 外部项目 | `/Users/qpjoy/workspace/mingxi/{Night-All,po-backend-java,po-infra}` | 登记在 `inventory/projects.yaml` |

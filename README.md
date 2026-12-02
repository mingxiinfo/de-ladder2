# de-ladder2

de-llaaddddeerr 的第二层：**Launcher v2、可选部署形态与多机运行平台，以及整套架构的知识库**。

当前第一优先级是 Launcher 和 MX-H2I / MinCave：先完善 1 Linux Domestic + 1 Internal 的安装、H2I 内网与应用访问，Internal 覆盖 Linux 原生/Docker、Windows/macOS 原生；由无公网的 Internal 经 SSH 推送 Domestic，再主动建立隧道。顺序为 P0 契约与复用准备 → P1 完整跳板 → P2 堡垒机 → P3 多机负载与容灾 → P4 可选 Kubernetes。单节点断线恢复、备份与升级属于 P1。mx-rig、DataPort、Hub、mx-pay 等业务迁移暂缓。

**现在的状态（2026-12-02）：产品展示名称为 QP Tunnel Internal / QP Tunnel Connect，Electron 与网页共用三步安装、概览和高级设置。Windows 支持安装时申请 UAC、系统加密保存 SSH 密码，首次登录密码为 8–128 位，详见 [docs/40](docs/40.qp-tunnel-elevation-and-credentials.md)。已接通本机 Core/Identity/PostgreSQL 准备与启停、站点部署任务和 H2I 连接资料导出；Windows 本机数据库、HTTPS、H2I 注册/快照及撤权已有实测。真实公网 Linux、完整隧道和三系统安装仍待验收，服务器信息由用户在本机控制台填写。开发与 DNS 共存见 [docs/37](docs/37.source-development-and-runtime-snapshots.md)，P0/P1 门槛见 [docs/33](docs/33.p0-p1-jump-access-task-breakdown.md)。**

## 从哪看起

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
| `infra/k8s/` | 新集群的清单：kubeadm 配置、两个网关、数据库 |
| `infra/nginx/` | 边缘和宿主机 Nginx 的样板 |
| `templates/project/` | 一个项目接入集群的完整样板 |
| `services/` | L2 自己负责的服务的部署清单：迁过来的 MX 项目和平台服务（现在是空的）。结构借鉴 mx-base |
| `projects/` | 别人的业务项目的部署清单（现在是空的） |
| `console/` | Neon Void 界面库与控制台说明；当前本机引导页面位于 `packages/launcher-bootstrap/ui/` |
| `packages/launcher-bootstrap/` | 配置、计划、只读预检、本机 Web 控制台、持久检查记录与 Windows 便携预览 |
| `packages/launcher-desktop/` | QP Tunnel Internal Electron 窗口、托盘及独立 Node 安装后台 |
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

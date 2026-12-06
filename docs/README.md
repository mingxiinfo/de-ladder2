# 文档索引

编号递增。新决策新增一篇，不改写旧的；旧文档过时了，在它的状态行里写"已被 NN 取代"。

每篇第一段是日期和状态。状态要说清楚这是设计、计划，还是在哪台机器上实测过。

| 编号 | 文档 | 回答什么 |
|---|---|---|
| 01 | [背景、现状与目标](01.background-and-goals.md) | 现在有什么、哪些不能碰、要达到什么 |
| 02 | [仓库策略](02.repo-strategy.md) | 原地升级还是拷贝；别人的项目放哪 |
| 03 | [目标架构总览](03.target-architecture.md) | 分几层、每层谁管、用什么组件 |
| 04 | [集群拓扑与扩展](04.cluster-and-scaling.md) | 两台、三台、更多；高可用还是扩容；单机到上限怎么办 |
| 05 | [入口与网关](05.gateway-and-ingress.md) | Nginx、Caddy、Gateway API 各在哪一层 |
| 06 | [数据库](06.database-ha-dr.md) | 高可用、灾备、读写分离 |
| 07 | [存储、NAS 与静态文件](07.storage-nas-static.md) | 数据放哪块盘；mx-static 怎么上线；缓存 |
| 08 | [网络与云服务器](08.network-and-cloud.md) | 隧道、地址规划、云服务器怎么接 |
| 09 | [容量：1000 QPS](09.capacity-1000qps.md) | 每个环节的预算和瓶颈 |
| 10 | [项目接入](10.project-onboarding.md) | 别人的项目怎么进集群或直接部署 |
| 11 | [迁移路线与验收](11.migration-roadmap.md) | 先迁什么后迁什么；怎么保护 MX-H2I |
| 12 | [运维入口](12.ops-and-manage.md) | manage.sh 的命令和规矩 |
| 13 | [架构图](13.diagrams.md) | 图怎么画、图册怎么生成 |
| 14 | [从 0 到 1](14.bootstrap-from-zero.md) | 一台新服务器怎么变成集群节点 |
| 15 | [待确认事项](15.open-questions.md) | 还不知道的、还没决定的、还没验证的 |
| 16 | [第二轮决策](16.decisions-round2-kubeadm-no-witness.md) | 为什么用 kubeadm、不设见证机、s1 暂不调整 |
| 17 | [节点、站点与多入口](17.nodes-sites-and-entry-scaling.md) | 新机器怎么接入；云和海外站点；入口带宽；面向公众的站点 |
| 18 | [内网专属入口](18.internal-only-entry.md) | Caddy、分流 DNS / NRPT；两个 Gateway |
| 19 | [备份与一键还原](19.backup-and-restore.md) | 备份什么、放哪、怎么用 manage.sh 全部还原 |
| 20 | [磁盘增长与数据放置](20.disk-growth-and-data-placement.md) | s1 磁盘现状；宿主机 PG 搬哪；业务怎么读 NAS；GPU；平台与业务的边界 |
| 21 | [第三轮决策](21.decisions-round3-naming-and-scope.md) | s1 最后怎么并入；命名；Launcher 和 L2 各管什么；GPU；项目目录；etcd 和 flannel 会不会是瓶颈 |
| 22 | [数据库容灾分级与备份占用](22.database-dr-tiers-and-backup-sizing.md) | 另一台会不会一样大；副本、备份、归档的区别；备份放哪 |
| 23 | [两层 Nginx](23.entry-layers-host-nginx-and-gateway.md) | host-nginx 和集群里的 Gateway 各管什么；集群重启时会怎样 |
| 24 | [隧道与 Oversea 访问](24.tunnels-wireguard-hysteria2-and-oversea-access.md) | WireGuard 会不会断；Hysteria2 快不快；Oversea 怎么用 NAS 和内网服务 |
| 25 | [NAS 文件访问与云 NAS](25.nas-file-access-and-cloud-nas.md) | 静态文件走哪条路；mx-static 的位置；云上的 NAS 是什么 |
| 26 | [管理面与探测](26.management-plane-and-probes.md) | 引进哪些现成工具；主控坏了会怎样；一键测各段耗时；控制台怎么组织 |
| 27 | [第四轮决策](27.decisions-round4-egress-dirs-db-instances.md) | 经 Domestic 出网；大文件走不走代理；`services/` 和 `projects/`；数据库实例怎么分 |
| 28 | [监控、Launcher 的角色与自动化](28.monitoring-launcher-role-and-automation.md) | Prometheus 这一套重不重；Launcher 该不该当控制面；自动化和测试放哪 |
| 29 | [交接](29.handoff-and-next-steps.md) | 现在到哪了；下次从哪继续 |
| 30 | [Launcher v2 优先级与规划](30.launcher-v2-priority-and-roadmap.md) | Launcher/MinCave 优先；Linux/Windows/macOS Internal、Linux Domestic、多机容灾、堡垒机与可选 Docker/K8s |
| 31 | [安装控制台与 tunnel-cli 复用](31.installation-console-bootstrap-and-tunnel-reuse.md) | 无公网 Internal 主动 SSH 推送到 Linux Domestic；三系统本机安装、图形/CLI/控制台共用执行器 |
| 32 | [原生安装包与 IP/DNS 迁移](32.native-internal-package-address-and-dns.md) | 无域名首次部署、后续配置生效、Electron 与系统服务、K8s 运行单元原生化、split DNS/NRPT |
| 33 | [P0 P1 跳板任务拆解](33.p0-p1-jump-access-task-breakdown.md) | 当前执行计划；6 项 P0、18 项 P1、v1 复用/改造、依赖与三系统验收；跳板→堡垒机→多机 |
| 34 | [本机引导实现与 Windows 预览](34.launcher-bootstrap-implementation.md) | 已实现的配置/计划/预检/控制台/持久记录，Windows 便携预览、启动命令和未完成边界 |
| 35 | [原生 Internal 与站点安装](35.native-runtime-and-site-installation.md) | Neon Void、独立 Core/PG/Identity、原生 H2I 与 MinCave、DNS/peer 执行、当前测试证据和平台边界 |
| 36 | [三步安装与站点协议](36.simple-installation-and-site-protocols.md) | 最少填写、后台安装编排、SSH 密码与主机指纹确认、WireGuard/OpenVPN 回传范围 |
| 37 | [源码开发、运行快照与本机 DNS](37.source-development-and-runtime-snapshots.md) | npm 同一开发入口、独立配置、完整性、当前后台快照、保护副本边界与 DNS 15353 |
| 38 | [QPJoy 桌面与产品界面](38.qpjoy-desktop-and-product-interface.md) | Electron 与网页共用控制台、概览/安装/高级、马形品牌、客户端改名及兼容边界 |
| 39 | [向导恢复与安装幂等性](39.setup-resume-and-installation-idempotency.md) | 跨窗口草稿与进度、重新设置、独立配置文件、同配置复用与中断恢复 |
| 40 | [QP Tunnel、提权与密码保存](40.qp-tunnel-elevation-and-credentials.md) | 产品改名、8 位起登录密码、Windows UAC 安装会话、DPAPI 密码保存与 ACL 检查修复 |
| 41 | [安装日志与诊断导出](41.installation-logs-and-diagnostics.md) | 安装事件、运行日志、脱敏诊断下载、受保护记录读取与公网 AppArmor 故障修复 |
| 42 | [管理员本机预检与重试](42.elevated-local-preflight-and-retry.md) | ProgramData 权限错误、固定只读预检 RPC、已有授权复用与重试边界 |
| 43 | [Windows 服务探针与 QP Tunnel 授权程序](43.windows-service-probe-and-branded-elevation.md) | 服务目录安全检查优化、阶段进度、开发 helper 品牌；性能、真实 UAC 与完整检查已验证 |
| 44 | [公网入口与本机服务发布](44.public-entry-and-service-publishing.md) | 安装完成后 HTTPS/WireGuard 排障、管理地址、真实回源健康检查、只读端口对照与待实现应用网关 |
| 45 | [内置网关与服务映射](45.gateway-service-management-and-client-dev.md) | 共享管理页、账号恢复、H2I/公网映射、显式网关升级及 Mac 客户端开发验证 |
| 46 | [main/prod 合并审计与统一建议](46.main-prod-unification-review.md) | 历史审计：分支差异、Core 来源、可移植能力、产品和配置冲突、大文件；选定建议已由 47 采纳 |
| 47 | [main/prod 分批集成与统一构建](47.main-prod-integration.md) | 本仓统一 Core 来源、Connect API 地址回退、五平台引擎准备、样板与 k6；已集成范围、入口和未验收边界 |
| 48 | [prod 归档与克隆体积](48.prod-archive-and-clone-size.md) | prod 完整离线归档、远端分支删除；普通 clone 约 2.35 MiB、恢复方法与后续主线约定 |
| 49 | [Connect 开发与打包](49.connect-development-and-packaging.md) | clone 无需 v1；dev/pack/dist 三入口、包内依赖、共享网络归属、Mac 依赖与签名/实机边界 |
| 50 | [Internal 状态授权与草稿恢复](50.runtime-authorization-and-draft-reconciliation.md) | 重启后缺 UAC 会话不等于服务故障；只授权核对、保存队列超时及 checkpoint/revision 恢复 |
| 51 | [Connect 连接资料与本机运维 Token](51.connect-profile-and-local-ops-token.md) | Mac 导入 .h2i.json 与初始账号登录；WG/OVPN 边界；Internal 显式授权查看 Token，非 Domestic 或客户端登录凭据 |
| 52 | [Windows 业务端口与网关监听](52.windows-service-port-binding.md) | 业务 loopback 可用但同端口网关绑定失败；目标/Internal/Domestic 三端口、错误分类和失败任务显示 |
| 53 | [自动 Internal 端口与简化服务表单](53.automatic-service-ports-and-simple-ui.md) | 自动分配并持久化中转端口、简化表单；Windows 防火墙掩码修复，公网 3001 已验证，Mac H2I 待反馈 |
| 54 | [QP Tunnel 1.0：公网发布、连接码与统一桌面](54.qp-tunnel-1.0.md) | 业务 HTTP/HTTPS、首次域名自动证书、数字配对、同包双入口、设备状态、内置 Demo 与轻量扩展契约；新增能力未升级现役 |
| 55 | [QP Tunnel 1.0：目标用户、体验与发布质量](55.qp-tunnel-1.0-users-and-release-quality.md) | 主力与访问用户、发布/访问路径、P0–P2 优先级、本轮缺陷修复与正式发布验收 |
| 56 | [Connect 连接恢复与分层诊断](56.connect-history-and-diagnostics.md) | 重启恢复公开资料、最近设备、旧应用会话清理、30 秒状态有效期与逐层故障处理 |
| 57 | [QP Tunnel v1.0 Release Notes](57.qp-tunnel-v1.0-release-notes.md) | 主要功能、使用路径、入口简化、升级说明及候选版验收边界 |
| 58 | [统一设备入口、中心目录与插件路线](58.device-directory-and-plugin-roadmap.md) | v1 市场只读审计、设备订阅、集群/SaaS、SSH 必装组件、轻量包与远控选型建议 |
| 59 | [真实联网验收与 Mac 内置工具](59.real-network-acceptance-and-mac-tools.md) | 真实现场预检、revision 17 升级计划、保留 IP 的验收范围、免 Homebrew 组件与 Mac 配合步骤 |
| 60 | [Sonoma 内核锁兼容与 Windows 授权超时](60.macos-sonoma-lock-and-windows-authorization.md) | macOS 14.4.1 无 lockf 的兼容修正、实际内核锁检查、Windows 授权预算与晚到响应、现场错误来源核对 |
| 61 | [Git 同步与 Connect 本机开发](61.git-sync-and-connect-development.md) | Windows 提交/Mac 拉取、connect:prepare 依赖准备、自动本机构建、源码与 ZIP 验收材料区别 |
| 62 | [QP Tunnel 统一窗口与受限设备访问](62.qp-tunnel-unified-device-access.md) | 四导航、12 位设备密码、8 小时非管理员会话、持久限速/撤权、renderer 3 发布端口隔离与尚未部署边界 |
| 63 | [服务列表恢复与 Demo 自动发布](63.service-history-and-demo-publication.md) | 重启展示保存服务、实时状态授权、Demo 一键发布、端口冲突处理与退出清理 |
| 64 | [QP Tunnel 内网穿透、拓扑与端口规划](64.qp-tunnel-port-topology.md) | 连接设备优先、二级导航、Internal 推送与访问拓扑、显式公网端口；多设备注册/预留/目录/ACL 的后续设计 |
| 65 | [上界与天道：八卦总览、字诀与组合操作](65.shangjie-tiandao-command-design.md) | 道家与易学来源、文本/语音统一命令、权限与恢复、应用/资源/流程市场；仅设计，尚未实现 |
| 66 | [上界：AI 与游戏融合的应用平台](66.ai-and-game-integrated-market.md) | 可玩主菜单与工作台、界桥拼图、AI 向导、真实状态与游戏存档、市场可选贡献；仅设计与概念演示 |

AI 与游戏融合方向见 [66](66.ai-and-game-integrated-market.md)：平台可以安装软件和游玩游戏，主菜单提供世界与工作台两种视图；游戏、AI 与字诀共用受限能力入口，游戏存档与真实软件状态分别管理，当前仍为设计与概念演示。

平台与交互探索见 [65](65.shangjie-tiandao-command-design.md)：以八卦总览与字诀入口组织能力，规划文本、语音和有限组合操作；命令、语音、市场与品牌均为设计建议，不取代当前 QP Tunnel 实现或现场验收结论。

产品定位与最新导航先读 [64](64.qp-tunnel-port-topology.md)：v1.0 是内网穿透工具，连接设备为默认首项；发布者从 Internal 推送部署 Domestic，查看真实拓扑及端口映射。多 Internal 共用 Domestic 和服务互访仍为后续设计，本轮未打包部署。

服务列表和 Demo 最新交互见 [63](63.service-history-and-demo-publication.md)：保存记录自动展示，启动时按需授权并自动发布，冲突才设置端口。只读记录不代表在线，隔离验证不代表已更新现场包。

**最新实现先读 [62](62.qp-tunnel-unified-device-access.md)：** 单窗口、设备密码直接认证与只访问已发布端口的策略处于源码集成/验证；本轮未现场部署，Mac 手动联网未验收。现役仍为 60 记录的 renderer 2。旧 8 位一次性资料码与本轮 12 位设备密码分开理解。

目标用户、使用流程和发布前优先级先读 [55](55.qp-tunnel-1.0-users-and-release-quality.md)。

通过 Git 在 Windows 与 Mac 间同步源码，先读 [61](61.git-sync-and-connect-development.md)；当前现场升级与 Mac 兼容检查结果见 [60](60.macos-sonoma-lock-and-windows-authorization.md)。

v1.0 发布说明候选稿见 [57](57.qp-tunnel-v1.0-release-notes.md)，统一设备与插件路线设计见 [58](58.device-directory-and-plugin-roadmap.md)。发布说明不代表所有平台和现场项目已验收，设计也不等于已经提供中央目录或插件安装功能。

Connect 历史与诊断见 [56](56.connect-history-and-diagnostics.md)：重启恢复公开入口，最近设备可切换/忘记；仍需重新认证，历史记录不代表在线。诊断显示失败步骤、检查时间和处理办法；本轮设备密码路径由 62 接续，真实跨机验收另行记录。

**历史候选范围见 [54](54.qp-tunnel-1.0.md)，当前统一入口与授权边界以 62 为准。** HTTP、自动证书、数字配对、统一桌面和 Demo 区分源码、隔离验证与现场验收，不自动升级现役服务。端口自动分配历史结果保留在 [53](53.automatic-service-ports-and-simple-ui.md)，最新现场 HTTP/HTTPS 结果见 60；Mac 手机热点 H2I 仍待实测。

**接着做：Windows 服务映射同端口失败先读 52；Mac Connect 导入/登录与本机运维 Token 看 51；Internal 重启后的状态核对与草稿提示看 50；Connect 开发、Mac 应用/分发包看 49；当前集成与 Core 来源看 47，prod 归档看 48，审计过程看 46；产品现场结果看 45，再按需看 44–39 的历史排障；按 33 的任务门槛推进。** 业务目标端口、Internal 网关端口和 Domestic 公网端口可独立设置；本机业务可访问不证明网关已绑定或公网发布成功。Connect 使用 .h2i.json 与账号密码，Ops Token 仅在 Internal 本机显式授权查看，Domestic 不持有；公网用户管理 UI 尚未接入。缺少授权读取受保护运行状态时应显示未知，不判为未安装或服务故障；本轮修复不代表现场升级。Connect 默认不需要 v1 目录，开发与成品共享安装身份和网络归属；Mac 真实打包、签名与跨机 H2I 仍需在 Mac 验收。当前已按 main 主线选取 prod Core、客户端选址、平台引擎与验收素材；不整体合并 prod，不修改既有运行快照。此前已实测 Windows/Domestic 网关升级、公网管理入口、HTTP 服务发布/范围切换/改端口/停用，以及 H2I 登录、租约、peer 同步和撤权；独立 Mac 的实际隧道、split DNS 与业务访问仍待验收。P0/P1 未整体完成，Docker/K8s 与多机高可用仍是后续。prod 的同号文档来自另一条路线，不直接覆盖这里的产品决策。

03–14 是第一轮设计，16–20 是第二轮，21–26 是第三轮，27–28 是第四轮，30–33 是 Launcher 优先的设计与任务计划，34 开始记录本机引导实现。两处说法不一致时以编号大的为准；任务拆解、建议和待确认项不视为已实现。

## 相关工程的文档

本工程不重复它们的内容，只引用。

| 内容 | 位置 |
|---|---|
| Launcher 的历史设计和最新理念（00–63） | `de-llaaddddeerr/electron-dock/mx-launcher/docs/` |
| L1 的统一部署入口和开机恢复 | `de-llaaddddeerr/electron-dock/README.md` |
| L1 的部署契约和换机恢复设计 | `mx-launcher/docs/34-platform-deploy-and-recovery-contract.md` |
| 80 端口归属事故 | `mx-launcher/docs/50-internal-gateway-port80-ownership.md` |
| 存储和部署事故 | `mx-launcher/docs/51-internal-server-storage-deploy-incident-2026-10-19.md` |
| Domestic 容量分析 | `mx-launcher/docs/53-luopan-login-and-domestic-capacity-review-2026-10-22.md` |
| etcd 和 k8s 数据迁移 | `electron-dock/mx-base/mx-move/README.md` |
| mx-static 和 NAS 迁移 | `electron-dock/mx-base/mx-static/docs/`、`nas_docs/` |
| Hub 技术图册（Archify 样例） | `electron-dock/mx-insight-hub/docs/architecture/atlas/` |
| OpenVPN mesh | `de-llaaddddeerr/electron-plugin/packages/tunnel-cli/openvpn.setup.md` |
| 网关选型和两台服务器容灾（本工程 03–06 的前身） | `cc-studio/docs/03.k8s-gateway-and-dr.md` |
| Domestic 和 Internal 的 Nginx 配置 | `mingxi/de-mingxi/compass/deploy/` |
| Night-All 的实现和规划 | `mingxi/Night-All/docs/`、`specs/` |

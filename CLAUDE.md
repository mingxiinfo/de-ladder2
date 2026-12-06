# de-ladder2

de-llaaddddeerr 的第二层：Launcher v2、可选部署形态、多机运行平台与知识库。最新 main/prod 分批集成、统一 Core 来源和构建入口在 `docs/47`；`docs/46` 是已采纳选定建议的历史审计。内置网关、服务映射、账号恢复与 Mac 开发入口在 `docs/45`；公网入口排障在 `docs/44`，Windows 服务探针耗时、进度与授权程序在 `docs/43`，管理员本机预检与安装重试在 `docs/42`，安装日志、诊断导出及公网故障在 `docs/41`，QP Tunnel 改名、Windows 提权和密码保存在 `docs/40`，向导恢复与幂等性在 `docs/39`，产品入口在 `docs/38`，开发与 DNS 端口在 `docs/37`，安装协议在 `docs/36`，原生服务边界在 `docs/35`，执行计划在 `docs/33`，不需要用户重新描述。

## 当前第一优先级（2026-12-05）

- QP Tunnel v1.0 定位为内网穿透工具（[docs/64](docs/64.qp-tunnel-port-topology.md)）：连接设备默认首项，内网穿透二级菜单包含部署公网入口、本机设备、发布服务和拓扑；显式展示公网端口、同协议占用与用户选择的建议。拓扑区分公网访问方向和 Internal SSH 推送方向，历史配置不冒充在线。当前仍为 1D1I，多 Internal 注册、Domestic 全局端口原子预留、授权服务目录及路由/ACL 只是下一步设计；不能仅改默认端口就宣称支持互访。全仓离线检查、648 文件源码守卫、导航/端口规划/拓扑定向及隔离 Electron 验证通过；桌面与窄屏截图已检查，未打包或部署现场。

- 服务列表与 Demo 自动发布（[docs/63](docs/63.service-history-and-demo-publication.md)）：进入发布服务自动读取部署绑定的展示快照，历史记录只读且不报告在线，实时授权后可编辑。Demo 一次点击按需授权、启动及发布，端口冲突才打开设置；专属规则 ID 不按名称接管业务。端口切换保留旧监听直到新映射确认；未知结果保留 journal，同请求恢复经 manager 锁内核验防旧整表重放。停止/退出先撤自身映射；失败保留后台与锁供重试。完整 manage.sh check 通过（644 源码、全仓 Node、7 Kustomize、01–63 文档），真实 Electron Demo 5 组、既有产品隐私 10 组与模态窗布局/焦点隔离验证通过；未打包、未触发现场 UAC、未改 Windows/Domestic。

- 安装记录与展示优化（接续 docs/62 第 8–9 节）：界面去掉底层连接协议名称；即时/持久化草稿改 IP 或端口后，不显示旧安装勾选，后端也拒绝旧目标安装请求。已准备身份或后台接管配置只读；“重新查看配置”返回已保存配置并保留服务，不是 Domestic 迁移/清理，也不自动恢复历史 saved/runtime 不一致。入口检查 30 秒缓存，保留最近结果/时间，过期不绿，整轮 7 秒上限，慢 SCM 后重新判断证据新鲜度。Demo 按后续要求精简为标题、分节青鬃奔马和浏览器访问域名/IP及端口，可暂停/减少动态；实例诊断保留 healthz。地址使用固定 CSP 哈希脚本读 hostname/port，不反射 Host 或查询信息。源码定向与 Electron 隔离验证已通过，完整检查结果见62；未重新打包或现场部署。

- 统一窗口与设备密码访问（[docs/62](docs/62.qp-tunnel-unified-device-access.md)，本轮实现与隔离验证完成）：同一主窗口四导航“本机设备/连接设备/发布服务/设置”；9 位设备码 + 12 位数字设备密码，手动开启/更换/关闭，明文仅生成时显示，隐藏/离页不换密。Core 每次认证创建最长 8 小时非管理员受限主体与 token，客户端 token 仅内存；每部署 20 次/5 分钟持久限速，SSH 策略检查前先限速。换密/关闭同事务撤销旧 users/token/lease，再等待 peer 收敛，pending 如实显示并可重试。Domestic renderer 3 只放已应用启用服务的 internalPort/protocol 和 DNS，拒绝其他 Internal 端口及客户端互访；认证必须实时验证 serviceAccess:published-services + 当前 Domestic revision/generation，public/h2i 不是逐账号逐服务 ACL。1D1I 多 visitor，不是任意互联；互联不需以堡垒为前置，但 registry/routes/ACL 仍待实现。没有全球数字码发现，IP/私有 CA 首次先导入可信资料；轻量 connect:dev 不自动安装/启动 PG/Core/Identity。最终 manage.sh check 通过（632 源码文件、全仓 Node 回归、7 Kustomize、01–62 文档）；20 项 Core 定向和真实隔离 PostgreSQL 四种并发顺序/Nest HTTP、三组 Electron 入口验证通过。换密后等待 peer 的整体 12 秒上限已补，超时返回新密码与 pending。iptables 替身测试不是实机，没有重新打包。本轮未部署，现役仍是60的renderer2，Mac手动验收未进行。下方54/56的旧8位资料码、账号主路径和双窗口摘要保留为历史，以62接续。

- Git 跨系统开发同步（docs/61）：用户通过 Windows 提交/Mac 拉取源码，不能要求其运行仅存在于 dist 源码验收 ZIP 的 verify-kit.mjs。新增根命令 connect:prepare 顺序调用 setup:desktop 与 connect:setup；首次/依赖变化准备，日常 pull 后 connect:dev 自动编译并准备本机架构资源。dist/.state/node_modules 保持忽略，身份和凭据不跨机器同步；当前1118468已包含上一轮修复，本轮别名和文档尚需用户提交推送。未改网络执行器或现场部署。

- 当前兼容修复与跨机验收（docs/60，接续 59）：Mac 14.4.1/arm64 无 lockf，现改系统 Perl 内核锁并自动验证互斥/释放，无需 Homebrew；25 项定向通过，新源码验收包已交付，用户暂未操作，Mac 热点联网仍待验收。Windows 统一授权预算与迟到响应处理，23 项授权、11 项 helper、5 组隔离 Electron 通过；全仓 613 源码文件/686 Node/7 Kustomize/01–60 文档检查通过。真实 UAC 成功；先前执行器误把本机20与Domestic17当成同一计数，已修正（规则摘要相同），第二次经用户确认后受控升级完成。现役 Windows ee19c65ce2337cc1、Domestic 98da456f…，两条规则和generation保留，renderer2；HTTP/HTTPS3001与本机同批均200同正文，管理HTTP308、匿名API401、站点握手/Domestic DNS正常，业务PID保留。证据与新制品见60，旧59包不再使用。已关闭错误框仍无法归因；Mac登录/隧道/分域DNS/断开/重启、首次数字配对和ACME仍待验收，不冒充完成。v1.0候选说明见57，目录/集群/插件/远控设计见58。
- Connect 连接恢复与分层诊断（docs/56）：校验后的公开资料存于既有用户目录 connections.json，最多 10 个入口，记住上次选择；密码/token/租约/在线状态不持久化，重启需重新登录。损坏资料不覆盖，明确移除或备份恢复；切换清理 Connect 应用窗口与内存会话，网络/租约待清理时禁止换入口。12 层诊断包含检查时间及下一步，网络证据超过 30 秒或读取失败不显示绿色；应用页面打开不证明业务健康。4 个隔离 Electron 进程、3 次重启、10 组检查通过；最终全仓回归与候选包见56，未连接真实 VPN 或升级现役。
- 1.0 用户与发布质量审查（docs/55）：主力为自建公网入口的开发者/小团队技术人员，访问者单独引导；零服务器知识与企业能力留后续。新增修复覆盖断线状态、配对迟到响应与向导连接步、DNS误匹配/自CNAME/末尾点保留域、证书站点冲突、服务页并发与多窗口草稿、桌面合法访问链接、Connect初始化/会话失效与UI竞态。最终测试与制品结果以55记录为准；没有部署现场，不以本机测试代替异网与ACME验收。
- QP Tunnel 1.0 候选功能（docs/54）：同包 Internal/Connect 双入口，业务同端口 HTTP/HTTPS、管理 HTTP→HTTPS；首次部署可用公网域名、邮箱和明确条款同意配置 Certbot HTTP-01及定时续期，DNS提示和本机解析检查；可信HTTPS入口+9位设备码/8位一次性密码免文件配对，10分钟/5次错误/单次消费，仍保留H2I账号授权与私有CA导入。概览有本机状态和真实loopback Demo，点击映射只填草稿；插件仅审核契约与规划，无任意npm执行器。新源码与隔离验证不自动升级现场；现有部署域名/issuer迁移、全局设备发现、企业多节点和远程桌面仍未实现。最终回归/制品结果见54，不以旧53现场证据代替本轮公网验收。
- 自动端口与简化服务表单（docs/53）已实现并部署：输入 internalPort:null，Domestic 缺省跟随业务端口；真实隧道地址短时探测排除业务/保留/其他规则端口，可复用同 ID 已应用端口，持久化数字且重开不重选，正式绑定竞态明确失败。请求 ID 幂等兼容旧数字端口任务的精确重放。主表单为名称、业务端口、访问范围，其余高级；按 capability 识别旧后台并保留手动维护。现场修复 Windows NetSecurity 将 /24 回显为等价点分掩码导致升级/回退误判；首次失败后旧服务已受控恢复，再升级成功。当前同一规则业务3001、自动Internal65200、Domestic3001，saved/applied16；公网及Domestic本机TLS回源均200、公共CA校验和业务摘要一致，管理页JS与源码一致、匿名管理API401；重读不触发应用，live-server未停改。Windows 是 Node 内置网关，Domestic 是 Nginx。583项自动化、572文件守卫、52项隔离Electron、7个Kustomize通过。Mac已同意手机热点，连接资料/公共CA和launcher.lab.internal:65200地址已提供，独立H2I实测仍待反馈；现场证据仅ignored .state，不提交凭据或运行包。
- Windows 服务映射绑定失败（docs/52）：live-server 通配监听与 loopback HTTP 200 均正常；Node 在真实隧道地址同端口 bind 得 EACCES，替代端口短时绑定成功后已关闭，未取得现场task.error，不能认定唯一原因。示例保留业务目标3001，Internal网关改用13001，Domestic仍3001，公网按HTTPS访问；该公网TCP端口安全组未核验。后端区分占用、权限/系统限制、地址不在本机；UI同端口仅建议、显示task.error并首次展开失败记录，不自动改映射或杀进程。565项自动化、568个源码文件守卫、51项隔离Electron界面检查和7个Kustomize渲染通过；未读取真实Token、未改现场配置/现役服务，不是公网映射成功验收。
- Connect 连接资料与 Ops Token（docs/51）：Internal 高级设置可导出 .h2i.json，Mac 导入后用初始管理员/安装密码登录，首装初始管理员已授 mx-h2i，其他账号须单独授权；H2I 客户端始终 WG，D–I 站点回源可 WG/OVPN。Token 默认不读不显，仅本机显式授权查看，60 秒/离页清空；POST /api/runtime/admin-token 只收 expectedRevision，校验 localhost Bearer/Origin、protected owned runtime 和版本，CLI admin-token 也只读 Internal 本机受保护配置。Domestic 不持有此 Token，Connect 不填写；公网目前只接登录与服务端口，用户管理 UI 未接入。558 项自动化、567 个源码文件守卫、50 项隔离 Electron 界面检查与 7 个 Kustomize 渲染通过，未读真实 Token、未改现役服务；Mac 实机联网仍待验证。
- Internal 重启状态与草稿恢复（docs/50）：现场只读确认 QP 系统服务 Running、Core 就绪且部署/站点匹配，普通窗口读取受保护记录 EPERM；缺 UAC 会话应分类 authorization-required/unknown，不得判未安装或故障，所有权异常不能伪装需授权。新按钮只授权核对、不重跑安装，服务状态只依据已保存部署。授权前 flush/暂停 autosave，刷新用相同 checkpoint 恢复 revision，保留真正冲突；543 项自动化与 48 项隔离 Electron 界面检查通过，未启停业务或执行现场升级。正常退出托盘后重跑 desktop:bundle 加载新控制台，不能把隔离验证写成用户现场窗口已更新。
- Connect 开发与打包统一（docs/49）：默认本仓源码，不需要 v1；旧 QP_TUNNEL_SOURCE_ROOT 已忽略，只有开发命令的显式 --source-root 可读旧制品。成品按 app.isPackaged 固定包内依赖，不能切回源码或父 node_modules。connect:dev / connect:pack / connect:dist 分别为开发、当前平台应用、分发包；Electron 45.5.0、electron-builder 26.15.3 固定，独立 staging、asar:false。Mac 默认本机 ad-hoc，未完成 Developer ID/公证及 Mac 实机；不要把 Windows 测试写成 Mac 验收。dev/成品保持同一 userData、单实例锁与网络资源归属，不能并行抢接口。
- docs/49 最终验证：529 项 Node 测试、源码守卫、7 个 Kustomize 渲染和文档检查通过；Windows 应用目录、ZIP、29 个应用文件及入口 EXE 摘要核对、独立临时 userData 的 UI/IPC 启动通过。没有导入现场账号或连接 VPN，没有升级现役服务。DNS 夹具已解决两协议排除范围导致的临时端口偶发失败，只改测试。
- 克隆体积（docs/48）：prod 完整历史已备份到本机独立 bundle 并恢复/fsck 验证，远端 prod 分支已删除，main 历史未重写；普通完整 clone 约 2.35 MiB。需要未移植能力时读取归档，不重新建立引用旧 prod 的远端分支或标签，也不整段历史合并。归档文件只在原本机 `.state/git-archives/`，不在新 clone 中。
- 分支整合（2026-12-03）：已按 main 的 QP Tunnel 产品与安全边界分批集成 prod `80c3a6b` 的选定 Core、Connect 地址回退、平台引擎与验收素材，见 `docs/47`；不是整体合并 prod。用户批准本仓 `architecture/mx-launcher` 为唯一选定 Core 维护来源，`source-origin.json` 登记 206 个导入文件；Core 默认从本仓构建。既有受保护 runtime、现场配置与远端服务不随源码集成自动更新。最终回归和制品结果未登记前不得称全部通过。
- 平台引擎统一由 `scripts/prepare-client-engines.mjs` 与 `inventory/client-engine-artifacts.json` 准备：五平台、10 个固定 npm 包，Mihomo 包 `0.1.6`、WireGuard 包 `0.1.2`，28 个原始资源与固定 prod 字节摘要一致；不是五平台执行验收。默认仅当前平台 WireGuard，显式选择才准备 Mihomo；沿用 os/cpu、resources 与 Electron extraResources 契约，构建时准备、运行时离线，缓存和二进制不入 Git。API 地址回退不是 VPN 换站；Docker/K8s/HA 与 macOS 真实跨机 H2I 仍是后续。
- Internal Windows 打包已接入统一 WireGuard 准备器，v1 来源路径可选；本轮 501 项自动化、隔离 PG/Core/Identity smoke、Internal 包 11,867 文件和 Connect 包 106 文件校验通过，详见 docs/47。现役服务运行账号、启动方式和保护路径保持不变，未执行现场升级。Connect 仍要求受信系统 WireGuard / Homebrew 工具，准备资源不是自动安装客户端驱动。Mihomo 仅为可选资源，本轮未启用代理、订阅或出站功能。
- 先做 Launcher 与 MX-H2I / MinCave，mx-rig、DataPort、Hub、mx-pay 等迁移暂缓。旧文档“Launcher 最后”“先建 K8s”的近期顺序已被 `docs/30` 取代。
- 阶段顺序以 `docs/33` 为准：P0 契约与复用准备 → P1 完整跳板 → P2 堡垒机 → P3 多机负载与容灾 → P4 可选 Kubernetes。P0/P1 已拆成 24 项任务，已有部分实现产物，均未整体完成。`packages/launcher-bootstrap/` 已有 Neon Void 控制台、持久任务、本机服务操作与站点部署入口；`packages/launcher-runtime/` 已通过 Windows 真 PG/Core/Identity、HTTPS H2I 注册/快照、MinCave 本地会话与撤权测试。当前 Windows + Domestic 已有站点隧道与公网 HTTPS 实测（`docs/44`），不能据此宣称外部 H2I 或三平台验收完成。
- 用户最新确认：公网 Linux Domestic 信息在包启动后的控制台输入，无需先提交或预登记 inventory；当前 Windows 优先。SharedAccess UDP 53 保留，新配置改用 Internal DNS 15353，本机共存已测，Domestic DNS 转换与外部 H2I 仍待验收。产品采用 QP Tunnel Internal / QP Tunnel Connect，Windows 安装时申请 UAC、默认加密保存 SSH 密码，详见 `docs/40`。
- Windows 重试安装的本机预检必须复用已有管理员会话，否则普通进程会被已保护的 ProgramData 目录阻断。固定 `inspectLocal` RPC 只传已保存配置的版本和摘要，预检任务留在父进程；断线或未保存草稿拒绝检查，不隐式提权、不放宽 ACL。当前实机复现与验证边界见 `docs/42`，不能把只读验证写成远端重装完成。
- Windows 服务目录检查与 QP Tunnel helper 已完成实际只读验证和全检查，见 `docs/43`。用户已安装并放行云端 TCP 443/UDP 51828，本轮现场修复 Nginx 的 IP 回源证书名称问题，公网管理页、身份发现及真实隧道回环已通过，见 `docs/44`；外部 H2I 登录与业务访问仍待验收。SSH 同步和本机 DNS 不能独立证明隧道健康；新版概览使用真实回源检查并展示只读端口对照。限定的 Nginx 修复维护操作保留旧 release，仅重载 Nginx，已验证重复执行；它不是通用应用发布 API。用户确认应用可选择仅 H2I 访问或经 Domestic 公网直接访问；内置网关、可编辑服务端口及启停已实现，共用 Internal 配置并同步 Domestic，现场结果与独立 Mac 开发入口见 docs/45。支持本机 loopback HTTP/TCP/UDP 服务，不开放任意路由或命令。
- 用户已确认：首期沿用 H2I 访问内网和 Web 应用；固定 1 台公网 Linux Domestic + 1 台无公网 Internal，Internal 分别覆盖 Linux/Windows/macOS，后两者是完整原生服务端。单节点断线重连、重启/升级/备份恢复属于 P1；SSH/RDP 堡垒管理在跳板之后、多机之前。P1 不以前置双 API、2D2I 或数据库自动切主扩大范围。
- Linux 原生与 Docker、Windows/macOS 原生均为目标，Kubernetes 是后续可选交付形态，不是必需依赖。HTTP、网络通道、数据库和执行任务的容灾分别验证。
- v1 参照路径：`E:/world/workspace/qpjoy/claude-de-llaaddddeerr/electron-dock/mx-launcher`。历史来源清单在 `inventory/launcher-reuse.json`；当前本仓 Core 来源以 `architecture/mx-launcher/source-origin.json` 和构建 manifest 为准。没有迁入完整旧客户端或所有 v1 业务。v1 仍只读参照，不因本仓库编码而修改或部署 v1。
- 安装设计见 `docs/31`：Internal 本机先运行 Windows/macOS 图形安装器或 Linux 问答 CLI，由 Internal 经 SSH 向 Domestic Linux 推送安装，再主动建隧道供外部访问。Internal 不要求公网 IP 或 SSH 入站。正式 Web 控制台与安装器共用计划/执行器，复用 `electron-plugin/packages/tunnel-cli`；运行方式（原生/Docker/K8s）与单机/多机拓扑分开选择。
- 成品交付见 `docs/32`：首次安装允许 Domestic 公网 IP，不强制公网域名；SSH、隧道、HTTPS 入口、issuer、内网 DNS 独立配置。后续修改走计划/应用/验证；Electron 管理界面与系统托管后台分离；迁移 K8s 内应用运行单元和数据，保留 H2I split DNS/NRPT 能力。

## 开始任何工作之前

- 涉及集成、Core 或客户端构建先读 `docs/47`；固定提交、模拟合并冲突和大文件历史看 `docs/46`。禁止整体覆盖 main 原生入口、旧约束和同号文档；本次范围外的 relay、现场 inventory、完整集群初始化和旧完整客户端未启用。
- 接着上次做：先读 `docs/45`（内置网关、共享服务配置、显式升级与独立 Mac 验收），再读 `docs/44`（公网与隧道排障、端口和应用网关边界）、`docs/43`（Windows 服务探针、进度与授权程序）、`docs/42`（管理员本机预检与重试）、`docs/41`（日志、诊断与公网故障）、`docs/40`（QP Tunnel、UAC 与加密凭据）、`docs/39`（恢复、配置与幂等性）、`docs/38`（桌面产品入口）、`docs/37`（npm 与 DNS），再读 `docs/36`、`docs/35`（安装协议与原生服务边界）及 `docs/33`（任务依赖与验收）；按需读 30/31/32 的架构和设计。`docs/29` 是旧进度快照。30/31 的旧 P2/P3 顺序和 P1 双 API 前置验证已被 33 取代；33 原先 Linux-first 的近期顺序由 34 更新。
- 读 `docs/README.md` 找到相关文档。两处说法不一致时以编号大的为准；建议、待确认和已实现必须区分。
- 历史机器/项目登记在 `inventory/hosts.yaml` 和 `inventory/projects.yaml`，标着"待确认"的字段不是事实。新 Launcher 部署配置和检查记录由本机引导状态保存，不要求写入 inventory；不要把真实主机资料或凭据提交到源码清单。
- 当前开工输入和验收环境缺口在 `docs/33`；旧集群方案的待确认事项在 `docs/15`。不把未确认信息当事实，只在它影响当前工作时询问。

## 硬约束

- **任何改动不得影响 MX-H2I 现有用户登录和现有联网。** Launcher v2 优先研发与隔离验证，现役 s1 的切换需单独兼容和回退计划；不因新优先级直接修改 s1 的端口、地址或防火墙。
- mx-pay 保持独立：专用数据库、独立发布。
- 不删旧数据。迁移只复制；任何脚本都不提供自动删除旧数据的命令。
- 本工程通常只登记并引用 L1/外部业务路径（`docs/02`）。用户已明确批准两项例外：界面库 `console/ui-design/`；本轮选定的 `architecture/mx-launcher/` Core、Identity、migrations、管理静态源码及客户端公共模块（`docs/47`）。后者是本仓唯一核心来源，导入记录与后续补丁可追溯，不扩大为其他业务或旧完整客户端的任意复制授权。不要修改 L1 仓库、部署仓、外部项目，除非用户明确要求。

## 术语

L1 = 现有的单机部署与 v1 参考实现。L2 = 本工程的新平台，支持单机与多机、原生与容器，K8s 为可选适配。Internal = 内网服务端/站点，支持 Linux、Windows、macOS，可无公网 IP。Domestic = 固定 Linux 的公网入口与中继。旧 K8s 方案与机器角色见 `docs/16`、`docs/17`；新运行角色与部署矩阵见 `docs/30`、`docs/31`。

## 命名

用户在 2026-12-02 最新要求产品改为 QP Tunnel（`docs/40`），取代 `docs/38` 的 QPJoy 展示名称：服务端 QP Tunnel Internal、客户端 QP Tunnel Connect。以下旧模块名用于源码和历史定位；协议 appId、SDK grant、已有状态目录和资源归属标记不随品牌修改。Windows 默认以 DPAPI CurrentUser 保存 SSH 密码，用户可取消或清除；首次管理员密码仍不进入向导状态。

沿用 L1 的名字，不另起别名：Launcher、Hub、DataPort、mx-common、mx-base 里各服务名；站点 Internal / Domestic / Oversea；宿主机入口 `host-nginx`；L1 的 Caddy 是 `mx-internal-gateway`。只有 L2 新增的东西有新名字（Gateway `public` / `internal`、`pg-common`、`pg-pay`、角色 control / node / site / edge）。站点是机器在哪，角色是它做什么，两回事。"网关"单独出现有歧义，写的时候带上名字（`docs/21`、`docs/23`）。

历史方案把 Launcher 的人和网络、L2 的机器和集群分开；新主线在 v2 中复用并演进 Launcher 能力，保留身份、权限、应用、网络与部署执行的模块边界，不重复造已有用户系统。对 L1 概念不确定时先核查源码和最新文档，仍不明确再问用户。

## 命令

仓库管理走 `./scripts/manage.sh`（`help` 看全部）；Launcher 引导可用 `./scripts/manage.sh launcher` 或直接运行 `node packages/launcher-bootstrap/src/cli.mjs`。Windows 便携包使用 `Start.cmd`，桌面产品使用 `QPTunnel.exe`，不要求 Bash。本仓 Core 构建用 `npm run core:build`；Connect 用 `npm run connect:setup`、`npm run connect:build`、`npm run connect:dev`；平台资源用 `npm run engines:prepare`。Electron 依赖沿用 `npm run setup:desktop`。改完运行适合变更的测试及 `npm run check:source`，最终检查用 `npm test` 和仓库离线 `./scripts/manage.sh check`；不运行 k6 压测或集群部署充当离线检查。

## 写文档的规则

- `docs/NN.xxx.md` 编号递增。新决策新增一篇并登记到 `docs/README.md`；不改写旧文档的结论，旧的过时了就在它的状态行写"已被 NN 取代"。
- 每篇第一段是 `日期：…。状态：…`。状态要说清是设计、计划，还是在哪台机器上实测过。
- 区分源码、自动化检查、本机实测和远端实测。当前已有 Windows 原生服务、本地 H2I/MinCave API、Domestic 站点与公网 HTTPS 实测；完整外部 H2I 登录和业务访问、三平台安装仍待验收，不要把开发预览写成全部完成。
- 抄来的数字写明出处；自己估的写"估算"。
- 每篇至少一张 Mermaid 图（`docs/13`）。
- 用中文写，术语和 `inventory/` 里的名字保持一致，不另起别名。

## 改清单的规则

- K8s 组件版本写在 `infra/k8s/versions.env`；软件包版本使用各自 package.json。历史 v1 来源快照在 `inventory/launcher-reuse.json`，当前 Core 导入来源在 `architecture/mx-launcher/source-origin.json`，引擎资源在 `inventory/client-engine-artifacts.json`；运行制品使用各自构建 manifest，不把来源基线写成现场部署版本。
- `check` 只证明能渲染。没在集群上跑过的，在 `infra/k8s/README.md` 的"还没做的"里写明。
- 会修改集群的命令必须带 `--context`，不使用默认 context（s1 和 s2 是两个集群）。
- 集群里的任何东西不用 hostPort 或 hostNetwork 占宿主机的 80 / 443。入口只有两个 Gateway 的 NodePort：`public` 30080、`internal` 30081（`docs/18`）。
- 只对内网开放的应用，HTTPRoute 只挂 `internal`。不往 s1 的 Caddy 上加新路由。
- etcd 和 SQLite 不放 NFS。数据库默认不放；确实要放的登记为冷库，单副本，备份放别处（`docs/20`）。
- 云服务器和海外服务器是独立站点，不加入集群；不把公网机器放进控制面（`docs/16`、`docs/17`）。
- Git 里不放密码、token、私钥、`.ovpn`。

## 改 manage.sh 的规则

- 只读命令永远不改任何东西，包括不"顺手修复"。
- 查不到显示 UNKNOWN 并返回非零，不显示成"未部署"。
- `l1` 子命令只放行只读命令；`run mx-launcher` 只放行只读命令。不要放宽。
- 不加"全部部署""全部停止"和删数据的命令。
- 没实现的子命令要明说"还没实现"并指向文档，不要留空壳假装能用。
- `probe` 只发 GET 请求。不通显示"不通"并返回非零；没登记地址的层显示"未登记"，两者不混。
- 内部自用，门槛从简（`docs/16`）：交互确认只留在装平台组件和还原上。

## 容易误判的地方

- s1 的"1T 盘"其实是系统盘上的根逻辑卷，两块物理盘都约 2T。
- L1 里叫 `mx-internal-shadow` 的命名空间是正式环境，不是影子环境。
- s1 上 `127.0.0.1:5432` 的宿主机 PostgreSQL 是 Night-All / po-infra 的源数据，不是 mx-common 的数据库。
- NAS 迁移做完了不等于 mx-static 服务上线了。服务没上线。
- 两台服务器做不出自动高可用（etcd 要 3 个成员）。不要放两个控制面；已决定不设见证机，靠备份还原兜底（`docs/16`、`docs/19`）。
- **s2 不能加入 s1 的集群**：L1 的 Launcher 身份、Hub、DataPort、mx-common 部署脚本都要求节点数为 1（`docs/16` 有清单）。
- NAS 是 32T（已用 6.5T），不是 36T 或 48T。
- GPU 一共 4 块 RTX 5090，现在全在 s1（编号 0–3）。以后怎么分不固定，用户说先不考虑，不要排进计划（`docs/27`）。
- 部署清单都在本工程：L2 自己负责的服务（迁过来的 MX 项目、平台服务）在 `services/`，别人的业务项目在 `projects/`（`docs/27`）。`de-mingxi` 是上一版的部署仓，只引用，不往里加 L2 的东西。
- 副本、备份、归档是三种东西。不是每个库都配副本；每日备份直接写 NAS，不落本机盘（`docs/22`）。
- Hysteria2 是代理，不是网络：不能用它挂 NAS 或做数据库复制。Oversea 要用的数据从内往外推，不从外往里拉（`docs/24`）。
- 数据库不合并成一个实例：按"坏了影响谁"分（Launcher 的库、`pg-pay`、`pg-common`、`host-pg`）。平台管实例、备份、监控，表结构归业务（`docs/27`）。
- 采集、存储、告警用 Prometheus 这一套，不让 Launcher 自己做；Launcher 是门面，不是集群的控制面（`docs/28`）。
- 经 Domestic 的代理和用户流量共用 100 Mbps，订阅要限速；视频和大文件对外走 OSS 加 CDN（`docs/27`）。
- 控制面坏了不等于服务停了：已经在跑的 Pod 和网关继续工作。也不会自动切换到另一台（`docs/26`）。
- `infra/` 里网关和 CloudNativePG 的版本号抄自 cc-studio，没有重新核对，也没在集群上跑过。

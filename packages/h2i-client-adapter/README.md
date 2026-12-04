# QP Tunnel Connect · Native H2I 客户端

状态：2026-12-03，已有独立客户端界面、导入、本地账号 SDK 登录、MinCave 应用/设备访问、Windows 管理员 GUI 的独立 WG/NRPT 执行器，以及 macOS 执行器。本轮 Mac 开发和打包接入固定平台网络组件，默认不依赖 Homebrew；真实 Mac 的应用包、签名和跨机联网尚待验收，没有安装常驻客户端 helper。当前验收与限制见 [docs/59](../../docs/59.real-network-acceptance-and-mac-tools.md)，开发/打包基础见 [docs/49](../../docs/49.connect-development-and-packaging.md)。

本包默认从本仓 `architecture/mx-launcher/` 编译 `launcher-core`、`electron-core-wireguard` 和最小 `electron-launcher/wireguard` 公开模块，复用 enrollment、snapshot 与 WireGuard 契约；不启动旧版 `main-runtime.cjs`。Windows/macOS 网络操作继续由本包独立执行器控制。界面与品牌保持 QP Tunnel Connect。源码来自固定 prod 提交，各最小包的 `SOURCE.md` 记录来源和收窄范围；没有引入旧客户端主进程或多平台引擎二进制。

连接码入口支持填写部署的 HTTPS 地址、9 位设备码和 8 位一次性数字密码，免传 `.h2i.json` 文件。目标电脑生成的密码 10 分钟有效、成功兑换一次即失效，连续 5 次错误会锁住这次密码；重启服务不重置次数。设备码只在当前部署内使用，尚无全局数字码发现中心，因此仍需填写公网入口。配对只获取连接配置，之后继续使用已有 H2I 账号登录及原授权。此入口必须通过系统受信 HTTPS 校验；IP / 自签名部署仍使用连接资料导入。使用自动证书的导出资料会声明公网使用系统证书信任，内网应用继续校验部署专属 CA。以上为源码与隔离自动化验证，尚未进行真实公网配对验收。

## 运行

连接资料恢复与分层诊断见 [docs/56](../../docs/56.connect-history-and-diagnostics.md)。配对/导入后自动保存公开资料及公共证书，最近设备最多 10 个，重启恢复上次入口但不恢复登录或在线状态。选择另一入口需先断开并完成资源清理，旧应用窗口和内存会话会结束；“忘记”只移除本机记录。损坏资料和保存失败会持续提示恢复办法，不静默覆盖原文件。

诊断区显示公网入口、账号授权、本机组件、租约、Domestic 同步、隧道、握手、路由、分域 DNS、实际解析与应用访问等步骤，失败处给出下一步。未登录可检查本机组件；已有连接沿用每 10 秒核验，超过 30 秒未更新或状态读取失败时显示待确认。最近设备及账号登记设备列表均不代表设备在线，应用打开后仍需自行核对业务功能。

clone 本仓即可开发和打包，不需要旧 v1 目录。使用 Node.js `22.12+`，从仓库根目录先安装当前平台依赖：

```sh
npm run connect:prepare
```

这是 `setup:desktop` 与 `connect:setup` 的组合入口。通过 Windows Git 提交、Mac Git 拉取开发时，在 Mac 首次安装或依赖清单/锁文件变化后运行一次；普通源码更新只需先退出 Connect、`git pull --ff-only`，然后 `npm run connect:dev`。两台机器用 `git rev-parse --short HEAD` 核对提交；完整流程见 [docs/61](../../docs/61.git-sync-and-connect-development.md)。Git 源码无需 `verify-kit.mjs`，该文件只属于独立 ZIP 验收材料。

日常使用三条命令：

```sh
npm run connect:dev    # 自动构建本仓公共模块，直接开发运行
npm run connect:pack   # 当前平台/架构应用目录：Mac .app / Windows unpacked
npm run connect:dist   # 当前平台/架构分发：Mac DMG+zip / Windows zip
```

`setup:desktop` 安装当前操作系统的 Electron `45.5.0`；`connect:setup` 按固定 lock、`--ignore-scripts` 安装 TypeScript、Node 类型和 electron-builder `26.15.3`，不运行依赖生命周期脚本。切换系统时不要沿用另一系统的 `node_modules`，Windows EXE 不能作为 Mac 运行时。

`connect:build` 仍可单独执行，只编译三份公开源码，不执行旧项目的 install/prepack 脚本，也不安装系统网络。输出在 `.state/client-engines/`：源码输入与编译器记录摘要，完整输出逐文件核验后才更新 current 指针。`connect:dev` 已自动执行这一检查与构建，相同输入复用已校验的结果；缺文件、重定向或摘要改变时拒绝加载。生成的三包包含独立 `node_modules` 闭包，可移动，不依赖外部工作区。

旧截图中的 `--source-root` 不再是必填项。只有显式执行 `npm run connect:dev -- --source-root <旧v1绝对路径>` 才进入只读兼容模式，不构建或修改 v1。遗留 `QP_TUNNEL_SOURCE_ROOT` 环境变量会被忽略并提示；成品无论收到该变量或 `--source-root`，始终只加载包内公共依赖。

打包共用 `scripts/package-client.mjs` 的独立 staging，不通过改写 package.json/lock 切换 local/npm。产物放在本仓 `dist/` 新目录，路径由命令输出；Mac 在 Mac 上构建本机架构，不默认生成 universal 包。`.app` 自带 Electron 和公共依赖，运行不需要源码仓库、v1 或单独安装 Node。默认 ad-hoc 本机签名，不是 Developer ID 签名/公证发布；Mac 实际构建结果仍待实机验证。

本轮使用 `asar: false` 的 `Resources/app` 文件布局，全部包内公共依赖先完成真实路径、普通文件及闭包校验，再从明确文件地址导入；缺失不回退到父目录 `node_modules`。不引入 v1 的 ASAR 热更新或外部源码运行模式。

开发和成品共用 `QPJoy Connect` userData、单实例锁与部署级网络归属；切换前正常退出当前进程，不复制安装身份来并行接管同一隧道。首次启动会先创建并校验目录，再设置 Electron userData，不改系统 appData 权限。

Mac 默认使用随包提供的 `wg`、`wireguard-go` 与本仓固定网络 helper，不需要安装 Homebrew、`wg-quick` 或额外 Bash。当前固定二进制要求 **macOS 14 或更新**、arm64 或 x64；缺少系统能力会在本机组件检查中说明。开发启动会准备固定版本的当前架构资源，已校验缓存可离线复用；成品仅从自己的 `Contents/Resources/wireguard/darwin-<arch>` 加载，运行时不下载工具。

macOS 14.4.1 不依赖 `/usr/bin/lockf`。并发操作通过系统 `/usr/bin/perl` 的内置 `flock` 获取非阻塞内核锁，不加载 Homebrew、CPAN 或用户指定工具。父 shell 保持文件描述符，子进程退出不会提前解锁；父进程关闭描述符或退出时由内核释放。锁文件始终保留，隧道进程和状态 observer 不继承锁。系统 Perl 的官方硬链接安装布局可以使用，私钥、锁文件及随包资源仍保持单链接检查。本机组件检查会用自有临时文件验证持锁、竞争与释放能力；失败时阻止联网并给出原因，不能仅凭系统版本推断锁已可用。兼容性修正见 [docs/60](../../docs/60.macos-sonoma-lock-and-windows-authorization.md)。

工具从本仓固定平台清单核对普通文件、大小与 SHA-256；不从任意 PATH 或环境变量指定的位置执行。在用户明确连接并完成系统授权后，程序复制到该部署的 root 目录，再次检查摘要与权限。旧版使用 Homebrew 创建的现有连接保留原工具的清理路径，不原地覆盖旧工具或接管其他 VPN；清理完成后新连接使用内置组件。新 helper 只处理当前授权的 IPv4 单对端、非默认路由，不接受任意启动脚本或全局 DNS 设置。

导入 Internal 导出的公共连接资料、登录后点击“连接内网”。macOS 通过系统授权提示执行固定网络操作，系统授权密码不经过应用；私钥配置经本机私有临时文件传入，特权端核对归属、权限和摘要后复制，授权命令只包含路径、摘要与公开密钥。连接建立后，root observer 每 2 秒只发布接口、公开 peer key 和握手时间；界面普通轮询不重复要求授权。断开和“清理上次连接”需要再次授权，取消授权会保留待清理状态。

Mac 的安装身份和 WG 密钥保存在 Electron 用户目录 `native-network/qph-<hash>/installation.json`，目录 0700、文件 0600；不保存账号密码、SDK token 或租约 capability。特权文件在 `/Library/Application Support/QPTunnelConnect/qph-<hash>`，隧道独立命名，DNS 只写 `/etc/resolver/<导入域名>`（实际路径 `/private/etc/resolver`）。已有同域/上下级 resolver 或重叠路由会阻止连接，不替换全局 DNS、默认路由或其他 VPN。恢复检查配置摘要、root 归属、真实接口公钥和 resolver 全文，拒绝删除被其他程序改过的资源。旧客户端进程还活着时不接管其锁。

Mac 验收需在独立机器实际完成：开发启动→`.app`/DMG/zip 构建与无源码环境运行→连接授权→握手/目标路由/系统 split DNS→访问授权应用→断开授权→resolver 与隧道消失；还需验证取消授权、异常退出后的显式清理，以及与现有 VPN 的冲突提示。内置资源和打包检查不等于 Mac 原生执行、签名或联网验收。Mihomo 仍为可选资源，不启用新代理功能。

```powershell
node --test packages/h2i-client-adapter/test/*.test.mjs
npm run connect:pack
```

运行结果中的 `QP Tunnel Connect.exe`。在 QP Tunnel Internal 导出 JSON 连接资料，通过客户端“导入连接资料”选择；核对入口和 CA 指纹后使用本地账号登录。初期管理操作不开放，管理员账号仍可正常读取授权应用。公开资料在既有用户目录 `connections.json` 持久保存，读取/选择时重新验证证书；密码、SDK token、lease capability 不向渲染进程返回或写盘。旧版本仅保存在内存的资料需在新版本重新添加一次。

Windows 首期联网需要管理员启动 GUI，并已将官方 WireGuard 安装到 `C:\Program Files\WireGuard`。客户端核对二进制 Authenticode 签名和目录权限；非管理员给出重启说明，不自动提权。点击“连接内网”后核对该部署与 DNS 范围，只有 SDK 授权、snapshot 校验和 Domestic peer 实际应用通过后才执行本机网络变更。

构建默认编译本仓源码，再复制明确列出的公开制品，不复制运行配置、账号或私钥。Windows 包不能直接作为 macOS 包使用。旧 `build-overlay.mjs` 保留为历史 Windows 制品工具，不是当前三命令入口，也不能用来证明 Mac 打包成功。

连接资料 schema 为服务端 `nativeH2iClientProfile(runtime)` 的输出，并包含 `trust.caPem`（公共 CA）、`trust.caFingerprint`、`network` 范围。也可通过 `importClientProfileFiles(profileFile, caFile)` 显式指定独立公共 CA 文件。导入是对可信管理员资料的本地信任决策，不是文件签名验证。

连接资料可选 `config.apiAddresses: ["192.0.2.10", "192.0.2.11"]`，最多 8 个不重复 IPv4 地址。它们必须是管理员明确配置、提供同一 HTTPS 域名/CA 和同一部署 API 的入口。默认仍先查原域名 DNS；请求失败后尝试这些地址并在内存记住成功地址，Host、SNI、端口与 CA 不变。GET 可因连接失败换址；密码和其他写请求只在无凭据 TLS 探测选址后发送一次，不因丢响应重放。HTTP 401 等状态不触发换址。导入对话框显示备用地址。

这项能力只选择 API 连接地址，不修改 WireGuard 对端、密钥、租约或 DNS/NRPT，不表示已实现 VPN 跨 Domestic 容灾。已有单地址资料无需修改；当前服务端导出仍保持其既有单入口配置。

## 安全与真实状态

- Node HTTPS 请求仅允许导入 origin，以该 CA 校验证书链和主机名，不跟随重定向、不读取代理环境变量、不关闭 TLS 验证。
- Electron 应用窗口使用每个授权 origin 独立的 session；从最新账号应用列表取 URL，仅公共入口主机或精确 `launcher.<内网域名>` 可使用部署 CA。独立 TLS 校验连到该应用的实际端口、校验主机名/CA，Chromium 的 leaf 也必须完全相等。同主机其他端口由 session 网络拦截拒绝，其他主机继续 Chromium 默认信任；不关闭全局证书校验。内网应用需先连接 H2I。
- IPC 只接受本地主窗口 main frame；renderer 不能传入文件路径、运行命令、读取 token 或自行发请求。应用来自当前账号经服务端重新授权后的列表。
- 网络适配要求宿主提供已持有所有权的 `networkHost.prepare(imported) -> {installation,context,engineOptions?}`。当前 overlay 已接入 `createWindowsNetworkHost`：安装身份与密钥放在 `C:\Program Files\QPJoyNativeH2I-<deployment hash>`，目录限 SYSTEM/Administrators；接口名为 `qph-<deployment hash>`，不连接旧 MinCave pipe。v1 引擎生成配置与计算路由，v2 执行固定安装/卸载、NRPT 和状态命令。
- 只有真实 peer generation 已应用，且隧道、握手、目标路由、split DNS 和实际系统 DNS 探测均通过，才显示连接就绪。清理未确认时保留 lease 待释放状态，禁止新账号抢占。

正常断开或退出会卸载本部署隧道并清除本部署 NRPT。异常退出后，“清理上次连接”核对原进程已退出、目录归属、配置摘要和系统服务路径，再撤除本部署资源；不接管其他程序占用的 DNS 或同名服务。运行时每 10 秒重新核对账号授权和网络证据，每小时或租约到期前一小时通过 v1 enrollment 协议续租并核对主体/IP/密钥不变。撤权/令牌过期会尝试清理，清理失败仍显示待处理。

本机服务与 NRPT 清理未确认时禁止退出。若本机已清理，只有远端租约释放因服务器不可达而未确认，客户端会明确提示后允许退出；关闭成功不表示服务端租约已撤销。受保护目录中的安装身份与 WG 密钥会保留用于下一次连接，不保存密码或登录 token。

当前没有实际修改本机网络，也未做真实 Domestic 客户端联网验收。下一步需完成安装/断开/异常退出恢复、撤权和断线恢复的端到端验证。当前未实现自动重连、密码/token 持久化和常驻 macOS 特权 helper 安装。Windows 固定系统目录不适用于安装在其他系统盘的环境，暂时拒绝运行而不猜测路径。Linux 可启动开发界面和登录，但此客户端尚未实现 Linux 网络执行器。

## 主要接口

- `src/profile.mjs`: `importClientProfile`, `importClientProfileFiles`
- `src/client.mjs`: `createNativeH2iClient`（login / refreshAccess / devices / connect / disconnect / logout / close）
- `src/engine.mjs`: `checkedSnapshot`, `applyWithLauncherEngine`
- `src/transport.mjs`: `createPinnedFetch`, `installElectronProfileTrust`
- `src/electron.mjs`: `registerNativeH2iBridge`
- `src/connection-store.mjs`: 公开连接资料存储、选择和明确移除
- `src/diagnostics.mjs`: 分层状态、错误分类与证据有效期
- `src/application-sessions.mjs`: 清理 Connect 自有应用窗口和内存会话
- `src/windows-host.mjs`: `createWindowsNetworkHost`
- `src/macos-host.mjs`: `createMacNetworkHost`

可用 Node 运行 `scripts/smoke-electron.mjs <产物绝对路径> <截图目录绝对路径>`，通过生成的 Electron 验证真实 sandbox renderer、preload、IPC 和初始界面；这不等于真实服务器登录或联网验收。

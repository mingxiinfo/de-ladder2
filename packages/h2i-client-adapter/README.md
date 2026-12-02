# QP Tunnel Connect · Native H2I 客户端

状态：2026-12-03，已有独立客户端界面、导入、本地账号 SDK 登录、MinCave 应用/设备访问、Windows 管理员 GUI 的独立 WG/NRPT 执行器，以及 macOS 执行器。本轮统一开发、应用打包和分发打包入口；Windows 应用目录、ZIP 和独立 UI/IPC 启动实测通过。macOS 目前通过 Windows 上的命令、归属边界与状态 fixture 检查，真实 Mac 的应用包、签名和跨机联网尚待验收；没有安装常驻客户端 helper。当前说明见 [docs/49](../../docs/49.connect-development-and-packaging.md)。

本包默认从本仓 `architecture/mx-launcher/` 编译 `launcher-core`、`electron-core-wireguard` 和最小 `electron-launcher/wireguard` 公开模块，复用 enrollment、snapshot 与 WireGuard 契约；不启动旧版 `main-runtime.cjs`。Windows/macOS 网络操作继续由本包独立执行器控制。界面与品牌保持 QP Tunnel Connect。源码来自固定 prod 提交，各最小包的 `SOURCE.md` 记录来源和收窄范围；没有引入旧客户端主进程或多平台引擎二进制。

## 运行

clone 本仓即可开发和打包，不需要旧 v1 目录。使用 Node.js `22.12+`，从仓库根目录先安装当前平台依赖：

```sh
npm run setup:desktop
npm run connect:setup
```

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

Mac 的联网依赖：

```sh
brew install wireguard-tools wireguard-go bash
npm run connect:dev
```

首期还要求 macOS 自带可验证的 `/usr/bin/lockf`；启动时会检测，没有该系统工具则明确禁用联网，不回退为自制锁。不能假设所有旧版 macOS 都提供它。并发操作使用 [Apple lockf 的文件描述符模式](https://github.com/apple-oss-distributions/shell_cmds/blob/main/lockf/lockf.1)，锁文件始终保留，进程退出或崩溃由内核释放；隧道进程和状态 observer 不继承锁，因此不受 PID 复用或遗留锁目录影响。

工具只从 `/opt/homebrew/bin` 或 `/usr/local/bin` 对应的真实 Cellar 文件发现，并校验普通文件、执行位和非组/全局可写；不会从任意 PATH 执行。工具在用户明确连接授权后复制到本部署 root 目录并核对 SHA-256，后续变更拒绝静默覆盖。安装来源是本机受信任的 Homebrew 安装，不宣称执行了 Apple 官方签名认证；Homebrew Bash 的系统/已安装动态库仍需可信。官方资料：[Homebrew wireguard-tools](https://formulae.brew.sh/formula/wireguard-tools)、[wireguard-go](https://formulae.brew.sh/formula/wireguard-go)、[WireGuard Darwin wg-quick](https://git.zx2c4.com/wireguard-tools/tree/src/wg-quick/darwin.bash)。

导入 Internal 导出的公共连接资料、登录后点击“连接内网”。macOS 通过系统授权提示执行固定网络操作，密码不经过应用；私钥配置通过 stdin 传递，不放进进程参数或日志。连接建立后，root observer 每 2 秒只发布接口、公开 peer key 和握手时间；界面普通轮询不重复要求授权。断开和“清理上次连接”需要再次授权，取消授权会保留待清理状态。

Mac 的安装身份和 WG 密钥保存在 Electron 用户目录 `native-network/qph-<hash>/installation.json`，目录 0700、文件 0600；不保存账号密码、SDK token 或租约 capability。特权文件在 `/Library/Application Support/QPTunnelConnect/qph-<hash>`，隧道独立命名，DNS 只写 `/etc/resolver/<导入域名>`（实际路径 `/private/etc/resolver`）。已有同域/上下级 resolver 或重叠路由会阻止连接，不替换全局 DNS、默认路由或其他 VPN。恢复检查配置摘要、root 归属、真实接口公钥和 resolver 全文，拒绝删除被其他程序改过的资源。旧客户端进程还活着时不接管其锁。

Mac 验收需在独立机器实际完成：开发启动→`.app`/DMG/zip 构建与无源码环境运行→连接授权→握手/目标路由/系统 split DNS→访问授权应用→断开授权→resolver 与隧道消失；还需验证取消授权、异常退出后的显式清理，以及与现有 VPN 的冲突提示。新增打包入口不等于已有 Mac 制品、签名或联网验收。`engines:prepare` 的资源缓存不代替受信系统工具；Mihomo 仍为可选资源，不启用新代理功能。

```powershell
node --test packages/h2i-client-adapter/test/*.test.mjs
npm run connect:pack
```

运行结果中的 `QP Tunnel Connect.exe`。在 QP Tunnel Internal 导出 JSON 连接资料，通过客户端“导入连接资料”选择；核对入口和 CA 指纹后使用本地账号登录。初期管理操作不开放，管理员账号仍可正常读取授权应用。当前导入资料只保存在进程内存，重启需重新导入；密码、SDK token、lease capability 不向渲染进程返回或写盘。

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
- `src/windows-host.mjs`: `createWindowsNetworkHost`
- `src/macos-host.mjs`: `createMacNetworkHost`

可用 Node 运行 `scripts/smoke-electron.mjs <产物绝对路径> <截图目录绝对路径>`，通过生成的 Electron 验证真实 sandbox renderer、preload、IPC 和初始界面；这不等于真实服务器登录或联网验收。

# QP Tunnel Desktop

QP Tunnel v1.0 是内网穿透工具。主窗口导航为“连接设备 / 内网穿透 / 设置”，内网穿透下包含“部署公网入口、本机设备、发布服务、设备拓扑”。发布页与 Web 控制台共用安装向导、状态及 API；连接页保留独立的登录、网络和应用会话。Electron 不运行 Core/Identity，也不代替系统服务：随包 Node 在独立进程运行 Bootstrap；完成安装的后台由系统管理。

完整桌面包默认打开“连接设备”，发布后台在首次进入内网穿透或设置页面时启动。Windows 入口为 `QPTunnel.exe`；兼容命令 `QPTunnel.exe --qp-mode=connect` 和 `Connect.cmd` 也进入同一窗口中的“连接设备”页面。切页保留控制器、草稿、网络连接和已受理任务，不再启动第二个 Electron 应用。`connect:dev` 和轻量包也使用同一窗口，但不携带或自动下载 PostgreSQL/Core 发布组件；缺少发布能力时显示完整桌面版入口说明。

## 开发

从仓库根目录运行（Node.js 22.12+）：

```sh
npm run setup
npm run connect:prepare
npm run desktop:dev
```

仅访问其他设备时可省略 `setup`，运行 `connect:prepare` 后执行 `npm run connect:dev`。需要完整安装验证时，准备对应平台运行组件后改用：

```sh
npm run desktop:bundle
```

`desktop:dev` 使用当前源码；`desktop:bundle` 先生成当前源码快照，才能进行完整常驻安装。两条启动命令择一运行。Windows 可从普通终端启动，开始安装时弹窗请求权限；授权只用于本次安装后台。开发发布状态默认位于 `.state/launcher-desktop/<platform>-<arch>`，使用随机 loopback 端口；不接管已有控制台。若已有统一桌面实例，再次启动会显示原窗口并切到请求页面。独立验收使用新的 `--smoke-output`，不能仅更换发布状态目录便认为连接资料和单实例锁也已隔离。

窗口打开后终端继续运行是正常状态；从应用菜单退出才结束桌面。发布组件不可用时仍可进入连接页面。普通启动显示窗口；后台 Node 使用隐藏进程，不产生额外控制台窗口。

本包固定 Electron `45.5.0`，也允许 `--electron <绝对路径>` 或 `ELECTRON_EXECUTABLE` 指定经过验证的开发运行时；不会要求 v1 存在。Linux/macOS 可运行图形开发入口，但这不代表三系统安装矩阵已完成。Linux 无桌面环境继续使用 CLI/Web。

单独使用 Web 控制台时，先正常退出桌面，再运行包内 `StartWeb.cmd`。控制台令牌仅通过受管 Node IPC 传给发布视图，不交给导航壳或连接页，不写日志或 token 文件。已有未知实例只展示归属和地址，不复用它的令牌。

## 窗口、退出与任务

- 关闭窗口隐藏到托盘，安装、控制台和设备连接继续运行；点击托盘恢复。隐藏页面清空已显示密码和运维 Token，保留业务草稿。
- 菜单退出或 `Cmd/Ctrl+Q` 先核实两类控制器是否空闲。临时服务仍由控制台管理时先说明并确认停止，然后清理本次设备隧道/DNS和应用会话，最后请求后台通过最终任务检查并退出。
- 连接清理未确认或后台出现新任务时不强制退出，不删除资源所有权。后台拒绝退出后，连接页仍可重新验证授权和连接；切页不会触发退出清理。
- 已安装为系统服务的后台继续运行，不因窗口或控制台退出而停止。
- Electron 异常退出时 Node 不立即终止，而在已受理任务结束后收尾；若状态无法核实则保留进程。后台尚在收尾时，新实例会报告占用，不会强行接管或杀进程。

导航壳、发布页和连接页使用独立的 session 与 WebContentsView，全部启用 sandbox/contextIsolation、禁用 Node 和 webview。发布页只可请求自己的 loopback origin；连接页的窄 preload 桥仅接受其自身主 frame；导航桥只接受四个固定页面名。已保存管理地址和已应用公网 HTTP 服务的精确地址可交给系统浏览器，未知路径或端口拒绝打开，规则见 [docs/55](../../docs/55.qp-tunnel-1.0-users-and-release-quality.md)。旧 `qp-tunnel://connect` 请求只切换当前窗口页面，不注册系统 URL 协议。网页导出使用标准下载流程。

## 分发布局

```text
QPTunnel.exe / Electron runtime
resources/app/
  package.json                main: packages/launcher-desktop/electron/main.mjs
  runtime/node.exe
  runtime-bundle.json
  package-manifest.json
  packages/launcher-desktop/{src,electron,package.json}
  packages/h2i-client-adapter/{src,electron,ui,node_modules,package.json}
  packages/launcher-bootstrap/{src,ui,scripts/verify-runtime-bundle.mjs}
  packages/launcher-runtime/
  console/brand/qpjoy-icon.png
  payload/...
```

发布状态保留在用户应用数据目录下 `QPJoy/InternalDesktop`；连接资料与统一桌面单实例身份继续使用原来的 `QPJoy Connect`，不重命名、不搬迁，不复制密码或登录令牌。旧版窗口仍运行时应先正常退出；发布后台拒绝接管旧控制台的令牌。完整包启动校验运行包全部文件；Electron 不随服务代码复制到系统后台保护目录。桌面运行、后台生命周期、包内安装和公网链路分别验收。

Windows 完整包复用轻量包的受控 staging：当前源码和三个公共模块闭包逐文件校验后进入同包，拒绝使用旧桌面入口冒充统一窗口。轻量包显示名为 `QP Tunnel`，保留 `com.qpjoy.connect` 身份及旧 CLI；macOS 产出 `QP Tunnel.app`，Windows 产出 `QP Tunnel.exe`。两种包都不默认携带 tshark、限速和远程桌面工具。`desktop:bundle` 的开发主进程仍从源码运行，成品只加载包内模块。Windows 连接需官方 WireGuard；macOS 轻量包携带固定工具并检查系统锁能力，无需 Homebrew。网络连接仍需要系统授权，Mac 实机联通仍须单独验收。

## 验证

```sh
node --test packages/launcher-desktop/test/*.test.mjs
node packages/launcher-desktop/scripts/dev.mjs --electron /absolute/electron --smoke-output /absolute/evidence --no-show
```

smoke 使用隔离目录，检查统一导航、连接桥和关闭窗口后控制器仍存在，保存 `workspace.png`（仅壳）、`connection.png`（连接视图）及 `result.json`，再正常退出。视图截图时会短暂显示测试窗口；不执行网络安装。`scripts/smoke-workspace.mjs` 另验证真实 Node 后台、四页面切换、会话隔离、隐藏清密码、失败加载恢复和原生视图尺寸，保存独立 `publication.png`。壳截图不包含子 WebContentsView，不能将它的空白内容区误判为实际页面未加载。

安全边界参考 [Electron Security](https://www.electronjs.org/docs/latest/tutorial/security)、[Tray](https://www.electronjs.org/docs/latest/api/tray) 与 [app 生命周期](https://www.electronjs.org/docs/latest/api/app)。

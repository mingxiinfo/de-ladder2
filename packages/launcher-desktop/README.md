# QP Tunnel Desktop

Windows/macOS 图形入口与 Web 控制台共用一套安装向导、状态及 API。应用首次打开配置，之后由同一 UI 提供概览和高级设置。Electron 不运行 Core/Identity，也不代替系统服务：随包 Node 在独立进程运行 Bootstrap；完成安装的后台由系统管理。

统一桌面默认打开“发布本机服务”；菜单或侧栏的“连接其他设备”使用同一应用启动 Connect。Windows 统一包只有一个 `QPTunnel.exe`，也可运行 `QPTunnel.exe --qp-mode=connect` 或随包 `Connect.cmd`。两种窗口可同时使用，保留现有 Internal 与 Connect 的配置目录、单实例锁和独立渲染器权限，不复制已有账号或接管已有隧道。单独的 Connect 开发/分发入口继续兼容。

## 开发

从仓库根目录运行（Node.js 22.12+）：

```sh
npm run setup
npm run setup:desktop
npm run desktop:dev
npm run desktop:bundle
npm run connect:setup
npm run desktop:dev -- --qp-mode=connect
```

`desktop:dev` 使用当前源码；`desktop:bundle` 先生成当前源码快照，才能进行完整常驻安装。两条启动命令择一运行。Windows 可从普通终端启动，开始安装时弹窗请求权限；授权只用于本次安装后台。默认独立状态目录 `.state/launcher-desktop/<platform>-<arch>`、随机 loopback 端口；不接管既有 `18089` 或 `18099` 的控制台。若已有本桌面实例，再次运行只显示原窗口。要并行运行，用独立 `--state-dir`、数据目录和服务端口。

启动会依次显示组件校验、生成快照、后台就绪及窗口显示。窗口打开后终端继续运行是正常状态；从应用菜单退出才结束桌面。Windows 可见桌面启动不使用隐藏窗口标记，只有后台 Node 和显式 `--no-show` 测试保持隐藏。

本包固定 Electron `45.5.0`，也允许 `--electron <绝对路径>` 或 `ELECTRON_EXECUTABLE` 指定经过验证的开发运行时；不会要求 v1 存在。Linux/macOS 可运行图形开发入口，但这不代表三系统安装矩阵已完成。Linux 无桌面环境继续使用 CLI/Web。

菜单 **QP Tunnel → 在浏览器打开** 打开当前实例的同一控制台。令牌仅通过受管 Node IPC 传给 Electron，并仅交给该实例的本机网页；不写日志或 token 文件。已有未知实例只展示归属和地址，不复用它的令牌。

## 窗口、退出与任务

- 关闭窗口隐藏到托盘，安装与控制台继续运行；点击托盘恢复。
- 从菜单退出时先核实后台状态。安装/检查任务未结束时阻止退出；临时服务仍由控制台管理时先说明并确认停止。
- 已安装为系统服务的后台继续运行，不因窗口或控制台退出而停止。
- Electron 异常退出时 Node 不立即终止，而在已受理任务结束后收尾；若状态无法核实则保留进程。后台尚在收尾时，新实例会报告占用，不会强行接管或杀进程。

桌面渲染器启用 sandbox/contextIsolation，禁用 Node、webview、权限申请和外部资源请求；无需 preload 或通用 IPC 桥。仅允许本实例根页面导航；已保存的公网入口及管理地址、已应用且启用的公网 HTTP 服务精确地址可交给系统浏览器。未知路径/端口明确报错，H2I 地址提示通过 Connect 访问，规则见 [docs/55](../../docs/55.qp-tunnel-1.0-users-and-release-quality.md)。固定的 `qp-tunnel://connect` 新窗口请求只启动本应用 Connect 模式，不注册系统 URL 协议、不携带网页参数或本机令牌。网页导出使用标准下载流程。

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

正式包默认状态目录为用户应用数据目录下 `QPJoy/InternalDesktop`。每次启动在 Node 进程中校验运行包全部文件。Electron 本身在 outer 目录，不随服务代码复制到系统后台保护目录。桌面运行、窗口/后台生命周期、包内安装和公网链路分别验收，不能用桌面截图替代联网结果。

Windows 桌面打包器复用 Connect 的受控 staging：当前源码、三个公共模块闭包逐文件校验后进入同一个包，且拒绝用旧 Internal 桌面入口冒充统一包。Connect 成品入口在加载模块前校验完整运行包；默认不附带 tshark、限速和远程桌面工具。`desktop:bundle` 的开发主进程仍从源码运行，因此连接模式从本仓构建；正式桌面包只加载包内模块。Windows 连接仍需官方 WireGuard 与管理员网络权限，macOS 仍需现有受信工具链；单一安装入口不代表已取消操作系统权限要求。

## 验证

```sh
node --test packages/launcher-desktop/test/*.test.mjs
node packages/launcher-desktop/scripts/dev.mjs --electron /absolute/electron --smoke-output /absolute/evidence --no-show
```

smoke 仅启动隔离控制台，检查当前 QP Tunnel 页面、本机 API、渲染器沙箱及关闭窗口后后台仍运行，保存 `desktop.png` / `result.json`，再正常退出；不保存部署或执行网络安装。

省略 `--no-show` 可验证正常弹窗和默认 GPU 路径，必须得到 `firstShowVisible: true`。仅通过隐藏窗口 smoke 不能证明用户正常启动时窗口可见。

安全边界参考 [Electron Security](https://www.electronjs.org/docs/latest/tutorial/security)、[Tray](https://www.electronjs.org/docs/latest/api/tray) 与 [app 生命周期](https://www.electronjs.org/docs/latest/api/app)。

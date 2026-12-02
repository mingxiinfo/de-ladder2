# QP Tunnel 本机安装控制台

日期：2026-12-02。状态：Windows 原生运行与站点安装开发包。三步安装、SSH 密码与协议范围见 [docs/36](../../docs/36.simple-installation-and-site-protocols.md)，既有运行验收见 [docs/35](../../docs/35.native-runtime-and-site-installation.md)，P0/P1 全部平台要求见 [docs/33](../../docs/33.p0-p1-jump-access-task-breakdown.md)。

用户启动包后只经过三步：连接服务器、安装、连接。填写 Domestic 公网 IP/域名、SSH 登录信息和首次管理员密码即可；部署标识、本机系统、英文数据目录、证书、端口和网段自动填充，高级设置可修改。再次打开同一状态目录可恢复非密码草稿与进度，也可重新设置；重走向导保留高级参数和安装记录。部署配置在 `profile.json`，向导状态在 `setup.json`，详见 [docs/39](../../docs/39.setup-resume-and-installation-idempotency.md)。安装页展示后台自动执行的阶段、耗时、失败原因与重试入口。

新配置默认使用 SSH 密码，仍可选择密钥文件或本机 SSH 身份。首次连接只探测主机公钥，用户核对指纹并明确点击信任后才继续；主机密钥变更或撤销不会被自动接受。Windows 默认使用当前用户的 DPAPI 加密保存 SSH 密码，绑定服务器地址、端口、用户及部署标识，独立存放于 `ssh-credential.json`。可以取消保存或清除；明文不进入配置、任务记录、命令参数或环境变量，也不回填给页面。Linux/macOS 的系统凭据库尚未适配，仅临时使用。首次管理员登录密码为 8–128 位。完整约定见 [docs/40](../../docs/40.qp-tunnel-elevation-and-credentials.md)。

## 运行

```powershell
npm run setup
npm run dev
node packages/launcher-bootstrap/src/cli.mjs help
```

Windows、Linux、macOS 开发时使用相同 npm 命令，需要 Node.js 22.12+。`npm run setup` 安装源码运行依赖，首次克隆或依赖变化后执行；`npm run dev` 直接运行仓库中的 UI、API 和编排代码，并打开浏览器。默认端口为 `18099`，配置和任务保存在 `.state/launcher-dev/<platform>-<arch>`，与正式包隔离。改 UI/CSS 后刷新页面；改服务端源码后在启动终端按 Ctrl+C，再执行同一命令。不会监测文件变化并自动重放安装。

Windows 默认只读取 `dist/launcher-windows-delivery.json` 指向的已验证包，检查 ZIP 摘要、清单摘要及全部文件后，借用其 Core、PostgreSQL 等运行组件。没有组件时仍可开发配置与检查界面，但不能安装完整 Internal；有组件也不代表 Linux/macOS 原生服务安装已经实现。其他平台须显式提供同平台组件，不会选用 Windows 制品：

```sh
npm run dev -- --runtime-bundle /path/to/package/runtime-bundle.json
npm run dev -- --port 19099 --no-open
```

Windows PowerShell 传递额外参数时可使用 `npm.cmd run dev -- --port 19099 --no-open`，避免本机 `npm.ps1` 对 `--` 的处理影响参数转发。

打包后双击 `Start.cmd`，使用随包 Node，不要求用户安装 npm。控制台仅监听 `127.0.0.1`，启动链接的随机令牌保护 API。`--state-dir` 指定配置/任务目录；`--runtime-bundle` 只由可信启动命令指定运行制品清单，HTTP 不接收可执行文件路径。

更新包时先在旧 `Start.cmd` 窗口按 Ctrl+C，再启动新完整 Internal 包。旧 `launcher-bootstrap-win32-*` 是不含运行组件的早期预览包；仅刷新它的网页不会升级。相同用户下，新包继续使用 `%LOCALAPPDATA%\QPJoy\LauncherBootstrap` 的已保存配置，不需要删除旧数据。

`/api/install` 编排本机预检、SSH 预检、本机准备、站点网络和常驻服务安装，后台任务持续执行，页面刷新不会触发重复安装。失败会保留当前阶段及检查结果，用户处理后显式重试；任务中断不会自动重放。完整 Windows 运行包支持从普通终端启动：点击安装时申请当前账号的 UAC 授权，后续复用同一次运行的管理员安装进程，取消授权不提交安装。常驻系统服务与站点网络仍要求合格保护目录。安装完成表示后台服务已就绪，外部 H2I 访问仍需客户端验收。单独检查与本机启停保留在折叠的维护工具中。

状态和任务持久化，revision 防止旧窗口覆盖；requestId 防止重复执行。进程中断后任务标为 interrupted，不自动重放。初始密码单独传递，不进入 profile/任务日志，持久化用户后删除首次密码文件。端口或既有服务冲突会阻止操作，不自动停用未知服务。

安装页和高级设置可“查看日志”或“导出诊断”，安装中也可使用。安装日志保存阶段时间与公开错误；运行日志只读固定文件尾部。导出为脱敏 JSON，排除配置、环境变量、密码库、私钥与客户端连接资料，不自动上传。复用已有管理员会话读取受保护记录，未授权时明确标记不可读，不为导出弹 UAC。接口为认证的 `GET /api/diagnostics` 与 `/api/diagnostics/export`，不接受路径或命令参数，详见 [docs/41](../../docs/41.installation-logs-and-diagnostics.md)。

## 开发与打包

```powershell
npm test
npm run verify:package
npm run dev:bundle
node packages/launcher-bootstrap/scripts/fetch-windows-runtime.mjs
npm run core:build
npm run engines:prepare -- --platform win32 --arch x64
npm run build:windows -- --core-dir <独立Core目录> --postgres-dir <PostgreSQL目录>
```

`npm run dev` 用当前源码开发界面及本机临时运行服务，默认不开放完整常驻安装。要验证包含最新后台代码的完整安装，使用 `npm run dev:bundle`：它先核对运行组件基线，在 `.state/launcher-dev/bundles/` 创建独立目录，将当前 bootstrap、runtime、依赖、UI 和公共样式复制进去，重新生成完整性清单，再从该快照启动 UI、API 和后台编排。这个步骤不生成 ZIP，也不会安装网络驱动或系统服务；具体安装仍由控制台的明确操作触发。可用 `npm run dev:bundle -- --runtime-bundle <同平台清单.json>` 指定组件基线。

开发快照是创建时的后台代码。改动后台源码后重新执行 `dev:bundle`，才能把新代码带入下一次安装；只运行 `dev` 或刷新网页不会替换 Program Files 等保护目录里正在运行的服务。已有系统服务保持原版本，遇到内容不同的安装目录会阻止覆盖，不通过开发命令静默升级。常驻服务升级和真实公网 H2I 验收仍须单独完成。

`verify:package` 只读校验，不启动服务；也接受 `-- --runtime-bundle <清单.json>`。它证明文件与清单一致，不证明系统服务安装、远端部署或公网连通。`build:windows` 需要已经校验的 Core 和 PostgreSQL，自动准备本平台 WireGuard；有完整缓存时可加 `--engine-offline`。`--v1-root` 仅作为可选的旧资源只读导入来源。

Core 默认构建本仓 `architecture/mx-launcher` 的统一源码，使用固定依赖和来源摘要，不要求外部 v1 仓库；独立包包含 Node、Core/Identity、PostgreSQL、CoreDNS、WireGuard、OpenVPN 官方 MSI、WinSW 和许可证。运行组件来源见 `inventory/launcher-runtime-artifacts.json`，分平台引擎来源见 `inventory/client-engine-artifacts.json`。源码仓库不提交这些二进制。输出为 `dist/launcher-internal-win32-x64-*/`、ZIP 和 SHA256。开发包尚未签名。统一策略见 [docs/47](../../docs/47.main-prod-integration.md)。

首条实现路线为 Windows native + Debian/Ubuntu Domestic、IPv4 或域名、部署专属 CA、managed PG 与 Internal 本机服务。连接协议指 Internal ↔ Domestic 回传，可按安装包实际能力选择 WireGuard 或 OpenVPN；外部 MinCave/H2I 客户端仍使用 WireGuard。OpenVPN 的制品和执行能力未就绪时，界面不开放该选项。Linux/macOS Internal 和 Docker 配置契约已有，对应分发与实机矩阵仍需完成。LAN 转发、域名迁移和证书续期不能仅凭 profile 可保存推断已经实现。

Windows 数据与最终程序运行目录须使用英文路径（ASCII，允许空格），建议 `C:\ProgramData\QPJoyLauncher-lab`。随包 PostgreSQL 在当前 Windows 编码环境下不支持中文运行路径；配置校验会提前拒绝。ZIP 解压目录可以包含中文，准备时会把数据库制品复制到所选英文目录。

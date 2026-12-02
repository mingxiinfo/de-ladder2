# Connect 使用的 WireGuard wrapper

来源：prod `80c3a6b65e48c10eb29d284d477c2f5d32c77dd9`，原路径不变；上游 L1 `1d9555e8`。仅迁入 `src/wireguard.ts`、`src/windows-command.ts`，源码字节保持原样。package/tsconfig 收窄到此公开模块。Connect 的 Windows 执行器仅调用其中只读路由探测，安装/停止/NRPT 继续由本仓独立执行器控制。未迁入 Electron 主进程、更新器、订阅或其他 Launcher 模块。构建：仓库根目录 `npm run connect:build`。

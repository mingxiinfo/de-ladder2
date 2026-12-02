# Connect WireGuard 源码

来源：prod `80c3a6b65e48c10eb29d284d477c2f5d32c77dd9`，原路径不变；上游 L1 `1d9555e8`。只迁入 `src/index.ts` 和 README；源码字节保持原样。独立 tsconfig 展开原共享配置。package 设为 private 并移除发布、旧脚本和 optional workspace 引擎依赖；构建工具由 Connect 的固定 lock 管理。未迁入任何引擎二进制，现有原生执行器仍核验系统安装的 WireGuard。构建：仓库根目录 `npm run connect:build`。

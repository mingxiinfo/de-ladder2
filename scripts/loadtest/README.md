# 手动 HTTP 验收工具

从 prod `80c3a6b` 的 k6 固定到达速率工具迁入。主线不保留现场 inventory 默认目标，也不默认发出 1000 QPS；必须显式提供 `TARGET`、`RATE`、`DURATION`。只在明确的测试服务上手动执行，例如已自行启动的本机服务：

```sh
k6 run -e TARGET=http://127.0.0.1:18080/healthz -e RATE=1 -e DURATION=10s scripts/loadtest/http.js
```

工具保持 TLS 校验且不跟随重定向。日常 `check` 只运行配置测试，不启动 k6、不发送负载。本轮迁入只做离线验证；HTTP 指标不代表 VPN、数据库或集群高可用验收。

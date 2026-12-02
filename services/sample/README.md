# 可选集群验收样板

来源：prod `80c3a6b` 的 `services/sample/deploy/`，主线整合时将默认 HTTPRoute 改为仅绑定 `internal` Gateway。保留 Deployment、Service、PDB、HPA、探活和非 root 容器配置。没有现场机器地址、Secret 或自动部署动作。

离线检查：

```sh
kubectl kustomize services/sample/deploy/k8s/overlays/production
```

该模板供后续 Kubernetes 后端验收，不参与 QP Tunnel 原生安装，不证明已有高可用。两副本和 PDB/HPA 不能替代数据库、控制面或 VPN 的故障恢复。`internal` 是集群 Gateway 名称；H2I 授权仍须由统一的网络入口执行。

# PVE Flow Control 真实执行候选版

目标环境为 Proxmox VE 9.2.2、Linux Bridge、QEMU。模拟模式仍是默认安装方式。真实执行已经接入 PVE 网页，但本候选版本还需要 Linux 内核数据路径测试和 PVE 9.2.2 实机验收。先部署到隔离测试节点。

## 执行行为

- 所有真实目标由 root 管理的白名单选定。每项同时指定 VMID、网卡编号和网桥。系统核对本机正在使用的 TAP、ifindex 和桥接关系。拒绝未知拓扑、Open vSwitch 及已有 PVE 原生 rate 的目标。
- 虚拟机上行对应宿主机 TAP 的 ingress，下行对应 egress。只有非零限速才经过单独的 IFB/TBF 队列。冲突或核验失败会触发全局旁路，并尝试清除本程序拥有的跳转和 IFB。
- 流控服务和限速授权重启后均需人工开启。真实和模拟配置分别保存。真实模式首次启动时规则为空，须先为白名单网卡添加计划或保存一键预设，以免把模拟设置应用到宿主机。
- 旧 CTC 与这个候选版不能同时管理同一张网卡。检测到已有相同方向的过滤器时，候选版拒绝启用该配置。

## 仅在隔离测试节点启用

在 PVE Shell 中安装本候选分支：

```bash
(
  set -e
  tmp=$(mktemp -d)
  curl -fL --retry 2 -o "$tmp/source.tar.gz" "https://codeload.github.com/xuwenju2019-ui/pve-rate-manager/tar.gz/refs/heads/pve-flow-control/real-9.2"
  tar -xzf "$tmp/source.tar.gz" -C "$tmp" --strip-components=1
  cd "$tmp/independent/pve-flow-control"
  bash install-pve.sh --check
  bash install-pve.sh
)
```

安装完成后，以 root 编辑 `/etc/pve-flow-control/targets.json`。先运行 `/usr/bin/node /opt/pve-flow-control-dev/pve/inventory.mjs` 核对真实网卡。以下只是文件结构示例，请填写测试节点上的实际值：

```json
[
  {"key":"100/net1","bridge":"vmbr1"}
]
```

确认测试节点安装了 `iproute2`，并支持 `ifb`、`clsact`、`matchall`、`mirred`、`tbf`。在测试节点写入独立的 systemd 配置后，由 PVE 页面手动启动：

```bash
systemctl stop pve-flow-control-dev
install -D -m 0644 /opt/pve-flow-control-dev/real/pve-flow-control-real.conf \
  /etc/systemd/system/pve-flow-control-dev.service.d/real.conf
systemctl daemon-reload
```

测试时先只选择一台非关键虚拟机。分别测原生不限速、上行 40 Mbps、下行独立限速、临时覆盖、冲突拒绝、停用及紧急旁路。还需在测试环境验证虚拟机重启、服务异常终止和宿主机重启后，没有残留指向 IFB 的跳转，且不会自行启用限速。性能验收记录应包含实际吞吐、重传、丢包、延迟和 CPU。

回退前先执行 `systemctl stop pve-flow-control-dev`。如果服务日志报告清理失败，保留 real.conf 和运行时清理记录，先核查需要清理的条目：

```bash
journalctl -u pve-flow-control-dev --no-pager -n 100
```

确认清理成功后，再删除测试节点上创建的 `real.conf` 并执行 `systemctl daemon-reload`。保留真实与模拟配置供核对。

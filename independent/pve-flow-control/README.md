# PVE Flow Control

这是独立的 PCDN 网卡流控程序，与仓库根目录的 CTC 安装包分别维护。当前版本为 **0.1.0 模拟开发版**。本地服务会计算规则和保存配置，界面中的设备与流量使用模拟数据。真实 PVE 发现、Linux 流控执行和实机验收尚未接入。

## 启动

需要 Node.js 20 或以上，无第三方程序包依赖。

```bash
cd independent/pve-flow-control
npm start
```

浏览器打开 `http://127.0.0.1:8787`。服务只监听本机，按 Ctrl+C 退出。可用 `PFC_PORT` 修改端口，用 `PFC_STATE` 指定配置文件路径。默认配置文件为 `data/config.json`。

## PVE Shell 安装（模拟开发版）

在 PVE 宿主机的 Shell 以 root 执行。需要 `curl`、`tar` 和系统安装的 Node.js 20 或更新版本（`/usr/bin/node`）。使用固定提交的源码包，无需安装 Git。下载或检查失败时，下方命令会停止。

```bash
(
  set -e
  tmp=$(mktemp -d)
  commit=5e5faa889c050424b521f88b6eb5e86c5a107b31
  curl -fL --retry 2 -o "$tmp/source.tar.gz" \
    "https://codeload.github.com/xuwenju2019-ui/pve-rate-manager/tar.gz/$commit"
  project="pve-rate-manager-$commit/independent/pve-flow-control"
  tar -xzf "$tmp/source.tar.gz" -C "$tmp" "$project"
  cd "$tmp/$project"
  bash install-pve.sh --check
  bash install-pve.sh
)
```

安装完成后，手动启动服务并查看状态：

```bash
systemctl start pve-flow-control-dev
systemctl status pve-flow-control-dev --no-pager
```

服务仅在宿主机本地监听 8787。若从电脑访问，在电脑的终端建立 SSH 转发，然后打开浏览器中的 `http://127.0.0.1:8787`：

```bash
ssh -N -L 127.0.0.1:8787:127.0.0.1:8787 root@PVE_IP
```

将命令中的 `PVE_IP` 替换为宿主机的 IP。进入控制台后，点击「手动启动流控」才会模拟运行。PVE 重启后，先在 Shell 手动启动服务，再在控制台手动启动流控。

停止服务使用 `systemctl stop pve-flow-control-dev`，日志使用 `journalctl -u pve-flow-control-dev`。服务配置保存于 `/var/lib/pve-flow-control-dev/config.json`。

## 限速规则

- 模拟虚拟机使用 VMID 与网卡编号分别保存配置。
- 默认北京时间 00:10–16:45 上行 40 Mbps，其余时段不限速，下行不限速。
- 同一张网卡的一键预设优先于定时规则。手动解除覆盖后恢复当时的定时策略。
- 一键预设与定时规则中的 0 表示该方向不限速。
- 服务重启后保持关闭，保留预设和定时配置。模拟 PVE 重启同样清除覆盖并等待人工启动。

运行 `npm test` 验证规则边界、网卡隔离及安全优先级。

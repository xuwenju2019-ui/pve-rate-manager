# PVE Flow Control

这是独立的 PCDN 网卡流控程序，与仓库根目录的 CTC 安装包分别维护。当前版本为 **0.1.0 模拟开发版**。本地服务会计算规则和保存配置，界面中的设备与流量使用模拟数据。真实执行候选版使用单独配置，默认安装仍运行模拟模式。

## 启动

需要 Node.js 20 或以上，无第三方程序包依赖。

```bash
cd independent/pve-flow-control
npm start
```

浏览器打开 `http://127.0.0.1:8787`。服务只监听本机，按 Ctrl+C 退出。可用 `PFC_PORT` 修改端口，用 `PFC_STATE` 指定配置文件路径。默认配置文件为 `data/config.json`。

## 从 PVE 界面安装并打开（模拟开发版）

在 PVE 宿主机的 Shell 以 root 执行。需要系统安装的 `curl`、`tar` 和 Node.js 20 或以上（`/usr/bin/node`）。安装程序会更新当前节点的 PVE 管理文件并重启 `pvedaemon` 与 `pveproxy`，PVE 网页连接会短暂断开。请在适合中断管理连接时操作。

```bash
(
  set -e
  tmp=$(mktemp -d)
  curl -fL --retry 2 -o "$tmp/source.tar.gz" \
    "https://codeload.github.com/xuwenju2019-ui/pve-rate-manager/tar.gz/refs/heads/pve-flow-control/independent"
  tar -xzf "$tmp/source.tar.gz" -C "$tmp" --strip-components=1
  cd "$tmp/independent/pve-flow-control"
  bash install-pve.sh --check
  bash install-pve.sh
)
```

原 PVE 网页恢复后，以 `root@pam` 登录并按 Ctrl+F5。点击右上角账号旁的 **「流控限速」**，弹窗内点击 **「手动启动流控」** 即可开始模拟。PVE 重启后流控回到关闭状态，仍从页面手动启动。

PVE 版通过本机 Unix 套接字连接模拟服务。服务安装后不会开机自启，也不监听 TCP 端口。PVE Web 接口只接受 `root@pam` 的会话访问，写入操作沿用 PVE 的 CSRF 防护。配置保存于 `/var/lib/pve-flow-control-dev/config.json`。

### 完整卸载模拟版

从本目录以 root 执行 `bash uninstall-pve.sh`。命令移除服务、PVE 入口和程序文件，保留 `/var/lib/pve-flow-control-dev` 配置及 `/var/lib/pve-flow-control-dev-integration` 集成备份。移除菜单时 PVE 管理连接会短暂断开。

## 真实 PVE 接入开发

本分支新增只读识别工具。在 PVE Shell 中运行 `/usr/bin/node pve/inventory.mjs`，它读取本节点 QEMU 配置和 Linux 实时网卡信息，输出 VMID、网卡、网桥、TAP 接口和映射状态。它识别 Linux bridge 直连及 PVE 防火墙网桥，拒绝把离线、拓扑不匹配或已经配置 PVE 原生 rate 的接口标记为已映射。真实执行候选版使用这一识别结果。启用条件和验收范围见 [真实执行候选版](./real/README.md)。

## 限速规则

- 模拟虚拟机使用 VMID 与网卡编号分别保存配置。
- 默认北京时间 00:10–16:45 上行 40 Mbps，其余时段不限速，下行不限速。
- 同一张网卡的一键预设优先于定时规则。手动解除覆盖后恢复当时的定时策略。
- 一键预设与定时规则中的 0 表示该方向不限速。
- 服务重启后保持关闭，保留预设和定时配置。模拟 PVE 重启同样清除覆盖并等待人工启动。

运行 `npm test` 验证规则边界、网卡隔离及安全优先级。

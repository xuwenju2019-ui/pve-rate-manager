# PVE ClockRate 0.1.4

修复 tc 顶层 rate 兼容性。开启、停止和关闭弹窗后刷新当前 PVE 原生硬件列表。root@pam 正在查看硬件时每 30 秒重读一次，切回标签页也刷新。计划命中后实际写入 netN 的 rate，恢复后显示原值。另有 PVE 当前 Rate 列。0.1.2 用户请先停止并恢复全部，在宿主机以 root 执行 bash fix-014.sh，强制刷新后再启动。无需先打 0.1.3 补丁。

0.1.2 增加宿主机当日时间轴。拖动仅查看规则计划，不修改调度或网卡。

0.1.1 允许保留服务未运行的旧版命令，启动和执行规则时检查服务冲突。识别内核默认的 fq_codel 根队列。请始终保持其他限速服务关闭。

此目录是独立项目。请使用本目录的 setup.py，仓库根目录的 CTC 安装包属于另一个项目。仅面向单节点 PVE 9.2.x、QEMU 和标准 Linux Bridge，按宿主机时间设置网卡双向原生 rate。尚未在 PVE 实机安装或测量开销。请先在非生产节点验收，保留带外控制台或 SSH 以便恢复。不要与 CTC、NetLimit、SDN 自定义流控、其他 tc 管理器同时接管网卡。不要在唯一的管理网络路径上试用。

## 安装

下载此分支并进入 clockrate 子目录，或把单独的 ZIP 解压后进入 clockrate。请在可信目录以 root 操作。

```bash
python3 -I setup.py check
```

预检会检查节点版本、依赖、部分已知冲突工具、PVE 入口布局、Perl 模块加载和 systemd 单元。它不写入系统配置。通过后在维护窗口执行

```bash
python3 -I setup.py install
```

安装和卸载会备份并修改 /usr/share/perl5/PVE/API2.pm 和 /usr/share/pve-manager/index.html.tpl，添加 root@pam 专用 POST 接口与 JS 引用，重启 pvedaemon 和 pveproxy。网页连接会短暂中断。这个扩展点未经厂商支持。安装报错时脚本尝试回退，若发生断电等中断，请检查 /var/lib/pve-clockrate/backup-*。升级 PVE 前请先停止并卸载，升级可能覆盖这些入口。保留此版安装目录以便卸载。

## 使用与验收

1. 用 root@pam 登录，Ctrl+F5 刷新，点击右上角「网卡限速」。默认关闭。先记录测试 VM 的原始网卡配置。
2. 添加测试网卡，选择今天，设置从当前时间到几分钟后的规则，填写 3 MB/s。点击「开启调度」，立即匹配当前时段。长期示例可设每天 00:00 至 08:00。结束分钟不包含在内，跨日按起始日选择星期。
3. 使用「刷新」查看接管清单和日志。以 VM 100 的 net0 为例，核验 `qm config 100 --current 1`、`tc class show dev tap100i0` 和 `tc filter show dev tap100i0 parent ffff:`。实测两个方向的流量。PVE 使用 1024² 字节为单位，3 对应约 25.17 Mbit/s，允许短时突发。
4. 观察到期恢复、再次开启及「停止并恢复全部」。确认原先无 rate 的恢复为无 rate，已有值恢复原值，其他参数不变。调整规则须先停用。导出 JSON 只包含规则。
5. 在测试节点限速中重启，检查调度关闭、旧值已恢复。应单独观察 VM 自启动次序、服务日志与实际吞吐。任何异常先停止并检查恢复记录。

## 故障处置和卸载

```bash
pve-clockrate status
pve-clockrate stop
journalctl -u 'pve-clockrate*' -n 80
cat /var/lib/pve-clockrate/events
# 确认恢复成功再卸载
python3 -I setup.py uninstall
```

若命令找不到，使用 /usr/local/sbin/pve-clockrate。CLI 的 start 会启用本次开机的调度。stop 会立即尝试恢复。卸载保留规则、日志、原始文件备份。不要手动删除 restore.json。若锁定、待生效配置、网卡身份变化或流控异常导致恢复失败，先核对记录中的 MAC、原始 raw 和当前配置。排除故障后再运行 stop。不要对不同 MAC 直接套用旧配置。

## 行为边界

- 开关在 /run，业务 timer 仅手动启动。开机恢复服务排在 pve-guests 前，不能保证节点异常时 VM 一定等到成功恢复。独立 guard 每两分钟检查有恢复记录的状态，调度心跳超过 150 秒或写入中断时尝试恢复。它和主任务共用恢复代码，无法抵御所有程序错误或磁盘损坏。
- 每分钟检查一次，启用时立即应用。只对命中或待恢复的网卡调用 PVE 命令，不采集流量。大量 VM 时查询成本和延迟会上升。任一目标失败会停止整组并尝试恢复。运行中使用 tc 检查 HTB 和入口 police，关机 VM 只改配置。无法识别的 tc 输出会触发保护。并不保证识别全部第三方策略。
- 按 VMID、网卡编号和 MAC 绑定。写入使用 digest 防止并发覆盖。发现人工修改为不同速率时保留此值。手工设置为同一数值无法区分。恢复记录在写入前落盘。编辑前一版规则保存在 rules.bak。
- 本地测试命令为 python3 test_rate.py。测试使用模拟 PVE 和 tc 数据，不覆盖真实网络、Web 登录、systemd 或安装后服务可用性。

参考 [PVE 网络实现](https://github.com/proxmox/pve-common/blob/master/src/PVE/Network.pm)、[QEMU Server](https://github.com/proxmox/qemu-server/blob/master/src/PVE/QemuServer.pm) 和 [PVE 管理界面](https://github.com/proxmox/pve-manager/blob/master/www/manager6/Workspace.js)。

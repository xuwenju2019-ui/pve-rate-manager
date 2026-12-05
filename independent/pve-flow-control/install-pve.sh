#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf '%s\n' '用法：bash install-pve.sh [--check]' '默认安装模拟开发版，安装后等待手动启动。'
}
fail() { printf 'PVE Flow Control: %s\n' "$*" >&2; exit 1; }

case "${1:-}" in
  '') action=install ;;
  --check) action=check ;;
  -h|--help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac
[[ $# -le 1 ]] || { usage >&2; exit 2; }

source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
name=pve-flow-control-dev
app_dir="/opt/$name"
unit="$name.service"
unit_file="/etc/systemd/system/$unit"
files=(server.mjs policy.mjs pve/inventory.mjs real/tc-driver.mjs real/controller.mjs real/runtime.mjs real/telemetry.mjs real/cleanup.mjs real/pve-flow-control-real.conf public/index.html public/app.js public/style.css pve/integrate.py pve/pve-hook.js pve/FlowControlDev.pm)
for file in "${files[@]}"; do
  [[ -f "$source_dir/$file" ]] || fail "缺少 $file。请从完整项目目录执行。"
done

[[ $(uname -s) == Linux ]] || fail '请在 PVE Shell 中执行。'
command -v pveversion >/dev/null || fail '未检测到 Proxmox VE。'
[[ -d /run/systemd/system ]] && command -v systemctl >/dev/null || fail '未检测到运行中的 systemd。'
[[ -x /usr/bin/python3 && -x /usr/bin/perl ]] || fail '需要系统自带的 Python 3 和 Perl。'
[[ -x /usr/bin/node ]] || fail '需要系统安装的 Node.js 20 或更新版本（/usr/bin/node）。'
/usr/bin/node -e 'if (+process.versions.node.split(".")[0] < 20) process.exit(1)' ||
  fail 'Node.js 版本过低，需要 20 或更新版本。'
for file in server.mjs policy.mjs public/app.js; do
  /usr/bin/node --check "$source_dir/$file"
done
/usr/bin/python3 "$source_dir/pve/integrate.py" check "$source_dir/pve/pve-hook.js"
if [[ "$action" == check ]]; then
  printf '%s\n' '检查通过。安装后服务等待手动启动。'
  exit 0
fi

[[ $EUID -eq 0 ]] || fail '请在 PVE Shell 中以 root 安装。'
if [[ -f "$unit_file" ]]; then
  systemctl stop "$unit"
fi
for file in "${files[@]}"; do
  install -D -m 0644 -- "$source_dir/$file" "$app_dir/$file"
done

for asset in index.html app.js style.css; do
  install -D -m 0644 -- "$source_dir/public/$asset" "/usr/share/pve-manager/js/$name/$asset"
done
install -D -m 0644 -- "$source_dir/pve/FlowControlDev.pm" /usr/share/perl5/PVE/API2/FlowControlDev.pm

unit_tmp="$(mktemp)"

trap 'rm -f -- "$unit_tmp"' EXIT
cat > "$unit_tmp" <<'UNIT'
[Unit]
Description=PVE Flow Control (simulation development build)

[Service]
Type=simple
DynamicUser=yes
StateDirectory=pve-flow-control-dev
StateDirectoryMode=0700
RuntimeDirectory=pve-flow-control-dev
RuntimeDirectoryMode=0700
Environment=PFC_SOCKET=/run/pve-flow-control-dev/api.sock
Environment=PFC_STATE=/var/lib/pve-flow-control-dev/config.json
ExecStart=/usr/bin/node /opt/pve-flow-control-dev/server.mjs
Restart=no
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
UNIT
install -m 0644 -- "$unit_tmp" "$unit_file"

systemctl daemon-reload
/usr/bin/python3 "$app_dir/pve/integrate.py" install "$app_dir/pve/pve-hook.js"
printf '%s\n' '安装完成。刷新 PVE 页面，点击顶部「流控限速」，再点击「手动启动流控」。'

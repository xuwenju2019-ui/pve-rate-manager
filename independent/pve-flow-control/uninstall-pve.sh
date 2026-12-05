#!/usr/bin/env bash
set -euo pipefail

[[ $(uname -s) == Linux && $EUID -eq 0 ]] || {
    printf '%s\n' '请在 PVE Shell 中以 root 执行。' >&2
    exit 1
}

name=pve-flow-control-dev
app="/opt/$name"
assets="/usr/share/pve-manager/js/$name"
module=/usr/share/perl5/PVE/API2/FlowControlDev.pm
unit="/etc/systemd/system/$name.service"

if [[ -e "$unit" ]]; then
    grep -Fxq 'Description=PVE Flow Control (simulation development build)' "$unit" || {
        printf '%s\n' '发现同名的其他服务，卸载中止。' >&2
        exit 1
    }
    systemctl stop "$name.service"
fi

if [[ -f "$app/pve/integrate.py" && -f "$app/pve/pve-hook.js" ]]; then
    /usr/bin/python3 "$app/pve/integrate.py" remove "$app/pve/pve-hook.js"
else
    for file in /usr/share/perl5/PVE/API2.pm /usr/share/pve-manager/js/pvemanagerlib.js /usr/share/pve-manager/index.html.tpl; do
        [[ ! -f "$file" ]] || if grep -Eq 'PFC-DEV-BEGIN|PFC-DEV-END|pfc-dev-entry=' "$file"; then
            printf '%s\n' 'PVE 入口仍存在，但原卸载模块缺失，未删除程序文件。' >&2
            exit 1
        fi
    done
fi

rm -f -- "$unit" "$module" \
    "$assets/index.html" "$assets/app.js" "$assets/style.css" \
    "$app/server.mjs" "$app/policy.mjs" \
    "$app/public/index.html" "$app/public/app.js" "$app/public/style.css" \
    "$app/pve/integrate.py" "$app/pve/pve-hook.js" "$app/pve/FlowControlDev.pm"
for dir in "$assets" "$app/public" "$app/pve" "$app"; do
    if [[ -d "$dir" ]]; then rmdir -- "$dir" 2>/dev/null || true; fi
done
systemctl daemon-reload
printf '%s\n' '已卸载 PVE Flow Control 模拟版。配置和备份仍保留。'

#!/usr/bin/env python3
"""Install a reversible PVE menu and authenticated API for the simulator."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

API = Path('/usr/share/perl5/PVE/API2.pm')
JS = Path('/usr/share/pve-manager/js/pvemanagerlib.js')
PAGE = Path('/usr/share/pve-manager/index.html.tpl')
BACKUPS = Path('/var/lib/pve-flow-control-dev-integration')
SYSTEMCTL = '/usr/bin/systemctl'


def remove_block(content, begin, end):
    if begin not in content and end not in content:
        return content
    if content.count(begin) != 1 or content.count(end) != 1:
        raise ValueError('Incomplete or duplicate Flow Control markers')
    first, last = content.index(begin), content.index(end)
    if last < first:
        raise ValueError('Flow Control markers are out of order')
    return content[:first] + content[last + len(end):]


def plan(original, hook, remove):
    a, b = b'\n# PFC-DEV-BEGIN\n', b'# PFC-DEV-END\n'
    c, d = b'\n/* PFC-DEV-BEGIN */\n', b'/* PFC-DEV-END */\n'
    module = remove_block(original[API], a, b)
    script = remove_block(original[JS], c, d)
    template = re.sub(rb'pfc-dev-entry=[a-f0-9]{12}&', b'', original[PAGE])
    if not remove:
        js_url = b'/pve2/js/pvemanagerlib.js?'
        if b'package PVE::API2;' not in module or b'PVE.StdWorkspace' not in script or template.count(js_url) != 1:
            raise ValueError('Unrecognized PVE management files')
        return {
            API: module + a + b"require PVE::API2::FlowControlDev;\n"
                 b"PVE::API2->register_method({ subclass => 'PVE::API2::FlowControlDev', path => 'flow-control-dev' });\n1;\n" + b,
            JS: script + c + hook + b'\n' + d,
            PAGE: template.replace(js_url, js_url + b'pfc-dev-entry=' + hashlib.sha256(hook).hexdigest()[:12].encode() + b'&', 1),
        }
    return {API: module, JS: script, PAGE: template}


def write(path, contents):
    old_stat = path.stat()
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.pfc-dev-', delete=False) as temp:
        name = Path(temp.name)
        try:
            temp.write(contents)
            temp.flush()
            os.fsync(temp.fileno())
            os.fchown(temp.fileno(), old_stat.st_uid, old_stat.st_gid)
            os.fchmod(temp.fileno(), old_stat.st_mode & 0o777)
            os.replace(name, path)
        finally:
            name.unlink(missing_ok=True)


def restart():
    services = ['pvedaemon.service', 'pveproxy.service']
    subprocess.run([SYSTEMCTL, 'restart', *services], check=True)
    for service in services:
        subprocess.run([SYSTEMCTL, 'is-active', '--quiet', service], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['check', 'install', 'remove'])
    parser.add_argument('hook', type=Path)
    args = parser.parse_args()
    original = {file: file.read_bytes() for file in (API, JS, PAGE)}
    target = plan(original, args.hook.read_bytes(), args.action == 'remove')
    if args.action == 'check':
        return
    changed = [file for file in target if target[file] != original[file]]
    if not changed:
        return
    BACKUPS.mkdir(mode=0o700, parents=True, exist_ok=True)
    backup = Path(tempfile.mkdtemp(prefix='before-', dir=BACKUPS))
    print(f'PVE 管理文件备份：{backup}', flush=True)
    for file in changed:
        shutil.copy2(file, backup / file.name)
    reloading = False
    try:
        for file in changed:
            write(file, target[file])
        subprocess.run(['/usr/bin/perl', '-c', str(API)], check=True)
        if args.action == 'install':
            subprocess.run(['/usr/bin/perl', '-MPVE::API2', '-e',
                'PVE::JSONSchema::validate_method_info($_) for @{PVE::API2::FlowControlDev->method_attributes()};'], check=True)
        print('正在重新载入 PVE 管理界面，网页连接可能短暂断开。', flush=True)
        reloading = True
        restart()
    except BaseException:
        for file in changed:
            write(file, original[file])
        if reloading:
            restart()
        raise


if __name__ == '__main__':
    main()

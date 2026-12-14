#!/usr/bin/python3 -I
"""Run from a trusted, unpacked release as root."""
import os
from pathlib import Path
import subprocess
import shutil
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = Path('/var/lib/pve-clockrate')
API = Path('/usr/share/perl5/PVE/API2.pm')
TPL = Path('/usr/share/pve-manager/index.html.tpl')
JS = TPL.parent/'js/clockrate.js'
CLI = Path('/usr/local/sbin/pve-clockrate')
UNIT = Path('/etc/systemd/system')
NAME = 'pve-clockrate'
GUARD = NAME+'-guard.timer'
BOOT = NAME+'-boot.service'
ENTRY = '    <script src="/pve2/js/clockrate.js?v=1"></script><!-- pve-clockrate -->\n'


def call(*args):
    subprocess.run(args,check=True)


def system(*args):
    call('systemctl',*args)


def service(action,extra='',install=''):
    return f"""[Unit]
Description=PVE ClockRate {action}
After=pve-cluster.service
{extra}
[Service]
Type=oneshot
ExecStart={CLI} {action}
TimeoutStartSec=180
UMask=0077
{install}"""


def timer(target,interval):
    return f"""[Unit]
Description=ClockRate {target}
[Timer]
OnCalendar=*-*-* *:{interval}:00
AccuracySec=1s
Unit={target}.service
[Install]
WantedBy=timers.target
"""


units = {
    NAME+'.service':service('tick','OnFailure=pve-clockrate-recover.service'),
    NAME+'.timer':timer(NAME,'*'),
    NAME+'-guard.service':service('guard','ConditionPathExists=/var/lib/pve-clockrate/restore.json'),
    GUARD:timer(NAME+'-guard','0/2'),
    BOOT:service('stop','Before=pve-guests.service\nConditionPathExists=/var/lib/pve-clockrate/restore.json',
                 '[Install]\nWantedBy=multi-user.target\n'),
    NAME+'-recover.service':service('stop')
}


def put(path,content,mode):
    with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as f:
        f.write(content)
        os.fchmod(f.fileno(),mode)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name,path)


def patch(remove):
    api=API.read_text()
    tpl=TPL.read_text()
    block=(HERE/'api.pl').read_text().strip()+'\n'
    if remove:
        if ('# BEGIN pve-clockrate' in api and block not in api) or ('<!-- pve-clockrate -->' in tpl and ENTRY not in tpl):
            sys.exit('入口已变化，请人工核对，未覆盖')
        return api.replace(block,''),tpl.replace(ENTRY,'')
    if 'pve-clockrate' in api+tpl or 'package PVE::API2;' not in api:
        sys.exit('入口已安装或版本不匹配')
    lines=[x for x in tpl.splitlines(True) if '/pve2/js/pvemanagerlib.js?' in x]
    if len(lines)!=1 or api.rstrip()[-2:]!='1;':
        sys.exit('PVE 文件布局不支持')
    i=api.rindex('1;')
    return api[:i]+block+api[i:],tpl.replace(lines[0],lines[0]+ENTRY)


def restart():
    system('restart','pvedaemon.service')
    system('restart','pveproxy.service')
    system('is-active','pvedaemon.service')
    system('is-active','pveproxy.service')


def main(action):
    if os.geteuid() or action not in ('check','install','uninstall'):
        sys.exit('root: python3 -I setup.py check|install|uninstall')
    remove=action=='uninstall'
    if not remove and ((ROOT/'restore.json').exists() or Path('/run/pve-clockrate.active').exists()):
        sys.exit('存在未恢复的状态，先检查 /var/lib/pve-clockrate')
    if not remove:
        version=subprocess.check_output(['pveversion'],text=True)
        if not version.startswith('pve-manager/9.2.') or Path('/etc/pve/corosync.conf').exists():
            sys.exit('仅支持单节点 PVE 9.2.x')
        for exe in ('qm','tc','pvesh','perl','systemctl','systemd-analyze'):
            if not shutil.which(exe):
                sys.exit('缺少 '+exe)
        if any(x.exists() for x in [CLI,JS,*[UNIT/u for u in units]]):
            sys.exit('已有安装，请先卸载')
        for n in ('ctc','pve-netlimit','pve-rate-manager'):
            status=subprocess.check_output(['systemctl','show','-p','ActiveState','--value',n+'.service'],text=True).strip()
            if status!='inactive':
                sys.exit(n+' 状态 '+status+'，请先排除冲突')
            if shutil.which(n):
                print(n+' 已安装，服务未运行。请勿同时启用。')
    api,tpl=patch(remove)
    with tempfile.TemporaryDirectory() as tmp:
        test=Path(tmp)/'API2.pm'
        test.write_text(api)
        call('perl','-c',str(test))
        call('perl','-e','require $ARGV[0];',str(test))
        if not remove:
            for n,u in units.items():
                (Path(tmp)/n).write_text(u.replace(str(CLI),'/usr/bin/true'))
            call('systemd-analyze','verify',*[str(Path(tmp)/n) for n in units])
            call('pvesh','get','/version')
    if action=='check':
        print('预检完成，未安装')
        return
    ROOT.mkdir(mode=0o700,exist_ok=True)
    if remove:
        if not CLI.exists():
            sys.exit('找不到安装')
        call(str(CLI),'stop')
        system('disable','--now',GUARD,BOOT)
        system('stop',NAME+'.timer',NAME+'.service')
    before={x:(x.read_bytes(),x.stat().st_mode&0o777) for x in (API,TPL)}
    backup=Path(tempfile.mkdtemp(dir=ROOT,prefix='backup-'))
    for path in before:
        shutil.copy2(path,backup/path.name)
    files={CLI:(HERE/'rate.py').read_bytes(),JS:(HERE/'clockrate.js').read_bytes(),
           **{UNIT/n:u.encode() for n,u in units.items()}}
    try:
        if not remove:
            for path,content in files.items():
                put(path,content,0o755 if path==CLI else 0o644)
            system('daemon-reload')
            system('enable',BOOT)
            system('enable','--now',GUARD)
            call(str(CLI),'stop')
        put(API,api.encode(),before[API][1])
        put(TPL,tpl.encode(),before[TPL][1])
        if not remove:
            import json
            response=json.loads(subprocess.check_output(['pvesh','create','/clockrate','--action','status','--output-format','json']))
            if response.get('on') is not False or 'rows' not in response:
                raise RuntimeError('ClockRate status check failed')
        restart()
    except BaseException:
        for path,(content,mode) in before.items():
            put(path,content,mode)
        if not remove:
            subprocess.run(['systemctl','disable','--now',GUARD,BOOT])
            for path in files:
                path.unlink(missing_ok=True)
            system('daemon-reload')
        else:
            system('enable',BOOT)
            system('enable','--now',GUARD)
        restart()
        raise
    if remove:
        for path in files:
            path.unlink(missing_ok=True)
        system('daemon-reload')
    print('卸载完成，保留数据' if remove else '安装完成，调度关闭。请强制刷新网页。',backup)


if __name__=='__main__':
    main(sys.argv[1] if len(sys.argv)==2 else 'check')

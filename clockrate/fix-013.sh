#!/bin/bash
set -eu
python3 -I - <<'PY'
import fcntl,os,hashlib,tempfile,sys
from pathlib import Path
if os.geteuid(): sys.exit('需要 root')
p=Path('/usr/local/sbin/pve-clockrate')
root=Path('/var/lib/pve-clockrate')
def sha(data):return hashlib.sha256(data).hexdigest()
with (root/'lock').open('a') as lock:
    fcntl.flock(lock,fcntl.LOCK_EX)
    if Path('/run/pve-clockrate.active').exists() or (root/'restore.json').exists():
        sys.exit('请先停止并恢复全部，检查恢复记录')
    old=p.read_bytes()
    if sha(old)=='7cf9aa5ff03b41f2b8d18adddee8a8946a3e7a300e20deb07cb34de721d51280': sys.exit(0)
    if p.is_symlink() or sha(old)!='28ee0ae4cffcfa0933bbcfab1e7671ded791f88a592bbcd62e8a02a475ef7c1a':
        sys.exit('后端不是原版 0.1.2，未修改')
    new=old.decode().replace("    check(len(classes)==1 and classes[0].get('handle')=='1:1' and\n          int(classes[0]['options']['rate'])==int(number(value)*1048576), 'HTB 速率不匹配')\n","    check(len(classes)==1 and classes[0].get('handle')=='1:1' and\n          classes[0].get('kind','htb')=='htb', 'HTB 类结构异常')\n    item = classes[0]\n    expected = int(number(value)*1048576)\n    sources = [item, item.get('options')]\n    rates = [x['rate'] for x in sources if isinstance(x,dict) and 'rate' in x]\n    check(rates, 'tc 未报告 HTB rate，已停止调度')\n    check(all(str(v).isdigit() and int(v)==expected for v in rates),\n          f'HTB 速率不匹配，期望 {expected} B/s，读取到 {rates}')\n").encode()
    if sha(new)!='7cf9aa5ff03b41f2b8d18adddee8a8946a3e7a300e20deb07cb34de721d51280':sys.exit('补丁校验失败')
    compile(new,str(p),'exec')
    backup=root/'rate-012.bak'
    if not backup.exists():
        with backup.open('xb') as f:
            f.write(old);f.flush();os.fsync(f.fileno())
    if backup.read_bytes()!=old:sys.exit('旧备份不一致，未替换')
    with tempfile.NamedTemporaryFile(dir=p.parent,delete=False) as tmp:
        tmp.write(new);tmp.flush();os.fchmod(tmp.fileno(),p.stat().st_mode&0o777);os.fsync(tmp.fileno())
    os.replace(tmp.name,p)
    print('ClockRate 0.1.3 更新成功，调度仍关闭，原程序备份在',backup)
PY

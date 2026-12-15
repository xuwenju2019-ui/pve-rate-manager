#!/usr/bin/python3 -I
"""Single-node QEMU rate scheduler. Only qm writes guest configuration."""
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import secrets
import time
from decimal import Decimal

ROOT = Path('/var/lib/pve-clockrate')
RULES = ROOT / 'rules.json'
STATE = ROOT / 'restore.json'
ON = Path('/run/pve-clockrate.active')
TIMER = 'pve-clockrate.timer'
MAC = r'(?:[a-fA-F0-9]{2}:){5}[a-fA-F0-9]{2}'
NIC = r'net(?:[0-9]|[1-9][0-9])'


def check(ok, why):
    if not ok:
        raise ValueError(why)


def atomic(path, data):
    tmp = path.with_name('.'+secrets.token_hex(12))
    with tmp.open('xb') as f:
        f.write(json.dumps(data, allow_nan=False).encode())
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)
    if os.name == 'posix':
        fd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def read(path, default=None):
    return json.loads(path.read_bytes()) if path.exists() else default


def log(msg):
    line = f'{dt.datetime.now():%F %T} {msg}'
    print(line, file=sys.stderr)
    path = ROOT / 'events'
    if path.exists() and path.stat().st_size > 1024*1024:
        path.replace(ROOT / 'events.old')
    with path.open('a', encoding='utf8') as f:
        print(line, file=f)


def run(*args):
    p = subprocess.run(args, capture_output=True, text=True, timeout=15)
    check(not p.returncode, p.stderr.strip()[:400] or f'{args[0]} failed')
    return p.stdout.strip()


def query(*args):
    return json.loads(run('pvesh', 'get', *args, '--output-format', 'json'))


def node():
    return os.uname().nodename.split('.')[0]


def config(vm):
    return query(f'/nodes/{node()}/qemu/{vm}/config')


def identity(raw):
    match = re.search(r'(?:^|,)(?:virtio|e1000\w*|rtl8139|vmxnet3|macaddr)=('+MAC+r')(?:,|$)', raw)
    check(match and ',bridge=' in raw, '仅支持有 MAC 的桥接网卡')
    return match[1].upper()


def rate(raw):
    return next((x[5:] for x in raw.split(',') if x.startswith('rate=')), None)


def number(value):
    return Decimal(str(value or 0))


def replace(raw, value):
    fields = [x for x in raw.split(',') if not x.startswith('rate=')]
    if value is not None:
        fields.append('rate='+str(value))
    return ','.join(fields)


def inventory():
    result = []
    for vm in query(f'/nodes/{node()}/qemu'):
        if vm.get('template'):
            continue
        vid = int(vm['vmid'])
        for nic, raw in config(vid).items():
            if re.fullmatch(NIC, nic):
                try:
                    mac = identity(raw)
                except ValueError:
                    continue
                result.append(dict(vm=vid, nic=nic, mac=mac, name=vm.get('name',''),
                                   rate=rate(raw), raw=raw))
    return result


def minutes(s):
    check(re.fullmatch(r'(?:[01][0-9]|2[0-3]):[0-5][0-9]', s), '时间格式 HH:MM')
    return int(s[:2])*60+int(s[3:])


def spans(r):
    a, b = minutes(r['start']), minutes(r['end'])
    check(a != b, '起止时间不能相同')
    for d in r['days']:
        start = d*1440+a
        end = start+(b-a)%1440
        yield start, min(end,10080)
        if end > 10080:
            yield 0, end-10080


def key(r):
    return f"{r['vm']}/{r['nic']}"


def validate(rows):
    check(type(rows) is list and len(rows)<=128, '最多 128 条规则')
    seen = {}
    for r in rows:
        check(set(r)==set('vm nic mac start end days rate enabled'.split()), '规则字段不正确')
        check(type(r['vm']) is int and 100<=r['vm']<=999999999 and
              re.fullmatch(NIC,r['nic']) and re.fullmatch(MAC,r['mac']), '无效网卡')
        check(type(r['enabled']) is bool and type(r['days']) is list and
              1<=len(r['days'])<=7 and all(type(d) is int and 0<=d<=6 for d in r['days']), '周期错误')
        check(type(r['rate']) in (float,int) and 0.01<=r['rate']<=100000 and
              number(r['rate']).as_tuple().exponent>=-2, '限速值须在 0.01 至 100000 之间，最多两位小数')
        for a,b in spans(r):
            if r['enabled']:
                times = seen.setdefault(key(r),[])
                check(all(b<=x or a>=y for x,y in times), key(r)+' 时段冲突')
                times.append((a,b))
    return rows


def targets(rows, now):
    m = now.weekday()*1440+now.hour*60+now.minute
    return {key(r):r for r in validate(rows) if r['enabled'] and
            any(a<=m<b for a,b in spans(r))}


def inspect(r):
    vm,nic = r['vm'],r['nic']
    check(type(vm) is int and 100<=vm<=999999999 and re.fullmatch(NIC,nic), '恢复记录异常')
    base = f'/nodes/{node()}/qemu/{vm}'
    c = config(vm)
    check(not c.get('lock') and not c.get('template'), '虚拟机被锁定或为模板')
    check(not any('pending' in x or x.get('delete') for x in query(base+'/pending')), '存在待生效配置')
    raw = c.get(nic,'')
    check(identity(raw)==r['mac'], '网卡身份改变')
    iface = f'tap{vm}i{nic[3:]}'
    if query(base+'/status/current')['status']=='running':
        hp = c.get('hotplug','network,disk,usb')
        check(str(hp)=='1' or 'network' in str(hp).split(','), '未开启网络热插拔')
        check(Path('/sys/class/net',iface).exists(), '缺少 TAP')
    else:
        iface = None
    return raw,c['digest'],iface


def default_queue(x):
    return (x['kind']=='noqueue' or (x['kind']=='fq_codel' and x.get('root') is True
            and x.get('handle')=='0:' and Path('/proc/sys/net/core/default_qdisc').read_text().strip()=='fq_codel'))


def verify_tc(iface, value):
    if not iface:
        return
    q = json.loads(run('tc','-j','qdisc','show','dev',iface))
    kinds = sorted(x['kind'] for x in q if x['kind']!='noqueue' and
                   not (x.get('parent')=='1:1' and x.get('handle')=='0:' and
                        x['kind'] in ('pfifo','bfifo','fq_codel')))
    if not number(value):
        check(len(q)==1 and default_queue(q[0]), '存在其他流控或残留限速')
        return
    check(kinds==['htb','ingress'], '流控结构异常或已有自定义流控')
    classes = json.loads(run('tc','-j','class','show','dev',iface))
    check(len(classes)==1 and classes[0].get('handle')=='1:1' and
          classes[0].get('kind','htb')=='htb', 'HTB 类结构异常')
    item = classes[0]
    expected = int(number(value)*1048576)
    sources = [item, item.get('options')]
    rates = [x['rate'] for x in sources if isinstance(x,dict) and 'rate' in x]
    check(rates, 'tc 未报告 HTB rate，已停止调度')
    check(all(str(v).isdigit() and int(v)==expected for v in rates),
          f'HTB 速率不匹配，期望 {expected} B/s，读取到 {rates}')
    filters = run('tc','filter','show','dev',iface,'parent','ffff:')
    match = re.search(r'\brate\s+([0-9.]+)([KMGT]?)bit\b',filters)
    check(match and abs(float(match[1])*1000**(' KMGT'.index(match[2] or ' ')) /
                       (int(number(value)*1048576)*8)-1)<0.005, '入口限速数值不匹配')
    check('pref 50 basic' in filters and 'police' in filters and 'drop' in filters and
          not any('pref ' in line and 'pref 50 basic' not in line for line in filters.splitlines()) and
          filters.count('police')==1 and not run('tc','filter','show','dev',iface,'parent','1:'),
          '入口流控异常')


def persist(state):
    if state:
        atomic(STATE,state)
    else:
        STATE.unlink(missing_ok=True)


def change(state,k,r,restore=False):
    raw,digest,iface = inspect(r)
    current = rate(raw)
    entry = state.get(k)
    if entry:
        check(entry['mac']==r['mac'], 'MAC 已变更')
        if number(current) not in map(number,entry['owned']):
            if restore and number(current)==number(entry['original']):
                verify_tc(iface,current)
                del state[k]
                persist(state)
                return
            if restore:
                log(k+' 检测到外部修改，保留人工值 '+str(current))
                del state[k]
                persist(state)
                return
            raise ValueError(k+' 检测到外部修改')
    desired = entry['original'] if restore else str(r['rate'])
    if restore and entry.get('writing') and iface:
        q = json.loads(run('tc','-j','qdisc','show','dev',iface))
        check(all(default_queue(x) or
                  (x['kind'],x.get('handle')) in [('htb','1:'),('ingress','ffff:')] or
                  (x.get('parent')=='1:1' and x.get('handle')=='0:') for x in q),
              '存在其他流控，停止恢复')
    else:
        verify_tc(iface,current)
    if not restore and number(current)==number(desired) and not (entry and entry.get('writing')):
        return
    if number(current)!=number(desired) or (restore and (current is None)!=(desired is None)):
        if not restore:
            if not entry:
                entry = state[k] = dict(vm=r['vm'],nic=r['nic'],mac=r['mac'],
                                        original=current,raw=raw,owned=[])
            entry.update(writing=True,owned=entry['owned'][-1:]+[desired])
            persist(state)
        run('qm','set',str(r['vm']),'--'+r['nic'],replace(raw,desired),'--digest',digest)
        new,_,iface = inspect(r)
        check(number(rate(new))==number(desired) and
              sorted(replace(new,None).split(','))==sorted(replace(raw,None).split(',')),
              '写入后配置核对失败')
        verify_tc(iface,desired)
        log(k+f' {current} → {desired} MB/s')
    if restore:
        verify_tc(iface,desired)
        del state[k]
    elif entry:
        entry.update(writing=False,owned=[desired])
    persist(state)


def stop():
    ON.unlink(missing_ok=True)
    state = read(STATE,{})
    for k,r in list(state.items()):
        try:
            change(state,k,r,True)
        except Exception as e:
            log(f'{k} 恢复待重试 {e}')
    if not state:
        run('systemctl','stop',TIMER)
    check(not state, '未恢复 '+','.join(state))


def check_services():
    for name in ('ctc','pve-netlimit','pve-rate-manager'):
        status=run('systemctl','show','-p','ActiveState','--value',name+'.service')
        check(status=='inactive',name+' 状态 '+status+'，暂停操作')


def tick():
    if not ON.exists():
        return stop()
    try:
        rows = read(RULES)
        check(read(ON)['hash']==fingerprint(rows), '规则文件改变')
        active = targets(rows,dt.datetime.now())
        state = read(STATE,{})
        if state or active:
            check_services()
        for k in list(state):
            if k not in active:
                change(state,k,state[k],True)
        for k,r in active.items():
            change(state,k,r)
        os.utime(ON)
    except Exception:
        stop()
        raise


def fingerprint(rows):
    return hashlib.sha256(json.dumps(rows,sort_keys=True).encode()).hexdigest()


def main(action,data):
    if action=='guard':
        if not ON.exists() or (STATE.exists() and (time.time()-ON.stat().st_mtime>150 or
                any(v.get('writing') for v in read(STATE,{}).values()))):
            return stop()
        return
    if action=='stop':
        stop()
    elif action=='tick':
        return tick()
    elif action=='save':
        check(not ON.exists() and not STATE.exists(), '请先关闭并恢复')
        rows = validate(data['rows'])
        check(data['rev']==fingerprint(read(RULES,[])), '规则已变更，请刷新')
        available = {(x['vm'],x['nic'],x['mac']) for x in inventory()} if rows else set()
        check(all((x['vm'],x['nic'],x['mac']) in available for x in rows if x['enabled']), '网卡已变更')
        if RULES.exists():
            atomic(ROOT/'rules.bak',read(RULES))
        atomic(RULES,rows)
    elif action=='start':
        check_services()
        check(not ON.exists() and not STATE.exists(), '请先停止或恢复')
        rows = validate(read(RULES,[]))
        check(any(r['enabled'] for r in rows),'没有启用的规则')
        check(not Path('/etc/pve/corosync.conf').exists(),'不支持集群')
        run('systemctl','is-active','pve-clockrate-guard.timer')
        run('systemctl','start',TIMER)
        atomic(ON,dict(hash=fingerprint(rows)))
        tick()
    elif action=='inventory':
        return inventory()
    else:
        check(action=='status','未知操作')
    if action!='status':
        log(action)
    rows = read(RULES,[])
    return dict(node=node(),on=ON.exists(),rows=rows,rev=fingerprint(rows),state=read(STATE,{}),
                now=str(dt.datetime.now())[:19],zone=time.tzname[0],
                events=(ROOT/'events').read_text().splitlines()[-80:] if (ROOT/'events').exists() else [])


if __name__=='__main__':
    import fcntl
    os.umask(0o077)
    with (ROOT/'lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        try:
            result = main(sys.argv[1],json.load(sys.stdin) if sys.argv[1]=='save' else None)
            if result is not None:
                print(json.dumps(result))
        except Exception as e:
            log(str(e))
            print(json.dumps(dict(error=str(e))))
            sys.exit(1)

#!/bin/bash
set -eu
python3 -I - <<'PY'
import os,fcntl,tempfile,hashlib,subprocess,json
from pathlib import Path
def check(ok,msg):
    if not ok:raise SystemExit(msg)
def put(path,content):
    with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as t:
        t.write(content); t.flush(); os.fchmod(t.fileno(),path.stat().st_mode&0o777); os.fsync(t.fileno())
    os.replace(t.name,path)
sha=lambda a:hashlib.sha256(a).hexdigest()
root=Path('/var/lib/pve-clockrate')
paths=[Path('/usr/local/sbin/pve-clockrate'),Path('/usr/share/pve-manager/js/clockrate.js')]
parts=[('28ee0ae4cffcfa0933bbcfab1e7671ded791f88a592bbcd62e8a02a475ef7c1a', '301173eb6c1db54ddad6dabc1af36a7d203af8e009bb9ce237a3f393aaea98b4', [(195, 196, ["          classes[0].get('kind','htb')=='htb', 'HTB 类结构异常')\n", '    item = classes[0]\n', '    expected = int(number(value)*1048576)\n', "    sources = [item, item.get('options')]\n", "    rates = [x['rate'] for x in sources if isinstance(x,dict) and 'rate' in x]\n", "    check(rates, 'tc 未报告 HTB rate，已停止调度')\n", '    check(all(str(v).isdigit() and int(v)==expected for v in rates),\n', "          f'HTB 速率不匹配，期望 {expected} B/s，读取到 {rates}')\n"]), (344, 345, ['    return dict(node=node(),on=ON.exists(),rows=rows,rev=fingerprint(rows),state=read(STATE,{}),\n'])]), ('be4fc6b9edd750c8a3ed423c6db6be76ec4fed2690eb663282133be9d898ac7d', '586f8815ab17b66dbac1197b6583e9d36dd7dd57e4fe75925740527ac42b1288', [(14, 14, ['  // Let PVE render its own current and pending values. Never write grid cells.\n', '  function refreshHardware() {\n', "    if(document.hidden || window.Proxmox?.UserName!=='root@pam')return;\n", "    const Hardware=Ext.ClassManager.get('PVE.qemu.HardwareView');\n", '    if(!Hardware)return;\n', "    for(const panel of Ext.ComponentQuery.query('gridpanel')){\n", '      if(panel instanceof Hardware && panel.rendered && !panel.destroyed &&\n', '         panel.isVisible(true) && !panel.getStore().isLoading()){\n', '        panel.reload();\n', '      }\n', '    }\n', '  }\n', '  const notifyHardware=()=>Ext.defer(refreshHardware,150);\n']), (110, 110, ['    async function syncRates(snapshot) {\n', '      for (const vm of new Set(snapshot.rows.map(r=>r.vm))) {\n', '        if(w.destroyed||snapshot!==s)return;\n', '        let cfg;\n', '        try {\n', "          const res=await fetch('/api2/json/nodes/'+encodeURIComponent(snapshot.node)+'/qemu/'+Number(vm)+'/config?current=1',{cache:'no-store'});\n", '          if(res.ok)cfg=(await res.json()).data;\n', '        } catch {}\n', '        if(w.destroyed||snapshot!==s)return;\n', '        snapshot.rows.forEach((r,i)=>{\n', '          if(r.vm!==vm)return;\n', '          const raw=cfg?.[r.nic];\n', "          const cell=$('actual'+i);\n", '          if(!raw||!raw.toUpperCase().includes(r.mac.toUpperCase())){\n', "            cell.textContent=raw?'网卡已更换':'读取失败'; return;\n", '          }\n', "          const actual=Number(raw.split(',').find(v=>v.startsWith('rate='))?.slice(5)||0);\n", "          const saved=snapshot.state[r.vm+'/'+r.nic];\n", '          const mismatch=saved&&Number(saved.owned.at(-1))!==actual;\n', "          cell.textContent=(actual?actual+' MB/s':'不限')+(mismatch?' · 待核对':'');\n", "          cell.style.color=mismatch?'#c64e11':actual?'#198652':'inherit';\n", '        });\n', '      }\n', '    }\n']), (119, 120, ['      <table><thead><tr><th>VM / 网卡</th><th>起始日</th><th>时间段</th><th>计划 MB/s</th><th>PVE 当前 Rate</th><th>规则</th><th>操作</th></tr></thead>\n']), (122, 123, ["      <td>${esc(r.rate)}</td><td data-actual${i}>读取中…</td><td>${r.enabled?'启用':'停用'}</td>\n"]), (124, 125, ['      \'<tr><td colspan="7">暂无规则。添加后需手动开启调度。</td></tr>\'}</tbody></table>\n']), (126, 126, ['      syncRates(x);\n']), (149, 150, ['      $(k).onclick=act(async()=>{\n', '        try {render(await api(a));}\n', "        catch(e){if(a!=='status')render(await api('status'));throw e;}\n", '        finally {notifyHardware();}\n', '      });\n', '    const poll=setInterval(async()=>{\n', '      if(!s?.on||busy||document.hidden||w.destroyed)return;\n', '      const previous=s;\n', '      try {\n', "        const x=await api('status');\n", '        if(!w.destroyed&&!busy&&s===previous){\n', "          const expanded=$('main').querySelector('details').open;\n", '          render(x);\n', "          $('main').querySelector('details').open=expanded;\n", '        }\n', "      } catch {if(!w.destroyed)$('msg').textContent='自动刷新失败，当前显示上次读取结果';}\n", '    },30000);\n', "    w.on('destroy',()=>{clearInterval(poll);notifyHardware();});\n"]), (153, 153, ["    document.addEventListener('visibilitychange',notifyHardware);\n", "    window.addEventListener('focus',notifyHardware);\n", '    // Check for timer changes only when the native hardware view is visible.\n', '    setInterval(refreshHardware,30000);\n'])])]
check(os.geteuid()==0,'请在 PVE 宿主机以 root 运行')
with (root/'lock').open('a') as f:
    fcntl.flock(f,fcntl.LOCK_EX)
    check(not Path('/run/pve-clockrate.active').exists() and not (root/'restore.json').exists(),'请先停止调度并恢复全部')
    changes=[]
    for p,(before,after,diff) in zip(paths,parts):
        raw=p.read_bytes()
        check(not p.is_symlink(),'不支持符号链接')
        if sha(raw)==after:continue
        check(sha(raw)==before,'需要原版 0.1.2，未写入 '+str(p))
        lines=raw.decode().splitlines(True)
        for i,j,items in reversed(diff):lines[i:j]=items
        new=''.join(lines).encode()
        check(sha(new)==after,'内容校验失败')
        if p==paths[0]:compile(new,str(p),'exec')
        changes.append((p,raw,new))
    if changes:
        backup=Path(tempfile.mkdtemp(prefix='before-014-',dir=root))
        for p,raw,new in changes:
            dest=backup/p.name
            dest.write_bytes(raw)
            check(dest.read_bytes()==raw,'备份失败')
        print('备份目录',backup)
        try:
            for p,raw,new in changes:
                put(p,new)
                check(p.read_bytes()==new,'写入失败')
            fcntl.flock(f,fcntl.LOCK_UN)
            status=json.loads(subprocess.check_output([str(paths[0]),'status'],timeout=15))
            check('node' in status and 'rows' in status,'状态检查失败')
        except BaseException:
            for p,raw,new in changes:put(p,raw)
            raise
print('ClockRate 0.1.4 已就绪，请 Ctrl + F5 刷新后手动开启调度')
PY

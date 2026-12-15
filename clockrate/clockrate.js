(() => {
  'use strict';
  const esc = s => Ext.String.htmlEncode(String(s));
  async function api(action, data={}) {
    const res = await fetch('/api2/json/clockrate', {
      method:'POST', headers:{ CSRFPreventionToken:Proxmox.CSRFPreventionToken },
      body:new URLSearchParams({action,payload:JSON.stringify(data)})
    });
    const x = await res.json();
    if (!res.ok || !x.data || x.data.error)
      throw Error(x.data?.error || x.message || res.statusText);
    return x.data;
  }
  const days = [...'一二三四五六日'];
  // Let PVE render its own current and pending values. Never write grid cells.
  function refreshHardware() {
    if(document.hidden || window.Proxmox?.UserName!=='root@pam')return;
    const Hardware=Ext.ClassManager.get('PVE.qemu.HardwareView');
    if(!Hardware)return;
    for(const panel of Ext.ComponentQuery.query('gridpanel')){
      if(panel instanceof Hardware && panel.rendered && !panel.destroyed &&
         panel.isVisible(true) && !panel.getStore().isLoading()){
        panel.reload();
      }
    }
  }
  const notifyHardware=()=>Ext.defer(refreshHardware,150);
  function openPanel() {
    const w = Ext.create('Ext.window.Window',{
      title:'网卡限速 · PVE ClockRate', modal:true, width:Math.min(innerWidth-30,940),
      height:Math.min(innerHeight-24,644),scrollable:true,bodyPadding:16,
      html:`<style>
      .cr {font:14px/1.7 sans-serif}
      .cr button,.cr select,.cr input{font:inherit;padding:4px 8px;margin:3px;border:1px solid #98aabb;border-radius:3px}
      .cr button{cursor:pointer;background:#1679b6;color:white;border:0;padding:5px 12px}
      .cr button:disabled{opacity:.48;cursor:default}
      .cr .stop{background:#b43832}
      .cr table{width:100%;border-collapse:collapse;margin:14px 0}
      .cr td,.cr th{text-align:left;padding:8px;border-bottom:1px solid #97a9b85e}
      .cr fieldset{margin:12px 0;border:1px solid #8297a6;padding:12px}
      .cr pre{white-space:pre-wrap;font-size:13px}
      .cr [data-msg]{color:#cf5527;overflow-wrap:anywhere}
      .cr button{background:#2586c7;font-size:13px}
      .cr .stop{color:#ba372e;box-shadow:inset 0 0 0 1px #d79993;background:white}
      .cr th{background:#e4eef5;color:#34485a;text-align:left}
      .cr td:last-child button{background:transparent;color:#268bca;padding:3px 6px}
      .cr td:last-child button+button{color:#c54b3c}
      .cr [data-chart]{background:#f5f9fc;color:#304559;padding:10px 16px;margin-top:8px}
      .cr .lane{display:flex;align-items:center;margin:3px 0}
      .cr .lane span{width:104px;font:13px monospace}
      .cr .lane div{height:21px;flex:1;position:relative;background:#dfe8ef}
      .cr .lane i{position:absolute;height:100%;text-align:center;background:#1681c3;color:white;font:12px/21px Arial;overflow:hidden;white-space:nowrap}
      .cr .lane em{position:absolute;height:100%;border-left:2px solid #e96c16}
      .cr .ticks{margin-left:104px;display:flex;justify-content:space-between;font:11px monospace}
      .cr input[type=range]{width:calc(100% - 90px);margin:0 0 0 97px;padding:0;accent-color:#e96c16}
      .cr select{max-width:100%}
      .cr [data-main]{overflow:auto}
      </style><div class="cr">
      <div><b data-status>正在读取…</b>　<button data-start>开启调度</button>
      <button data-stop class="stop">停止并恢复全部</button><button data-refresh>刷新</button></div>
      <div data-msg role="alert"></div><div data-main></div><div data-chart></div></div>`
    }).show();
    const root = w.body.dom.querySelector('.cr'), $ = k => root.querySelector('[data-'+k+']');
    let s, busy=false;
    const act = fn => async () => {
      if (busy) return;
      busy=true;
      $('msg').textContent='处理中…';
      try { await fn(); $('msg').textContent=''; }
      catch(e){ $('msg').textContent=e.message+'。请刷新核对状态。'; }
      finally { busy=false; }
    };
    const save = async rows => render(await api('save',{rows,rev:s.rev}));
    async function edit(i) {
      const list=await api('inventory'), r=s.rows[i];
      if (!list.length) throw Error('没有可选桥接网卡');
      const f=$('edit');
      f.innerHTML=`<fieldset><legend>${r?'修改':'添加'}规则</legend>
      <select data-card>${list.map((n,j)=>`<option value="${j}">${esc([n.vm,n.name,n.nic,n.mac,'原值 '+(n.rate??'不限')].join(' · '))}</option>`).join('')}</select><br>
      从 <input data-a type=time value="${esc(r?.start??'00:00')}"> 到 <input data-b type=time value="${esc(r?.end??'08:00')}">
      <input data-rate type=number min=0.01 step=0.01 style="width:100px" value="${esc(r?.rate??3)}"> MB/s<br>
      起始日 ${days.map((d,j)=>`<label><input type=checkbox data-d${j} ${!r||r.days.includes(j)?'checked':''}>${d}</label>`).join('')}
     　<label><input type=checkbox data-enabled ${!r||r.enabled?'checked':''}>启用</label>
      <button data-ok>保存</button><button data-cancel>取消</button></fieldset>`;
      if(r) $('card').selectedIndex=list.findIndex(n=>n.vm===r.vm&&n.nic===r.nic&&n.mac===r.mac);
      $('cancel').onclick=()=>f.replaceChildren();
      $('ok').onclick=act(async()=>{
        const n=list[$('card').selectedIndex];
        if(!n) throw Error('请重新选择网卡');
        const rows=s.rows.slice();
        rows[i]={vm:n.vm,nic:n.nic,mac:n.mac,rate:Number($('rate').value),
          start:$('a').value,end:$('b').value,days:days.map((_,j)=>j).filter(j=>$('d'+j).checked),
          enabled:$('enabled').checked};
        await save(rows);
      });
    }
    function chart(x){
      const day=(new Date(x.now.slice(0,10)+'T12:00:00Z').getUTCDay()+6)%7;
      const min=v=>Number(v.slice(0,2))*60+Number(v.slice(3,5));
      const lanes=new Map();
      for(const r of x.rows){
        const name=r.vm+' / '+r.nic;
        if(!lanes.has(name))lanes.set(name,[]);
        if(!r.enabled)continue;
        const a=min(r.start),b=min(r.end);
        if(r.days.includes(day))lanes.get(name).push([a,a<b?b:1440,r.rate]);
        if(a>b&&b&&r.days.includes((day+6)%7))lanes.get(name).push([0,b,r.rate]);
      }
      $('chart').innerHTML='<b>周'+days[day]+' 限速计划</b>　<span data-at></span>　拖动仅预览，不修改实际限速'+
        '<div class="ticks"><small>00:00</small><small>06:00</small><small>12:00</small><small>18:00</small><small>24:00</small></div>'+
        [...lanes].map(([k,list])=>'<div class="lane"><span>'+esc(k)+'</span><div>'+
          list.map(([a,b,n])=>'<i style="left:'+a/14.4+'%;width:'+(b-a)/14.4+'%">'+esc(n)+' MB/s</i>').join('')+
          '<em></em></div></div>').join('')+'<input data-time aria-label="预览时间" type="range" min="0" max="1439">';
      const slider=$('time');
      slider.value=min(x.now.slice(11));
      slider.oninput=()=>{
        const m=Number(slider.value),rates=[];
        for(const [k,list] of lanes)for(const [a,b,n] of list)if(a<=m&&m<b)rates.push(k+' '+n+' MB/s');
        $('at').textContent=[Math.floor(m/60),m%60].map(v=>String(v).padStart(2,'0')).join(':')+'　'+(rates.join(' · ')||'无计划限速');
        $('chart').querySelectorAll('em').forEach(e=>e.style.left=m/14.4+'%');
      };
      slider.oninput();
    }
    async function syncRates(snapshot) {
      for (const vm of new Set(snapshot.rows.map(r=>r.vm))) {
        if(w.destroyed||snapshot!==s)return;
        let cfg;
        try {
          const res=await fetch('/api2/json/nodes/'+encodeURIComponent(snapshot.node)+'/qemu/'+Number(vm)+'/config?current=1',{cache:'no-store'});
          if(res.ok)cfg=(await res.json()).data;
        } catch {}
        if(w.destroyed||snapshot!==s)return;
        snapshot.rows.forEach((r,i)=>{
          if(r.vm!==vm)return;
          const raw=cfg?.[r.nic];
          const cell=$('actual'+i);
          if(!raw||!raw.toUpperCase().includes(r.mac.toUpperCase())){
            cell.textContent=raw?'网卡已更换':'读取失败'; return;
          }
          const actual=Number(raw.split(',').find(v=>v.startsWith('rate='))?.slice(5)||0);
          const saved=snapshot.state[r.vm+'/'+r.nic];
          const mismatch=saved&&Number(saved.owned.at(-1))!==actual;
          cell.textContent=(actual?actual+' MB/s':'不限')+(mismatch?' · 待核对':'');
          cell.style.color=mismatch?'#c64e11':actual?'#198652':'inherit';
        });
      }
    }
    function render(x) {
      s=x;
      chart(x);
      const locked=s.on||Object.keys(s.state).length>0;
      $('status').textContent=(s.on?'● 调度开启':locked?'⚠ 待恢复':'○ 已关闭')+'　'+s.now+' '+s.zone;
      $('start').disabled=locked;
      $('main').innerHTML=`<p>按宿主机时间执行，跨午夜按起始日计算。修改规则前请先停止。重启后默认关闭。</p>
      <button data-new>＋ 添加规则</button><button data-export>导出规则</button><button data-import>导入规则</button>
      <input hidden data-file type=file accept=".json">
      <table><thead><tr><th>VM / 网卡</th><th>起始日</th><th>时间段</th><th>计划 MB/s</th><th>PVE 当前 Rate</th><th>规则</th><th>操作</th></tr></thead>
      <tbody>${s.rows.map((r,i)=>`<tr><td title="${esc(r.mac)}">${esc(r.vm)} / ${esc(r.nic)}</td>
      <td>${esc(r.days.map(j=>days[j]).join(''))}</td><td>${esc(r.start)} – ${esc(r.end)}</td>
      <td>${esc(r.rate)}</td><td data-actual${i}>读取中…</td><td>${r.enabled?'启用':'停用'}</td>
      <td><button data-e${i}>编辑</button><button data-x${i}>删除</button></td></tr>`).join('')||
      '<tr><td colspan="7">暂无规则。添加后需手动开启调度。</td></tr>'}</tbody></table>
      <b>已接管 / 待恢复</b><pre data-state></pre><details><summary>最近操作日志</summary><pre data-log></pre></details>`;
      syncRates(x);
      $('state').textContent=Object.entries(s.state).map(([k,v])=>k+'　原值 '+(v.original??'不限')+' → '+v.owned.at(-1)+' MB/s').join('\n')||'无';
      $('log').textContent=s.events.slice().reverse().join('\n');
      const area=document.createElement('div');
      area.setAttribute('data-edit',''); $('main').querySelector('table').before(area);
      $('new').disabled=$('import').disabled=locked;
      $('new').onclick=act(()=>edit(s.rows.length));
      s.rows.forEach((_,i)=>{
        $('e'+i).disabled=$('x'+i).disabled=locked;
        $('e'+i).onclick=act(()=>edit(i));
        $('x'+i).onclick=act(async()=>{if(confirm('删除这条规则？')) await save(s.rows.filter((_,j)=>i!==j));});
      });
      $('export').onclick=()=>{
        const a=document.createElement('a');
        a.href=URL.createObjectURL(new Blob([JSON.stringify(s.rows,null,2)]));
        a.download='clockrate.json'; a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),1000);
      };
      $('import').onclick=()=>$('file').click();
      $('file').onchange=act(async()=>{
        const file=$('file').files[0];
        if(file && file.size<48000 && confirm('替换现有全部规则？')) await save(JSON.parse(await file.text()));
      });
    }
    for (const [k,a] of [['refresh','status'],['start','start'],['stop','stop']])
      $(k).onclick=act(async()=>{
        try {render(await api(a));}
        catch(e){if(a!=='status')render(await api('status'));throw e;}
        finally {notifyHardware();}
      });
    const poll=setInterval(async()=>{
      if(!s?.on||busy||document.hidden||w.destroyed)return;
      const previous=s;
      try {
        const x=await api('status');
        if(!w.destroyed&&!busy&&s===previous){
          const expanded=$('main').querySelector('details').open;
          render(x);
          $('main').querySelector('details').open=expanded;
        }
      } catch {if(!w.destroyed)$('msg').textContent='自动刷新失败，当前显示上次读取结果';}
    },30000);
    w.on('destroy',()=>{clearInterval(poll);notifyHardware();});
    $('refresh').click();
  }
  Ext.onReady(()=>{
    document.addEventListener('visibilitychange',notifyHardware);
    window.addEventListener('focus',notifyHardware);
    // Check for timer changes only when the native hardware view is visible.
    setInterval(refreshHardware,30000);
    function mount(){
      const u=Ext.getCmp('userinfo'), p=u?.ownerCt;
      if(!p || Ext.getCmp('clockrate-button') || Proxmox.UserName!=='root@pam') return;
      p.insert(p.items.indexOf(u),{xtype:'button',id:'clockrate-button',baseCls:'x-btn',
        margin:'3 5 0 0',iconCls:'fa fa-tachometer',text:'网卡限速',handler:openPanel});
    }
    Ext.defer(mount,500);
    Ext.GlobalEvents.on('afterlayout',()=>{if(!Ext.getCmp('clockrate-button')) Ext.defer(mount,50);},{buffer:250});
    let tries=0;
    const t=setInterval(()=>{mount();if(++tries>=60||Ext.getCmp('clockrate-button'))clearInterval(t);},1500);
  });
})();

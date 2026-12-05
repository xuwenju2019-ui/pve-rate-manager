
'use strict';

let interfaces = [
  { vmid: 101, name: 'PCDN-01', nic: 'net1', bridge: 'vmbr1', tap: 'tap101i1' },
  { vmid: 102, name: 'PCDN-02', nic: 'net1', bridge: 'vmbr1', tap: 'tap102i1' },
  { vmid: 103, name: 'PCDN-03', nic: 'net1', bridge: 'vmbr2', tap: 'tap103i1' },
].map(nic => ({ ...nic, key: nic.vmid + '/' + nic.nic }));
const directions = { up: '上行', down: '下行' };
const pages = [
  ['overview', '运行总览', '◫'], ['limits', '限速管理', '↕'],
  ['monitor', '性能监控', '⌁'], ['log', '操作日志', '≡'], ['safety', '安全设置', '◇'],
];
const zone = 'Asia/Shanghai';
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: zone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const stamp = new Intl.DateTimeFormat('zh-CN', { timeZone: zone, dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' });
let data = { rules: Object.fromEntries(interfaces.map(nic => [nic.key, { schedules: [] }])), logs: [] };
let revision = 0;
let realMode = false;
let serverError = '';
let actualRules = {};

let ready = false;
let syncing = false;
let mode = 'off';
let selected = interfaces[0].key;
let page = 'limits';
let expiryNotice;
const overrides = new Map(interfaces.map(nic => [nic.key, {}]));
const history = new Map(interfaces.map(nic => [nic.key, []]));
const main = document.querySelector('#main');

const embedded = new URLSearchParams(location.search).get('pve') === '1';
async function api(endpoint, state) {
  if (!embedded) {
    const response = await fetch('/api/state', state ? {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state),
    } : {});
    const result = await response.json();
    if (!response.ok) throw Error(result.error ?? '本地服务请求失败');
    return result;
  }
  const operation = endpoint === 'start' || endpoint === 'update';
  const response = await fetch('/api2/json/flow-control-dev/' + endpoint, operation ? {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      CSRFPreventionToken: window.parent.Proxmox?.CSRFPreventionToken ?? '',
    },
    body: JSON.stringify(state ? { payload: JSON.stringify(state) } : {}),
  } : {});
  const result = await response.json();
  if (!response.ok) throw Error(result.message ?? result.errors?.payload ?? 'PVE 流控请求失败');
  return JSON.parse(result.data);
}

async function startEmbedded() {
  syncing = true;
  try {
    await api('start');
    let lastError;
    for (let attempt = 0; attempt < 12; attempt++) {
      try { await syncState(); lastError = null; break; }
      catch (error) { lastError = error; }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (lastError) throw lastError;
    ready = true;
    mode = 'on';
    record('手动启动流控');
    render();
  } catch (error) {
    syncing = false;
    notify(error.message);
  }
}

function loadState(state) {
  revision = state.revision;
  mode = state.mode;
  data = state.config;
  realMode = state.real;
  serverError = state.lastError ?? '';
  actualRules = state.effective ?? {};
  if (realMode) {
    interfaces = state.interfaces;
    for (const [key, samples] of history) { if (samples.some(point => point.simulated)) history.delete(key); }
    if (!interfaces.some(nic => nic.key === selected)) selected = interfaces[0]?.key;
  }
  for (const nic of interfaces) {
    overrides.set(nic.key, state.overrides[nic.key] ?? {});
    const samples = history.get(nic.key) ?? [];
    if (realMode && nic.status !== 'mapped') samples.length = 0;
    const point = state.samples?.[nic.key];
    if (point && point.time !== samples.at(-1)?.time) samples.push(point);
    if (samples.length > 45) samples.shift();
    history.set(nic.key, samples);
  }
}
async function syncState() {
  loadState(await api('state'));
}
async function persist() {
  syncing = true;
  try {
    loadState(await api('update', { revision, mode, config: data, overrides: Object.fromEntries(overrides) }));
    update();
  } catch (error) {
    try { await syncState(); render(); }
    catch { ready = false; render(); }
    notify(error.message);
  } finally {
    syncing = false;
  }
}
function notify(message) {
  document.querySelector('#notice').textContent = message;
  clearTimeout(expiryNotice);
  expiryNotice = setTimeout(() => { document.querySelector('#notice').textContent = ''; }, 4500);
}
function record(message, nic) {
  data.logs.unshift({ time: Date.now(), message, target: nic?.key ?? null });
  data.logs.length = Math.min(data.logs.length, 150);
  notify(message);
  persist();
}
function minutes(value) {
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
}
function ranges(rule) {
  const start = minutes(rule.from);
  const end = minutes(rule.to);
  return start < end ? [[start, end]] : [[start, 1440], [0, end]];
}
function conflict(a, b) {
  return Object.keys(a.rates).some(direction => Object.hasOwn(b.rates, direction)) && ranges(a).some(([start, end]) =>
    ranges(b).some(([otherStart, otherEnd]) => start < otherEnd && otherStart < end));
}
function currentRule(nic, direction, now = Date.now()) {
  if (mode !== 'on') return { rate: null, source: mode === 'bypass' ? '紧急旁路' : '流控关闭' };
  if (realMode) {
    if (nic.status !== 'mapped') return { rate: null, source: '网卡不可用' };
    const rule = actualRules[nic.key]?.[direction];
    return rule ? { rate: rule.rate, source: { override: '一键限速', schedule: '定时任务', default: '默认策略' }[rule.source] } :
      { rate: null, source: '默认策略' };
  }
  const temporary = overrides.get(nic.key)[direction];
  if (temporary) return { rate: temporary.rate, source: '一键限速' };
  const minute = minutes(clock.format(now));
  const match = data.rules[nic.key].schedules.find(task =>
    task.enabled && Object.hasOwn(task.rates, direction) && ranges(task).some(([start, end]) => start <= minute && minute < end));
  return match ? { rate: match.rates[direction], source: '定时任务' } : { rate: null, source: '默认策略' };
}
const escapeHtml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const rateLabel = rate => rate === null ? '不限速' : rate + ' Mbps';
const getNic = () => interfaces.find(nic => nic.key === selected);
const target = nic => '<div class="target-chain"><strong>' + escapeHtml(nic.name) + ' · VMID ' + nic.vmid + '</strong><span>→</span><code>' +
  nic.nic + '</code><span>→</span><code>' + nic.tap + '</code><span>· 网桥</span><code>' + (nic.bridge ?? '—') + '</code></div>';
const heading = (title, description) => '<div class="page-head"><div><h1>' + title + '</h1><p>' + description + '</p></div><span class="pill" id="clock"></span></div>';
const effective = (nic, direction, prefix) => '<span id="' + prefix + '-' + nic.tap + '-' + direction + '"></span>';

function mapping(actionLabel) {
  return '<section class="panel"><div class="section-head"><div><h2>PCDN 虚拟机与限速网卡</h2>' +
    '<p>每行对应一张独立网卡。规则按 VMID 和网卡保存。</p></div><span class="pill blue">' +
    interfaces.length + (realMode ? ' 张网卡 · PVE 实况' : ' 张网卡 · 模拟数据') + '</span></div><div class="scroll"><table class="mapping"><thead><tr>' +
    '<th>PCDN 虚拟机</th><th>虚拟网卡</th><th>网桥</th><th>限速接口</th><th>当前上行</th><th>当前下行</th><th>操作</th></tr></thead><tbody>' +
    interfaces.map(nic => '<tr class="' + (selected === nic.key ? 'selected' : '') + '"><td class="vm-name">' + escapeHtml(nic.name) +
      '<small>VMID ' + nic.vmid + (realMode && nic.status !== 'mapped' ? ' · 网卡不可用' : '') + '</small></td><td><code class="chip">' + nic.nic + '</code></td><td><code>' + (nic.bridge ?? '—') +
      '</code></td><td><code>' + nic.tap + '</code></td><td>' + effective(nic, 'up', 'table') + '</td><td>' +
      effective(nic, 'down', 'table') + '</td><td><button class="select-vm" data-action="select" data-key="' + nic.key +
      '" aria-label="' + actionLabel + ' ' + escapeHtml(nic.name) + '" aria-pressed="' + (selected === nic.key) + '">' +
      (selected === nic.key && page !== 'overview' ? '已选中' : actionLabel) + '</button></td></tr>').join('') +
    '</tbody></table></div></section>';
}
function rateInput(direction, value = 0) {
  return '<label>' + directions[direction] + '（Mbps）<input name="' + direction +
    '" type="number" min="0" max="10000" step="1" value="' + value + '" required></label>';
}
function presetFor(nic) {
  return data.rules[nic.key].preset ?? { rates: { up: null, down: null } };
}
function ruleEditor(nic) {
  const preset = presetFor(nic);
  return '<div class="pad"><div class="rule-grid">' + Object.keys(directions).map(direction =>
    '<div class="rule"><h3>' + directions[direction] + '预设 · ' + rateLabel(preset.rates[direction]) +
    '</h3><p class="effective">当前生效 <strong>' + effective(nic, direction, 'detail') +
    '</strong></p><p class="muted">覆盖设置 <span id="temporary-' + direction + '"></span></p></div>'
  ).join('') + '</div><div class="fields"><button class="primary" type="button" data-action="apply-preset"' +
    (mode === 'on' ? '' : ' disabled') + '>一键限速</button>' +
    '<button type="button" data-action="clear">解除覆盖</button></div>' +
    '<details><summary>编辑限速预设</summary>' +
    '<form data-form="preset"><div class="fields">' + rateInput('up', preset.rates.up ?? 0) +
    rateInput('down', preset.rates.down ?? 0) + '<button type="submit">保存预设</button></div></form></details></div>';
}
function taskRate(task, direction) {
  return Object.hasOwn(task.rates, direction) ? rateLabel(task.rates[direction]) : '沿用其他规则';
}
function rateSummary(rates) {
  return Object.keys(rates).map(direction => directions[direction] + ' ' + rateLabel(rates[direction])).join('、');
}
function stateNotice() {
  return '<div class="notice-bar" id="state-notice" ' + (mode === 'on' ? 'hidden' : '') + '>' +
    (mode === 'bypass' ? '紧急旁路已启用。手动启动后恢复按规则运行。' : '流控已关闭。可保存规则，手动启动后才执行。') +
    (page === 'safety' ? '' : ' <button data-action="start">手动启动流控</button>') + '</div>';
}
const renderers = {
  overview: () => heading('运行总览', '查看 PCDN 网卡的限速状态。') + stateNotice() +
    '<div class="metrics"><div class="metric">目标网卡<strong>' + interfaces.length + ' 张</strong></div>' +
    '<div class="metric">当前上行限速<strong id="up-count"></strong></div><div class="metric">当前下行限速<strong id="down-count"></strong></div></div>' + mapping('配置限速'),
  limits: nic => heading('限速管理', '选择 PCDN 虚拟机，管理对应网卡的一键限速和定时任务。') +
    stateNotice() + mapping('选择') +
    '<section class="panel"><div class="section-head"><h2>网卡限速配置</h2>' + target(nic) + '</div>' +
    '<div class="section-head row-block"><div><h2>一键限速</h2><p>预设优先于定时规则，手动解除后恢复原策略。0 Mbps 表示不限速。</p></div></div>' +
    ruleEditor(nic) +
    '<div class="section-head row-block"><div><h2>定时任务</h2><p>按北京时间每日重复，支持跨午夜。0 Mbps 表示该时段不限速。</p></div></div>' +
    '<div class="scroll"><table><thead><tr><th>每日时段</th><th>上行</th><th>下行</th><th>操作</th></tr></thead><tbody>' +
    (data.rules[nic.key].schedules.map(task => '<tr><td><code>' + task.from +
      ' – ' + task.to + '</code>' + (task.from > task.to ? ' · 次日' : '') + '</td><td>' + taskRate(task, 'up') +
      '</td><td>' + taskRate(task, 'down') + '</td><td class="actions"><button data-action="toggle-task" data-id="' + task.id + '">' +
      (task.enabled ? '停用' : '启用') + '</button><button data-action="delete-task" data-id="' + task.id + '">删除</button></td></tr>').join('') ||
      '<tr><td colspan="4" class="muted">这张网卡暂无定时任务。</td></tr>') + '</tbody></table></div>' +
    '<form class="pad row-block" data-form="schedule"><h3>新建定时任务</h3><div class="fields">' +
    '<label>开始<input required name="from" type="time"></label><label>结束<input required name="to" type="time"></label>' +
    rateInput('up') + rateInput('down') +
    '<button class="primary" type="submit">添加任务</button></div><p class="error" id="schedule-error" role="alert"></p></form></section>',
  monitor: nic => heading('性能监控', '每 2 秒更新一次流量，按限速接口独立展示。') + mapping('选择') +
    '<div class="metrics"><div class="metric">上行流量<strong id="metric-up"></strong></div><div class="metric">下行流量<strong id="metric-down"></strong></div>' +
    '<div class="metric">样本数量<strong id="metric-samples"></strong></div></div><section class="panel"><div class="section-head"><h2>流量趋势</h2>' +
    target(nic) + '</div><div class="pad"><div class="legend"><strong>● 上行</strong><strong>● 下行</strong></div><div id="plot"></div></div></section>',
  log: () => heading('操作日志', '查看限速、定时与全局安全操作。时间采用北京时间。') +
    '<section class="panel"><div class="scroll"><table><thead><tr><th>时间</th><th>对象</th><th>操作</th></tr></thead><tbody>' +
    (data.logs.map(entry => {
      const nic = interfaces.find(item => item.key === entry.target);
      return '<tr><td><code>' + stamp.format(entry.time) + '</code></td><td>' +
        (nic ? nic.name + ' · ' + nic.vmid + ' / ' + nic.nic + ' · ' + nic.tap : '全局') + '</td><td>' + escapeHtml(entry.message) + '</td></tr>';
    }).join('') || '<tr><td colspan="3" class="muted">暂无操作记录。</td></tr>') + '</tbody></table></div></section>',
  safety: () => heading('安全设置', '在这里启动流控、停止流控或启用紧急旁路。') + stateNotice() +
    '<section class="panel"><div class="pad row-block"><h3>全局流控</h3><p class="muted">手动启动后，网卡规则开始执行。</p><div class="fields">' +
    '<button class="primary" data-action="start"' + (mode === 'on' ? ' disabled' : '') + '>手动启动流控</button>' +
    '<button data-action="stop"' + (mode !== 'on' ? ' disabled' : '') + '>停止流控</button></div></div>' +
    '<div class="pad row-block"><h3>紧急旁路</h3><p class="muted">解除本程序的所有上下行限速，直到再次手动启动。</p></div>' +
    '<div class="pad row-block"><h3>重启后手动启动</h3><p class="muted">模拟 PVE 重启会停止流控并清除临时覆盖，保留定时任务。所有规则等待人工启动。</p>' +
    '<div class="fields"><button data-action="reboot">模拟 PVE 重启</button></div></div></section>',
};

function render() {
  document.querySelector('#nav').innerHTML = pages.map(([key, label, symbol]) =>
    '<button data-action="page" data-page="' + key + '"' + (page === key ? ' aria-current="page"' : '') +
    '><span class="nav-icon" aria-hidden="true">' + symbol + '</span>' + label + '</button>').join('');
  document.querySelector('#crumb').textContent = pages.find(item => item[0] === page)[1];
  const engine = document.querySelector('#engine');
  engine.className = 'pill ' + ({ on: 'good', bypass: 'warn', off: '' })[mode];
  engine.textContent = ({ on: '● 流控运行中', bypass: '● 紧急旁路中', off: '○ 流控已关闭' })[mode];
  document.querySelector('#emergency').disabled = mode === 'bypass';
  const nic = getNic();
  document.querySelector('.sidebar-foot small').textContent = realMode ? '真实 PVE · 北京时间' : '模拟数据 · 北京时间';
  document.querySelector('.sidebar-foot b').textContent = realMode ? 'PVE 流控' : '本地模拟环境';
  main.innerHTML = (realMode && serverError ? '<p class="notice-bar" role="alert">' + escapeHtml(serverError) + '</p>' : '') +
    ((!nic && ['limits', 'monitor'].includes(page)) ?
      heading('网卡未连接', '当前白名单没有可显示的本地虚拟机网卡。') + stateNotice() : renderers[page](nic));
  if (realMode) main.querySelector('[data-action="reboot"]')?.closest('.row-block')?.remove();
  update();
}
function drawChart(samples) {
  const width = 740, origin = 50, right = 718, bottom = 173, chartHeight = 148;
  const max = Math.max(100, Math.ceil(Math.max(...samples.flatMap(s => [s.up, s.down])) / 50) * 50);
  const line = direction => samples.map((sample, index) =>
    (origin + index / Math.max(1, samples.length - 1) * (right - origin)) + ',' +
    (bottom - sample[direction] / max * chartHeight)).join(' ');
  return '<svg class="plot" viewBox="0 0 ' + width + ' 202" role="img" aria-label="上下行流量趋势，单位 Mbps">' +
    [0, 1, 2, 3, 4].map(i => {
      const y = bottom - i * chartHeight / 4;
      return '<line x1="' + origin + '" y1="' + y + '" x2="' + right + '" y2="' + y +
        '" stroke="#e1e7f0"/><text x="41" y="' + (y + 4) + '" text-anchor="end" fill="#596980" font-size="12">' +
        Math.round(max * i / 4) + '</text>';
    }).join('') + '<polyline points="' + line('down') + '" fill="none" stroke="#127653" stroke-width="2.5"/>' +
    '<polyline points="' + line('up') + '" fill="none" stroke="#155bd1" stroke-width="2.5"/>' +
    '<text x="50" y="196" fill="#596980" font-size="12">' + clock.format(samples[0].time) + '</text>' +
    '<text x="718" y="196" text-anchor="end" fill="#596980" font-size="12">' + clock.format(samples.at(-1).time) + '</text></svg>';
}
function text(id, value) {
  const node = document.getElementById(id);
  if (node && node.textContent !== value) node.textContent = value;
}
function update() {
  const now = Date.now();
  const nic = getNic();
  text('clock', '北京时间 ' + clock.format(now));
  for (const direction of Object.keys(directions)) {
    let count = 0;
    for (const item of interfaces) {
      const rule = currentRule(item, direction, now);
      count += Number(rule.rate !== null);
      text('table-' + item.tap + '-' + direction, rateLabel(rule.rate));
      text('detail-' + item.tap + '-' + direction, rateLabel(rule.rate) + ' · ' + rule.source);
    }
    text(direction + '-count', count + ' 张');
    const edit = nic && overrides.get(nic.key)?.[direction];
    text('temporary-' + direction, edit ? rateLabel(edit.rate) : '无');
  }
  const clear = main.querySelector('[data-action="clear"]');
  if (clear) clear.disabled = !Object.keys(overrides.get(nic.key)).length;
  if (page === 'monitor' && nic) {
    const samples = history.get(nic.key);
    const latest = samples.at(-1);
    text('metric-up', latest ? latest.up.toFixed(1) + ' Mbps' : '—');
    text('metric-down', latest ? latest.down.toFixed(1) + ' Mbps' : '—');
    text('metric-samples', String(samples.length));
    const plot = document.querySelector('#plot');
    if (plot) plot.innerHTML = samples.length ? drawChart(samples) : '<p class="muted">等待网卡流量样本。</p>';
  }
}
function sample() {
  const time = Date.now();
  for (const [index, nic] of interfaces.entries()) {
    const angle = time / 18500 + 1.3 * index;
    const samples = history.get(nic.key);
    samples.push({
      time, simulated: true,
      up: Math.min(135 + index * 19 + 46 * Math.sin(angle) + 12 * Math.cos(angle * 4), currentRule(nic, 'up', time).rate ?? Infinity),
      down: Math.min(75 + index * 10 + 24 * Math.cos(angle * 1.8), currentRule(nic, 'down', time).rate ?? Infinity),
    });
    if (samples.length > 45) samples.shift();
  }
  update();
}

document.addEventListener('submit', event => {
  const form = event.target;
  if (!form.dataset.form) return;
  event.preventDefault();
  if (!ready || syncing) return;
  const values = new FormData(form);
  const nic = getNic();
  const rates = { up: Number(values.get('up')) || null, down: Number(values.get('down')) || null };
  if (form.dataset.form === 'preset') {
    data.rules[nic.key].preset = { rates };
    record('保存一键限速预设，' + rateSummary(rates), nic);
    render();
    main.querySelector('summary')?.focus({ preventScroll: true });
    return;
  }
  const task = { id: String(Date.now()), rates, from: values.get('from'), to: values.get('to'), enabled: true };
  const schedules = data.rules[nic.key].schedules;
  if (task.from === task.to) return text('schedule-error', '开始和结束时间必须不同。');
  if (schedules.some(other => other.enabled && conflict(task, other))) {
    return text('schedule-error', '该时段与这张网卡已启用的定时任务重叠。');
  }
  schedules.push(task);
  record('新增定时任务 ' + task.from + '–' + task.to + '，' + rateSummary(rates), nic);
  render();
});
document.addEventListener('click', event => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  if (!ready && !syncing && embedded && button.dataset.action === 'start') {
    void startEmbedded();
    return;
  }
  if (!['page', 'select'].includes(button.dataset.action) && (!ready || syncing)) return;
  const nic = getNic();
  const tasks = nic ? data.rules[nic.key].schedules : [];
  const task = tasks.find(item => item.id === button.dataset.id);
  switch (button.dataset.action) {
    case 'page': page = button.dataset.page; break;
    case 'select':
      selected = button.dataset.key;
      if (page === 'overview') page = 'limits';
      break;
    case 'apply-preset': {
      if (mode !== 'on') return;
      const { rates } = presetFor(nic);
      overrides.set(nic.key, { up: { rate: rates.up }, down: { rate: rates.down } });
      record('一键限速，' + rateSummary(rates), nic);
      update();
      return;
    }
    case 'clear':
      overrides.set(nic.key, {});
      record('清除上下行临时设置', nic);
      break;
    case 'start': mode = 'on'; record('手动启动流控'); break;
    case 'stop': mode = 'off'; record('手动停止流控'); break;
    case 'bypass': mode = 'bypass'; record('启用紧急旁路，解除本程序限速'); break;
    case 'reboot':
      mode = 'off';
      for (const item of interfaces) overrides.set(item.key, {});
      record('模拟 PVE 重启，流控已关闭，等待手动启动');
      break;
    case 'toggle-task':
      if (!task) return;
      if (!task.enabled && tasks.some(other => other.enabled && conflict(task, other))) {
        notify('启用失败。该时段与这张网卡已启用的定时任务重叠。');
        return;
      }
      task.enabled = !task.enabled;
      record((task.enabled ? '启用' : '停用') + '定时任务 ' + task.from + '–' + task.to, nic);
      break;
    case 'delete-task':
      if (!task) return;
      tasks.splice(tasks.indexOf(task), 1);
      record('删除定时任务 ' + task.from + '–' + task.to, nic);
      break;
  }
  render();
  const focused = button.dataset.action === 'select' ? document.querySelector('.selected .select-vm') :
    button.dataset.action === 'page' ? document.querySelector('[aria-current="page"]') : null;
  focused?.focus({ preventScroll: true });
});
for (const nic of interfaces) {
  const now = Date.now();
  history.get(nic.key).push({ time: now - 2000, simulated: true, up: 105 + nic.vmid - 101, down: 64 });
}
const requestedPage = location.hash.slice(1);
if (pages.some(([key]) => key === requestedPage)) page = requestedPage;
sample();
render();
syncState().then(() => { ready = true; render(); }).catch(error => {
  if (!embedded) notify(error.message);
});
setInterval(update, 1000);
setInterval(async () => {
  if (!realMode) { sample(); return; }
  if (!ready || syncing) return;
  syncing = true;
  const before = JSON.stringify([revision, serverError, interfaces]);
  try {
    await syncState();
    if (JSON.stringify([revision, serverError, interfaces]) !== before) render();
    else update();
  } catch (error) { notify(error.message); }
  finally { syncing = false; }
}, 2000);

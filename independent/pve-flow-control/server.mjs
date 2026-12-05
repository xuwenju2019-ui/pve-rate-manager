import { createTelemetry } from './real/telemetry.mjs';
import { openRealRuntime } from './real/runtime.mjs';
import { effectivePolicies } from './policy.mjs';
import http from 'node:http';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const port = Number(process.env.PFC_PORT ?? 8787);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('PFC_PORT 必须在 1024–65535 之间');
const host = '127.0.0.1';
const socket = process.env.PFC_SOCKET;
const authority = socket ? 'pfc-internal' : host + ':' + port;
const base = dirname(fileURLToPath(import.meta.url));
const stateFile = resolve(process.env.PFC_STATE ?? resolve(base, 'data', 'config.json'));
const realRuntime = process.env.PFC_REAL === '1' ? await openRealRuntime(process.env) : null;
const keys = realRuntime ? [...realRuntime.allowed.keys()] : ['101/net1', '102/net1', '103/net1'];
const directions = ['up', 'down'];
const fallback = Object.fromEntries(keys.map(key => [key, { schedules: realRuntime ? [] : [
  { id: 'default', rates: { up: 40, down: null }, from: '00:10', to: '16:45', enabled: true },
] }]));
const state = { revision: 0, mode: 'off', overrides: {}, config: { rules: fallback, logs: [] } };
const rate = value => value === null || (Number.isInteger(value) && value >= 1 && value <= 10000);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const rates = value => isObject(value) && Object.keys(value).length > 0 &&
  Object.entries(value).every(([direction, limit]) => directions.includes(direction) && rate(limit));
const time = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
function ranges(task) {
  return task.from < task.to ? [[task.from, task.to]] : [[task.from, '24:00'], ['00:00', task.to]];
}
function nonOverlapping(tasks) {
  return tasks.every((task, i) => !task.enabled || !tasks.slice(i + 1).some(other =>
    other.enabled && directions.some(key => Object.hasOwn(task.rates, key) && Object.hasOwn(other.rates, key)) &&
    ranges(task).some(([start, end]) => ranges(other).some(([a, b]) => start < b && a < end))));
}
function validConfig(config) {
  return isObject(config?.rules) && Object.keys(config.rules).length === keys.length &&
    keys.every(key => {
      const item = config.rules[key];
      return Array.isArray(item?.schedules) && item.schedules.length <= 100 &&
        item.schedules.every(task => typeof task?.id === 'string' && /^[a-z0-9-]{1,45}$/i.test(task.id) &&
          rates(task.rates) && time(task.from) && time(task.to) && task.from !== task.to && typeof task.enabled === 'boolean') &&
        new Set(item.schedules.map(task => task.id)).size === item.schedules.length &&
        nonOverlapping(item.schedules) && (item.preset === undefined || rates(item.preset?.rates));
    }) && Array.isArray(config.logs) && config.logs.length <= 150 && config.logs.every(entry =>
      Number.isFinite(entry?.time) && Math.abs(entry.time) <= 8.64e15 && typeof entry.message === 'string' &&
      entry.message.length <= 500 && (entry.target === null || keys.includes(entry.target)));
}
function validOverrides(overrides) {
  return isObject(overrides) && Object.entries(overrides).every(([key, item]) =>
    keys.includes(key) && isObject(item) && Object.entries(item).every(([direction, setting]) =>
      directions.includes(direction) && isObject(setting) && rate(setting.rate)));
}
try {
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  if (realRuntime && saved?.rules && Array.isArray(saved.logs)) {
    saved.rules = Object.fromEntries(keys.map(key => [key, saved.rules[key] ?? fallback[key]]));
    saved.logs = saved.logs.filter(entry => entry.target === null || keys.includes(entry.target));
  }
  if (!validConfig(saved)) throw Error('配置校验失败');
  state.config = saved;
} catch (error) {
  if (error.code !== 'ENOENT') throw Error('无法读取配置，程序保持关闭。', { cause: error });
}

const assets = Object.fromEntries(await Promise.all([
  ['/', 'index.html', 'text/html'], ['/app.js', 'app.js', 'text/javascript'], ['/style.css','style.css','text/css'],
].map(async ([url, file, type]) => [url, { type, body: await readFile(resolve(base, 'public', file)) }])));
let writes = Promise.resolve();
let lastError = '';
let networks = realRuntime ? await realRuntime.discover() : null;
const listInterfaces = () => networks?.flatMap(vm => vm.nics.map(nic => ({ ...nic, vmid: vm.vmid, name: vm.name })));
const sampleLinks = createTelemetry();
let samples = {};
function snapshot() {
  return { ...state, effective: effectivePolicies(state), real: Boolean(realRuntime),
    interfaces: listInterfaces(), samples, lastError };
}
async function safeBypass(error) {
  console.error(error);
  lastError = error.message;
  state.mode = 'bypass';
  state.overrides = {};
  state.revision++;
  try { await realRuntime.controller.cleanup(); }
  catch (failure) {
    console.error(failure);
    lastError += '。规则清理未完成，请检查 pve-flow-control-dev 服务日志。';
  }
}

function reply(response, code, body) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}
async function readJson(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 262144) throw Error('配置太大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
const server = http.createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options','nosniff');
  response.setHeader('Cache-Control','no-store');
  response.setHeader('Content-Security-Policy',"default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  if (request.headers.host !== authority) return reply(response, 403, { error: '仅接受本机访问' });
  if (request.method === 'GET' && Object.hasOwn(assets, request.url)) {
    const asset = assets[request.url];
    return response.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' }).end(asset.body);
  }
  if (request.url !== '/api/state') return reply(response, 404, { error: '未找到请求的内容' });
  if (request.method === 'GET') return reply(response, 200, snapshot());
  if (request.method !== 'PUT' || request.headers.origin !== 'http://' + authority ||
      request.headers['content-type'] !== 'application/json') return reply(response, 403, { error: '拒绝跨站或不支持的请求' });
  let body;
  try { body = await readJson(request); }
  catch { return reply(response, 400, { error: '请求格式或大小无效' }); }
  if (!validConfig(body?.config) || !validOverrides(body.overrides) || !['off', 'on', 'bypass'].includes(body.mode)) {
    return reply(response, 422, { error: '配置无效，或同一网卡的定时规则存在重叠' });
  }
  const update = writes.then(async () => {
    if (body.revision !== state.revision) return reply(response, 409, { error: '配置已被另一个页面更新' });
    const changed = JSON.stringify(body.config) !== JSON.stringify(state.config);
    if (realRuntime) {
      try {
        await realRuntime.controller.reconcile(body);
        lastError = '';
      } catch (error) {
        await safeBypass(error);
        return reply(response, 409, { error: lastError });
      }
    }
    try {
      if (changed) {
        await mkdir(dirname(stateFile), { recursive: true });
        await writeFile(stateFile + '.tmp', JSON.stringify(body.config, null, 2) + '\n', { mode: 0o600 });
        await rename(stateFile + '.tmp', stateFile);
      }
    } catch (error) {
      if (realRuntime) await safeBypass(error);
      return reply(response, 500, { error: '无法保存，未提交本次状态变更' });
    }
    state.config = body.config;
    state.mode = body.mode;
    state.overrides = body.overrides;
    state.revision++;
    reply(response, 200, snapshot());
  });
  writes = update.catch(() => {});
  try { await update; }
  catch (error) {
    console.error(error);
    if (!response.headersSent) reply(response, 500, { error: '流控服务内部错误' });
  }
});
if (realRuntime) {
  let scheduled = false;
  const timer = setInterval(() => {
    if (scheduled) return;
    scheduled = true;
    const refresh = writes.then(async () => {
      try {
        networks = await realRuntime.discover();
        samples = await sampleLinks(listInterfaces());
        if (state.mode === 'on') await realRuntime.controller.reconcile(state);
      } catch (error) { if (state.mode === 'on') await safeBypass(error); else console.error(error); }
    });
    writes = refresh.finally(() => { scheduled = false; });
  }, 2000).unref();
  const stop = () => {
    clearInterval(timer);
    server.close();
    writes.then(() => realRuntime.controller.cleanup()).then(
      () => process.exit(0), error => { console.error(error); process.exit(1); });
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (socket) {
  if (realRuntime) {
    try {
      if (!(await lstat(socket)).isSocket()) throw Error('The service socket path is already occupied');
      await unlink(socket);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  server.listen(socket);
} else server.listen(port, host, () => console.log('PVE Flow Control · http://' + authority));

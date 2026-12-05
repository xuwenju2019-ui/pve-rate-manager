import { basename, join, resolve } from 'node:path';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const missing = error => error.code === 'ENOENT' || error.code === 'ENODEV';
const positiveInt = value => /^\d+$/.test(value) && Number(value) > 0 ? Number(value) : null;
const ifaceName = value => typeof value === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,14}$/.test(value);

export function parseQemuConfig(content) {
  const nics = new Map();
  let name = null;
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break; // PENDING and snapshot sections are not running configuration.
    const match = /^([a-z][a-z0-9]*):\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, value] = match;
    if (key === 'name') name = value;
    if (!/^net(?:0|[1-9]\d?)$/.test(key)) continue;
    if (nics.has(key)) throw Error('Duplicate VM network entry: ' + key);
    const options = new Map(value.split(',').map(option => option.split('=', 2)));
    const bridge = options.get('bridge');
    const rate = options.get('rate');
    nics.set(key, {
      nic: key,
      index: Number(key.slice(3)),
      bridge: ifaceName(bridge) ? bridge : null,
      pveRate: rate ?? null,
      linkDown: options.get('link_down') === '1',
    });
  }
  return { name, nics: [...nics.values()].sort((a, b) => a.index - b.index) };
}

async function readText(file) {
  try { return (await readFile(file, 'utf8')).trim(); }
  catch (error) { if (missing(error)) return ''; throw error; }
}
async function directory(file) {
  try { return (await stat(file)).isDirectory(); }
  catch (error) { if (missing(error)) return false; throw error; }
}
async function master(netDir, name) {
  try { return basename(await realpath(join(netDir, name, 'master'))); }
  catch (error) { if (missing(error)) return null; throw error; }
}

async function inspect(netDir, vmid, nic) {
  const tap = 'tap' + vmid + 'i' + nic.index;
  const file = attribute => join(netDir, tap, attribute);
  const ifindex = positiveInt(await readText(file('ifindex')));
  const tunFlags = await readText(file('tun_flags'));
  const liveMaster = ifindex ? await master(netDir, tap) : null;
  const result = { key: vmid + '/' + nic.nic, ...nic, tap, ifindex, liveMaster };
  const output = (status, topology = null) => ({ ...result, status, topology });
  if (!ifindex) return output('tap_offline');
  if (!/^0x[0-9a-f]+$/i.test(tunFlags) || (Number(tunFlags) & 3) !== 2) return output('not_a_tap');
  if (nic.linkDown) return output('admin_link_down');
  if (!nic.bridge || !await directory(join(netDir, nic.bridge, 'bridge'))) return output('unsupported_bridge');
  if (nic.pveRate !== null && (!/^\d+(?:\.\d+)?$/.test(nic.pveRate) || Number(nic.pveRate) !== 0)) {
    return output('pve_rate_configured');
  }
  let topology = null;
  if (liveMaster === nic.bridge) topology = 'direct';
  const firewallBridge = 'fwbr' + vmid + 'i' + nic.index;
  const firewallPort = 'fwpr' + vmid + 'p' + nic.index;
  if (liveMaster === firewallBridge &&
      await master(netDir, firewallPort) === nic.bridge &&
      await master(netDir, 'fwln' + vmid + 'i' + nic.index) === firewallBridge) {
    topology = 'pve_firewall_bridge';
  }
  if (!topology) return output('unknown_attachment');
  if (positiveInt(await readText(file('ifindex'))) !== ifindex) return output('tap_changed');
  return output('mapped', topology);
}

export async function inventory({ configDir = '/etc/pve/local/qemu-server', netDir = '/sys/class/net' } = {}) {
  const files = (await readdir(configDir)).filter(name => /^[1-9]\d{2,8}\.conf$/.test(name)).sort((a, b) => parseInt(a) - parseInt(b));
  const vms = [];
  for (const filename of files) {
    const file = join(configDir, filename);
    let config;
    try {
      if (!(await lstat(file)).isFile()) continue;
      config = parseQemuConfig(await readFile(file, 'utf8'));
    } catch (error) {
      if (missing(error)) continue; // VM moved or removed during this read.
      throw error;
    }
    const vmid = Number(filename.slice(0, -5));
    const nics = await Promise.all(config.nics.map(nic => inspect(netDir, vmid, nic)));
    vms.push({ vmid, name: config.name ?? 'VM ' + vmid, nics });
  }
  return vms;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify({ readOnly: true, vms: await inventory() }, null, 2)); }
  catch (error) { console.error('PVE 网卡识别失败：' + error.message); process.exitCode = 1; }
}

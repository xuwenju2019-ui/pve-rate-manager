import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const pref = 48122;
const handle = 168;
const commands = { ip: '/usr/sbin/ip', tc: '/usr/sbin/tc' };
export async function runCommand(tool, args) {
  const { stdout } = await execute(commands[tool], args, {
    timeout: 4000, maxBuffer: 1024 * 1024,
    env: { PATH: '/usr/sbin:/usr/bin', LANG: 'C' },
  });
  return stdout;
}

export function targetFor(nic, direction) {
  const match = /^([1-9]\d{2,8})\/net(0|[1-9]\d?)$/.exec(nic.key);
  if (!match || !['up', 'down'].includes(direction) ||
      nic.tap !== 'tap' + match[1] + 'i' + match[2] ||
      !Number.isSafeInteger(nic.ifindex) || nic.ifindex <= 0) throw Error('Invalid TAP target');
  const key = nic.key + '/' + direction;
  return {
    key, tap: nic.tap, ifindex: nic.ifindex, direction,
    hook: direction === 'up' ? 'ingress' : 'egress',
    ifb: 'pfc' + createHash('sha256').update(key).digest('hex').slice(0, 11),
    alias: 'pve-flow-control:' + key + ':' + nic.ifindex,
  };
}

export async function linkIndex(name) {
  try { return Number((await readFile('/sys/class/net/' + name + '/ifindex', 'utf8')).trim()); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENODEV') return null; throw error; }
}

export function createDriver({ run = runCommand, index = linkIndex } = {}) {
  const ip = args => run('ip', args);
  const tc = args => run('tc', args);
  const json = async (command, args) => {
    const result = JSON.parse(await command(['-j', ...args]));
    if (!Array.isArray(result)) throw Error('Unexpected network command output');
    return result;
  };
  async function ownedIfb(target) {
    const initial = await index(target.ifb);
    if (!initial) return null;
    const [link] = await json(ip, ['-d', 'link', 'show', 'dev', target.ifb]);
    if (link?.ifalias !== target.alias || link?.linkinfo?.info_kind !== 'ifb' || link.ifindex !== initial) {
      throw Error('IFB ownership check failed: ' + target.ifb);
    }
    return initial;
  }
  const filterArgs = target => ['dev', target.tap, target.hook, 'protocol', 'all', 'pref', String(pref), 'handle', String(handle), 'matchall'];
  const filters = (tap, hook) => json(tc, ['filter', 'show', 'dev', tap, hook]);
  const ownedFilter = (filter, target) => filter.kind === 'matchall' && Number(filter.pref) === pref &&
    Number(filter.options?.handle) === handle && filter.options.actions?.length === 1 &&
    filter.options.actions[0].kind === 'mirred' && filter.options.actions[0].to_dev === target.ifb &&
    filter.options.actions[0].mirred_action === 'redirect';

  async function ensureHook(target) {
    const queues = await json(tc, ['qdisc', 'show', 'dev', target.tap]);
    const hasIngress = queues.some(queue => queue.kind === 'ingress');
    const clsact = queues.find(queue => queue.kind === 'clsact');
    if (hasIngress || clsact?.ingress_block || clsact?.egress_block) throw Error('Existing shared traffic control hook');
    if (!clsact) await tc(['qdisc', 'add', 'dev', target.tap, 'clsact']);
    const existing = (await filters(target.tap, target.hook)).filter(entry => entry.options);
    if (existing.some(entry => !ownedFilter(entry, target))) throw Error('Existing traffic control rules on ' + target.tap);
    return existing.some(entry => ownedFilter(entry, target));
  }

  return {
    async verify(target) {
      if (await index(target.tap) !== target.ifindex || !await ownedIfb(target)) return false;
      const existing = (await filters(target.tap, target.hook)).filter(entry => entry.options);
      const queues = await json(tc, ['qdisc', 'show', 'dev', target.ifb]);
      return existing.length === 1 && ownedFilter(existing[0], target) &&
        queues.some(queue => queue.kind === 'tbf' && queue.handle === '1:');
    },
    async apply(target, rate) {
      if (!Number.isSafeInteger(rate) || rate < 1 || rate > 10000) throw Error('Invalid rate');
      if (await index(target.tap) !== target.ifindex) throw Error('TAP was replaced: ' + target.tap);
      const attached = await ensureHook(target);
      let owner = await ownedIfb(target);
      if (!owner && attached) throw Error('Redirect target is unavailable: ' + target.ifb);
      if (!owner) {
        await ip(['link', 'add', 'name', target.ifb, 'alias', target.alias, 'type', 'ifb']);
        owner = await ownedIfb(target);
        if (!owner) throw Error('IFB could not be verified');
      }
      await ip(['link', 'set', 'dev', target.ifb, 'up']);
      const burst = Math.max(16 * 1024, Math.ceil(rate * 625));
      await tc(['qdisc', attached ? 'change' : 'add', 'dev', target.ifb, 'root', 'handle', '1:', 'tbf',
        'rate', rate + 'mbit', 'burst', burst + 'b', 'latency', '20ms']);
      if (await index(target.tap) !== target.ifindex || await ownedIfb(target) !== owner) throw Error('Interface changed while configuring');
      if (!attached) await tc(['filter', 'add', ...filterArgs(target), 'skip_hw', 'action', 'mirred', 'egress', 'redirect', 'dev', target.ifb]);
      if (!(await filters(target.tap, target.hook)).some(entry => ownedFilter(entry, target))) {
        throw Error('Could not verify the redirect for ' + target.tap);
      }
    },
    async remove(target) {
      const owner = await ownedIfb(target);
      if (await index(target.tap) === target.ifindex) {
        const queues = await json(tc, ['qdisc', 'show', 'dev', target.tap]);
        if (queues.some(queue => queue.kind === 'clsact')) {
          const existing = await filters(target.tap, target.hook);
          if (existing.some(entry => ownedFilter(entry, target))) {
            if (await index(target.tap) !== target.ifindex) throw Error('TAP changed during cleanup');
            await tc(['filter', 'del', ...filterArgs(target)]);
            if ((await filters(target.tap, target.hook)).some(entry => ownedFilter(entry, target))) throw Error('Redirect was not removed');
          }
        }
      }
      if (owner && await ownedIfb(target) === owner) await ip(['link', 'del', 'dev', target.ifb]);
    },
  };
}

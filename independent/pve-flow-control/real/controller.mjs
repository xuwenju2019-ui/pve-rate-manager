import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { effectivePolicies } from '../policy.mjs';
import { inventory } from '../pve/inventory.mjs';
import { createDriver, targetFor } from './tc-driver.mjs';

const directions = ['up', 'down'];
export function plannedTargets(state, networks, now = Date.now()) {
  const policy = effectivePolicies(state, now);
  const result = [];
  for (const vm of networks) {
    for (const nic of vm.nics) {
      if (!Object.hasOwn(policy, nic.key)) continue;
      for (const direction of directions) {
        const rate = policy[nic.key][direction].rate;
        if (rate === null) continue;
        if (nic.status === 'tap_offline') continue;
        if (nic.status !== 'mapped') throw Error(nic.key + ': ' + nic.status);
        result.push({ target: targetFor(nic, direction), rate });
      }
    }
  }
  return result;
}

function verifiedTarget(entry) {
  if (!entry || typeof entry.key !== 'string') throw Error('Invalid recovery entry');
  const [vmid, nic, direction] = entry.key.split('/');
  const target = targetFor({ key: vmid + '/' + nic, tap: entry.tap, ifindex: entry.ifindex }, direction);
  if (target.key !== entry.key || target.ifb !== entry.ifb || target.alias !== entry.alias) throw Error('Invalid recovery identity');
  return target;
}

export async function createController({ journalFile, driver = createDriver(), discover = inventory }) {
  if (!journalFile) throw Error('A recovery journal path is required');
  const owned = new Map();
  const rates = new Map();
  try {
    const previous = JSON.parse(await readFile(journalFile, 'utf8'));
    if (!Array.isArray(previous) || previous.length > 2048) throw Error('Invalid recovery journal');
    for (const entry of previous) {
      const target = verifiedTarget(entry);
      if (owned.has(target.key)) throw Error('Duplicate recovery identity');
      owned.set(target.key, target);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const persist = async () => {
    await mkdir(dirname(journalFile), { recursive: true, mode: 0o700 });
    await writeFile(journalFile + '.new', JSON.stringify([...owned.values()]), { mode: 0o600, flush: true });
    await rename(journalFile + '.new', journalFile);
  };
  let pending = Promise.resolve();
  const serialize = operation => {
    const work = pending.then(operation);
    pending = work.catch(() => {});
    return work;
  };

  async function remove(target) {
    await driver.remove(target);
    rates.delete(target.key);
    owned.delete(target.key);
    await persist();
  }
  async function cleanup() {
    const errors = [];
    for (const target of [...owned.values()]) {
      try { await remove(target); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Some owned rules could not be removed');
  }
  return {
    cleanup: () => serialize(cleanup),
    async reconcile(state, now) {
      return serialize(async () => {
        if (state.mode !== 'on') return cleanup();
        try {
          const plan = plannedTargets(state, await discover(), now);
          const wanted = new Map(plan.map(item => [item.target.key, item]));
          for (const current of [...owned.values()]) {
            if (wanted.get(current.key)?.target.ifindex !== current.ifindex) await remove(current);
          }
          for (const { target, rate } of plan) {
            if (rates.get(target.key) === rate) {
              if (!await driver.verify(target)) throw Error('Live traffic control rule changed: ' + target.tap);
              continue;
            }
            owned.set(target.key, target);
            await persist();
            await driver.apply(target, rate);
            rates.set(target.key, rate);
          }
        } catch (error) {
          try { await cleanup(); }
          catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Flow Control stopped; rollback is incomplete'); }
          throw error;
        }
      });
    },
  };
}

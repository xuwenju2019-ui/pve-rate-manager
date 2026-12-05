import { readFile } from 'node:fs/promises';
import { inventory } from '../pve/inventory.mjs';
import { createController } from './controller.mjs';

export async function openRealRuntime(env) {
  if (process.platform !== 'linux' || !env.PFC_SOCKET || !env.PFC_TARGETS || !env.PFC_JOURNAL || !env.PFC_STATE) {
    throw Error('Real flow control requires Linux, a private socket, a separate state file, an allowlist and a recovery journal');
  }
  const input = JSON.parse(await readFile(env.PFC_TARGETS, 'utf8'));
  if (!Array.isArray(input) || input.length < 1 || input.length > 16 || input.some(item =>
    !item || !/^([1-9]\d{2,8})\/net(0|[1-9]\d?)$/.test(item.key) ||
    !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,14}$/.test(item.bridge))) throw Error('Invalid real TAP allowlist');
  const allowed = new Map(input.map(item => [item.key, item.bridge]));
  if (allowed.size !== input.length) throw Error('Duplicate real TAP allowlist entry');
  const discover = async () => {
    const vms = await inventory();
    return vms.map(vm => ({ ...vm, nics: vm.nics.filter(nic => allowed.has(nic.key)).map(nic =>
      nic.bridge === allowed.get(nic.key) ? nic : { ...nic, status: 'different_allowed_bridge' }) }));
  };
  const controller = await createController({ journalFile: env.PFC_JOURNAL, discover });
  await controller.cleanup();
  return { allowed, discover, controller };
}

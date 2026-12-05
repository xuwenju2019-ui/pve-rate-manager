import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inventory, parseQemuConfig } from './inventory.mjs';

test('reads active NICs only, sorted by numeric index', () => {
  const config = parseQemuConfig('name: PCDN-A\nnet10: virtio=A,bridge=vmbr2\nnet1: virtio=B,bridge=vmbr1\n[PENDING]\nnet1: virtio=C,bridge=vmbr9\n[old]\nnet0: virtio=D,bridge=vmbr8\n');
  assert.equal(config.name, 'PCDN-A');
  assert.deepEqual(config.nics.map(nic => [nic.nic, nic.bridge]), [['net1', 'vmbr1'], ['net10', 'vmbr2']]);
  assert.throws(() => parseQemuConfig('net1: virtio=A\nnet1: virtio=B\n'), /Duplicate/);
});

test('isolates VM TAPs and detects direct, firewall, offline and conflicting links', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pfc-inventory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configDir = join(root, 'config');
  const netDir = join(root, 'net');
  await Promise.all([mkdir(configDir), mkdir(netDir)]);
  const nic = 'net1: virtio=52:54:00:00:00:01,bridge=vmbr1';
  for (const vmid of [101, 102, 103, 104, 105, 106]) {
    await writeFile(join(configDir, vmid + '.conf'), nic + (vmid === 105 ? ',rate=5' : '') + '\n');
  }
  for (const bridge of ['vmbr1', 'vmbr2', 'fwbr102i1']) {
    await mkdir(join(netDir, bridge, 'bridge'), { recursive: true });
  }
  async function attach(name, bridge) {
    await mkdir(join(netDir, name), { recursive: true });
    await symlink(join(netDir, bridge), join(netDir, name, 'master'), 'junction');
  }
  async function tap(vmid, bridge, flags = '0x1002') {
    const name = 'tap' + vmid + 'i1';
    await attach(name, bridge);
    await writeFile(join(netDir, name, 'ifindex'), String(vmid + 100));
    await writeFile(join(netDir, name, 'tun_flags'), flags);
  }
  await tap(101, 'vmbr1');
  await tap(102, 'fwbr102i1');
  await attach('fwpr102p1', 'vmbr1');
  await attach('fwln102i1', 'fwbr102i1');
  await tap(104, 'vmbr2');
  await tap(105, 'vmbr1');
  await tap(106, 'vmbr1', '0x1001');

  const result = (await inventory({ configDir, netDir })).map(vm => vm.nics[0]);
  assert.deepEqual(result.map(item => item.status), [
    'mapped', 'mapped', 'tap_offline', 'unknown_attachment', 'pve_rate_configured', 'not_a_tap',
  ]);
  assert.deepEqual(result.slice(0, 2).map(item => [item.key, item.tap, item.topology]), [
    ['101/net1', 'tap101i1', 'direct'], ['102/net1', 'tap102i1', 'pve_firewall_bridge'],
  ]);
});

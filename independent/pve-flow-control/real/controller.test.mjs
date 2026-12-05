import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createController, plannedTargets } from './controller.mjs';
import { createDriver, targetFor } from './tc-driver.mjs';

const mapped = { key: '101/net1', tap: 'tap101i1', ifindex: 88, status: 'mapped' };
const at = Date.parse('2026-12-05T10:00:00+08:00');
const state = { mode: 'on', overrides: {}, config: { rules: {
  '101/net1': { schedules: [{ from: '00:10', to: '16:45', enabled: true, rates: { up: 40, down: 25 } }] },
} } };
const network = (...nics) => [{ nics }];
test('plans exact TAP directions and keeps zero override and disabled policy off the fast path', () => {
  const plan = plannedTargets(state, network(mapped, { key: '102/net1', status: 'pve_rate_configured' }), at);
  assert.deepEqual(plan.map(item => [item.target.hook, item.rate]), [['ingress', 40], ['egress', 25]]);
  const overrides = { '101/net1': { up: { rate: null } } };
  assert.deepEqual(plannedTargets({ ...state, overrides }, network(mapped), at).map(item => item.target.hook), ['egress']);
  assert.deepEqual(plannedTargets({ ...state, mode: 'bypass' }, network(mapped), at), []);
  assert.deepEqual(plannedTargets(state, network({ ...mapped, status: 'tap_offline' }), at), []);
  assert.throws(() => plannedTargets(state, network({ ...mapped, status: 'pve_rate_configured' }), at), /pve_rate_configured/);
  assert.throws(() => targetFor({ ...mapped, tap: 'vmbr1' }, 'up'), /Invalid TAP/);
});

test('journals before mutation and removes both directions on partial failure', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pfc-exec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journalFile = join(root, 'owned.json');
  const removed = [];
  const driver = {
    async apply(target) {
      const saved = JSON.parse(await readFile(journalFile, 'utf8'));
      assert.ok(saved.some(entry => entry.key === target.key));
      if (target.direction === 'down') throw Error('kernel rejected downlink');
    },
    async remove(target) { removed.push(target.key); },
  };
  const flow = await createController({ journalFile, driver, discover: async () => network(mapped) });
  await assert.rejects(flow.reconcile(state, at), /rejected downlink/);
  assert.deepEqual(removed, ['101/net1/up', '101/net1/down']);
  assert.deepEqual(JSON.parse(await readFile(journalFile, 'utf8')), []);
});

test('restart loads owned entries for cleanup without reapplying traffic policy', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pfc-restart-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journalFile = join(root, 'owned.json');
  const actions = [];
  const driver = {
    async apply(target, rate) { actions.push(['apply', target.key, rate]); },
    async remove(target) { actions.push(['remove', target.key]); },
    async verify() { return true; },
  };
  const first = await createController({ journalFile, driver, discover: async () => network(mapped) });
  await first.reconcile(state, at);
  await first.reconcile(state, at);
  const restarted = await createController({ journalFile, driver, discover: async () => network(mapped) });
  await restarted.cleanup();
  assert.deepEqual(actions, [
    ['apply', '101/net1/up', 40], ['apply', '101/net1/down', 25],
    ['remove', '101/net1/up'], ['remove', '101/net1/down'],
  ]);
});

test('driver rejects a changed TAP and never touches existing foreign filters', async () => {
  const target = targetFor(mapped, 'up');
  const calls = [];
  const run = async (tool, args) => {
    calls.push([tool, args]);
    if (args[1] === 'qdisc') return JSON.stringify([{ kind: 'clsact' }]);
    if (args[1] === 'filter') return JSON.stringify([{ kind: 'bpf', options: {} }]);
    throw Error('Unexpected mutation');
  };
  const moved = createDriver({ run, index: async () => 99 });
  await assert.rejects(moved.apply(target, 40), /replaced/);
  assert.equal(calls.length, 0);
  const foreign = createDriver({ run, index: async () => mapped.ifindex });
  await assert.rejects(foreign.apply(target, 40), /Existing traffic control rules/);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(([, args]) => args.includes('show')));
});

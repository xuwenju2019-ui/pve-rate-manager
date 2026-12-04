import test from 'node:test';
import assert from 'node:assert/strict';
import { effectivePolicies } from './policy.mjs';

const at = time => Date.parse('2026-12-04T' + time + ':00+08:00');
const weekdays = [{ from: '00:10', to: '16:45', rates: { up: 40, down: null }, enabled: true }];
const rules = { '101/net1': { schedules: weekdays }, '102/net1': { schedules: weekdays } };
const evaluate = (time, mode = 'on', overrides = {}) => effectivePolicies({ config: { rules }, mode, overrides }, at(time));

test('北京时间限速窗口包含开始、排除结束', () => {
  assert.equal(evaluate('00:09')['101/net1'].up.rate, null);
  assert.equal(evaluate('00:10')['101/net1'].up.rate, 40);
  assert.equal(evaluate('16:44')['101/net1'].up.rate, 40);
  assert.equal(evaluate('16:45')['101/net1'].up.rate, null);
});

test('一键不限速优先于定时策略，并按网卡隔离', () => {
  const state = evaluate('10:00', 'on', { '101/net1': { up: { rate: null }, down: { rate: 25 } } });
  assert.deepEqual(state['101/net1'], { up: { rate: null, source: 'override' }, down: { rate: 25, source: 'override' } });
  assert.equal(state['102/net1'].up.rate, 40);
  assert.equal(state['102/net1'].down.rate, null);
});

test('关闭与旁路的优先级高于一键预设', () => {
  for (const mode of ['off','bypass']) {
    assert.deepEqual(evaluate('10:00', mode, { '101/net1': { up: { rate: 19 } } })['101/net1'].up, { rate: null, source: mode });
  }
});

test('跨午夜的规则在结束时间停止', () => {
  const state = { mode: 'on', overrides: {}, config: { rules: {
    '101/net1': { schedules: [{ from: '20:30', to: '02:00', rates: { up: 55 }, enabled: true }] }
  } } };
  for (const time of ['20:30', '01:59']) {
    assert.equal(effectivePolicies(state, at(time))['101/net1'].up.rate, 55);
  }
  assert.equal(effectivePolicies(state, at('02:00'))['101/net1'].up.rate, null);
});

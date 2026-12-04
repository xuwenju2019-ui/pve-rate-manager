const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function effectivePolicies(state, now = Date.now()) {
  const time = clock.format(now);
  return Object.fromEntries(Object.entries(state.config.rules).map(([key, nic]) => [
    key, Object.fromEntries(['up', 'down'].map(direction => {
      if (state.mode !== 'on') return [direction, { rate: null, source: state.mode }];
      const override = state.overrides[key]?.[direction];
      if (override) return [direction, { rate: override.rate, source: 'override' }];
      const task = nic.schedules.find(item => item.enabled && Object.hasOwn(item.rates, direction) &&
        (item.from < item.to ? item.from <= time && time < item.to : time >= item.from || time < item.to));
      return [direction, task ? { rate: task.rates[direction], source: 'schedule' } : { rate: null, source: 'default' }];
    })),
  ]));
}

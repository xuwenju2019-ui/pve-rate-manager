import { readFile } from 'node:fs/promises';

export function createTelemetry() {
  let previous = new Map();
  return async interfaces => {
    const timestamp = Date.now();
    const next = new Map();
    const samples = {};
    await Promise.all(interfaces.map(async nic => {
      if (nic.status !== 'mapped' || !/^tap[1-9]\d{2,8}i\d{1,2}$/.test(nic.tap)) return;
      const base = '/sys/class/net/' + nic.tap + '/';
      try {
        const files = ['statistics/rx_bytes', 'statistics/tx_bytes', 'ifindex'];
        const [rx, tx, ifindex] = await Promise.all(files.map(file => readFile(base + file, 'utf8')));
        if (Number(ifindex) !== nic.ifindex) return;
        const value = { up: BigInt(rx.trim()), down: BigInt(tx.trim()), timestamp, ifindex: nic.ifindex };
        const before = previous.get(nic.key);
        next.set(nic.key, value);
        if (!before || before.ifindex !== value.ifindex || before.timestamp >= timestamp ||
            before.up > value.up || before.down > value.down) return;
        const factor = 8000 / ((timestamp - before.timestamp) * 1000000);
        samples[nic.key] = { time: timestamp, up: Number(value.up - before.up) * factor,
          down: Number(value.down - before.down) * factor };
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENODEV') throw error;
      }
    }));
    previous = next;
    return samples;
  };
}

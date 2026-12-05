import { createController } from './controller.mjs';

try {
  if (process.platform !== 'linux') throw Error('Cleanup requires Linux');
  const controller = await createController({ journalFile: process.env.PFC_JOURNAL });
  await controller.cleanup();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}

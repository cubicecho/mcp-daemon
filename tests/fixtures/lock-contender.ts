// A process that takes a lock when told to, for tests of many processes after one lock.
import { acquireLock, statePaths } from '../../src/state.ts';

process.on('message', async (dir: string) => {
  const taken = await acquireLock(statePaths(dir));
  process.send?.('lock' in taken);
});
process.send?.(true);

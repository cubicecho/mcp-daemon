// The echo app, held back until a file appears: a start that comes late.
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

/** How often it looks for the file. */
const LOOK_MS = 20;

const goFile = process.env.ECHO_APP_GO ?? '';
writeFileSync(`${goFile}.pid`, String(process.pid));
while (existsSync(goFile) === false) {
  await sleep(LOOK_MS);
}
await import('./echo-app.ts');

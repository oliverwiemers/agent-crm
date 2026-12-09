// Placeholder until Task 5 replaces it with the real argv -> registry front end.
import { VERSION } from './version.ts';

process.stdout.write(JSON.stringify({ ok: true, data: { version: VERSION } }) + '\n');

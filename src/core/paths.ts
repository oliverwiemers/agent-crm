import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Paths } from './types.ts';

// src/core/paths.ts -> repo root
const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function resolvePaths(env: Record<string, string | undefined>): Paths {
  const override = env.ACRM_HOME;
  const home = override ? resolve(override) : join(env.HOME || homedir(), '.agent-crm');
  return {
    home,
    appDir: APP_DIR,
    dbPath: join(home, 'crm.db'),
    secretsDir: join(home, 'secrets'),
    backupsDir: join(home, 'backups'),
    exportsDir: join(home, 'exports'),
  };
}

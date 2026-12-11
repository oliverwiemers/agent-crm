import { join } from 'node:path';
import { shellWord } from './shell.ts';
import type { Runtime } from './types.ts';

/** The launcher script in the app directory: the one command line every hint and doctor fix is written against. */
export const launcherPath = (rt: Runtime): string => join(rt.paths.appDir, 'bin', 'acrm');

/**
 * The manual update: `acrm update` cannot start on a database newer than the code, and is refused with every other write while the
 * triggers do not match.
 */
export const pullCommand = (rt: Runtime): string => `update the code by hand with: git -C ${shellWord(rt.paths.appDir)} pull --ff-only`;
export const newerHint = (rt: Runtime): string => `${pullCommand(rt)}, then run the command that failed again`;

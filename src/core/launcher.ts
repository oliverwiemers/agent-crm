import { join } from 'node:path';
import type { Runtime } from './types.ts';

/** The launcher script in the app directory: the one command line every hint and doctor fix is written against. */
export const launcherPath = (rt: Runtime): string => join(rt.paths.appDir, 'bin', 'acrm');

import { spawn } from 'node:child_process';
import { realGateway } from '../email/gateway.ts';
import { systemClock } from './clock.ts';
import { randomIds } from './ids.ts';
import { resolvePaths } from './paths.ts';
import type { Deps, Runtime } from './types.ts';

/** Opens an http(s) URL in the person's browser. False when there is no browser to open (an unknown platform, or Linux without a display). */
function browserOpener(env: Record<string, string | undefined>): (url: string) => boolean {
  return (url) => {
    if (!/^https?:\/\//.test(url)) return false;
    const command = process.platform === 'darwin' ? 'open' : process.platform === 'linux' && (env.DISPLAY || env.WAYLAND_DISPLAY) ? 'xdg-open' : null;
    if (command === null) return false;
    try {
      const child = spawn(command, [url], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return child.pid !== undefined;
    } catch {
      return false;
    }
  };
}

/** Starts `node <args>` in the background, detached, with no stdio: nothing it writes reaches our stdout. */
function detachedSpawner(env: Record<string, string | undefined>): (nodeArgs: string[]) => void {
  return (nodeArgs) => {
    const childEnv = Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined));
    const child = spawn(process.execPath, nodeArgs, { detached: true, stdio: 'ignore', env: childEnv });
    child.on('error', () => {});
    child.unref();
  };
}

export function createRuntime(env: Record<string, string | undefined>, overrides: Partial<Deps> = {}): Runtime {
  const deps: Deps = {
    clock: systemClock,
    ids: randomIds,
    fetch: (...args) => globalThis.fetch(...args),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    mail: realGateway,
    openUrl: browserOpener(env),
    spawnDetached: detachedSpawner(env),
    ...overrides,
  };
  return { env, paths: resolvePaths(env), deps };
}

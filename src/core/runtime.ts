import { systemClock } from './clock.ts';
import { randomIds } from './ids.ts';
import { resolvePaths } from './paths.ts';
import type { Deps, MailGateway, Runtime } from './types.ts';

// Task 11 replaces this with the real Gmail/Outlook gateway.
const unconfiguredMail: MailGateway = {
  deliver: async () => ({ kind: 'failed', message: 'email delivery is not configured', reauth: false }),
};

export function createRuntime(env: Record<string, string | undefined>, overrides: Partial<Deps> = {}): Runtime {
  const deps: Deps = {
    clock: systemClock,
    ids: randomIds,
    fetch: (...args) => globalThis.fetch(...args),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    mail: unconfiguredMail,
    openUrl: () => false,
    spawnDetached: () => {},
    ...overrides,
  };
  return { env, paths: resolvePaths(env), deps };
}

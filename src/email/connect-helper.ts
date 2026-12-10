// The Gmail sign-in helper: `node src/email/connect-helper.ts <home>`, started detached by `account connect gmail`.
// It listens on 127.0.0.1 at the port in secrets/pending-gmail for at most ten minutes. When the browser comes back with the right `state`,
// it exchanges the code, marks the pending sign-in authorized (or denied, or failed), answers with a short page, and exits.
// If Google cannot be reached the code is still unused: the sign-in stays pending, the page asks the person to paste its address to their agent
// (`account finish gmail --redirect-url`), and the helper keeps listening.
// It exits early once the pending sign-in is gone or is no longer this one (a newer `connect`, or a `finish` that used a pasted URL).
// It never opens the database and writes nothing to stdout or stderr.
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { createRuntime } from '../core/runtime.ts';
import { exchangeGmailCode } from './gmail.ts';
import type { PendingGmail } from './gmail.ts';
import { readSecret, writeSecret } from './secrets.ts';
import { cutText } from '../core/validate.ts';

const LIFETIME_MS = 10 * 60_000;
const CHECK_MS = 500;
const PENDING = 'pending-gmail';

const home = process.argv[2];
if (!home) process.exit(2);
const rt = createRuntime({ ACRM_HOME: home });
const start = readSecret<PendingGmail>(rt, PENDING);
if (!start || start.status !== 'pending') process.exit(0);
const mine = start;

/** Still the sign-in this helper was started for, and still waiting. */
const current = (): PendingGmail | null => {
  const p = readSecret<PendingGmail>(rt, PENDING);
  return p !== null && p.status === 'pending' && p.state === mine.state ? p : null;
};

let busy = false;
const server = createServer((req, res) => { void handle(req.url ?? '/', res); });
const watcher = setInterval(() => { if (!busy && current() === null) stop(); }, CHECK_MS);
const lifetime = setTimeout(stop, LIFETIME_MS);
server.on('error', () => stop());
server.listen(mine.port, '127.0.0.1');

function stop(): void {
  clearInterval(watcher);
  clearTimeout(lifetime);
  server.close();
  server.closeAllConnections();
  process.exit(0);
}

function answer(res: ServerResponse, status: number, text: string, then?: () => void): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
  res.end(`${text}\n`, then);
}

async function handle(path: string, res: ServerResponse): Promise<void> {
  const url = new URL(path, mine.redirect_uri);
  if (url.pathname !== '/' || url.searchParams.get('state') !== mine.state) {
    answer(res, url.pathname === '/' ? 400 : 404, 'This page does not belong to the sign-in in progress.');
    return;
  }
  if (busy) { answer(res, 409, 'The sign-in is already being completed. You can close this tab.'); return; }
  const pending = current();
  if (pending === null) { answer(res, 410, 'This sign-in is no longer in progress. Ask your agent to start it again.', stop); return; }
  busy = true;
  const error = url.searchParams.get('error');
  if (error !== null) {
    writeSecret(rt, PENDING, { ...pending, status: 'denied', error: cutText(error, 100) });
    answer(res, 200, 'The sign-in was not completed. You can close this tab and tell your agent.', stop);
    return;
  }
  const code = url.searchParams.get('code');
  if (!code) { busy = false; answer(res, 400, 'The address has no sign-in code.'); return; }
  const result = await exchangeGmailCode(rt, pending, code);
  if (!result.ok && !result.reached) {
    // The code was never used: keep the sign-in and keep listening, and let the person hand the address to their agent.
    busy = false;
    answer(res, 503, 'acrm could not reach Google to finish the sign-in. Copy the full address of this page from the address bar and give it to your agent.');
    return;
  }
  // While the exchange ran, `finish --redirect-url` (or a newer `connect`) may have ended this sign-in: never bring it back.
  if (current() === null) {
    answer(res, 410, 'This sign-in is no longer in progress. You can close this tab and ask your agent whether the account is connected.', stop);
    return;
  }
  if (result.ok) {
    writeSecret(rt, PENDING, { ...pending, status: 'authorized', tokens: result.tokens, address: result.address });
    answer(res, 200, `acrm can now send email as ${result.address}. You can close this tab.`, stop);
  } else {
    writeSecret(rt, PENDING, { ...pending, status: 'failed', error: result.message, error_code: result.error });
    answer(res, 200, `The sign-in failed: ${result.message}. You can close this tab and tell your agent.`, stop);
  }
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { deleteSecret, readSecret, writeSecret } from '../../src/email/secrets.ts';
import { idToken, makeEnv } from '../helpers.ts';
import type { TestEnv } from '../helpers.ts';

const ATTEST = { attestHuman: 'Yes, connect my Gmail' };
const delay = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** A fake Google token endpoint on 127.0.0.1. */
async function fakeGoogle(t: { after(fn: () => void): void }, scope = 'https://www.googleapis.com/auth/gmail.send openid https://www.googleapis.com/auth/userinfo.email', onToken?: () => void): Promise<{ base: string; requests: { path: string; form: Record<string, string> }[] }> {
  const requests: { path: string; form: Record<string, string> }[] = [];
  const read = (req: IncomingMessage): Promise<string> => new Promise((done) => { let s = ''; req.on('data', (c) => { s += c; }); req.on('end', () => done(s)); });
  const server: Server = createServer(async (req, res) => {
    const body = await read(req);
    requests.push({ path: req.url ?? '', form: Object.fromEntries(new URLSearchParams(body)) });
    onToken?.();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: 'ya29.helper-access', refresh_token: '1//helper-refresh', expires_in: 3599, token_type: 'Bearer', scope, id_token: idToken({ sub: '7', email: 'Person@Example.com', email_verified: true }) }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

function environment(t: { after(fn: () => void): void }, base: string, tokenUrl = `${base}/token`): TestEnv {
  let env: TestEnv;
  env = makeEnv({
    overrides: {
      openUrl: () => false,
      // Real time passes slowly while the fake clock moves the asked amount, so finish's polling sees the helper's write.
      sleep: async (ms) => { await delay(50); env.clock.advance(ms); },
    },
  });
  const file = join(env.home, '..', 'endpoints.json');
  writeFileSync(file, JSON.stringify({ googleAuth: `${base}/auth`, googleToken: tokenUrl }));
  env.rt.env.ACRM_DEV_ENDPOINTS = file;
  t.after(() => { deleteSecret(env.rt, 'pending-gmail'); env.dispose(); });
  return env;
}

/** Answers once the helper accepts connections; a request with a wrong state must be answered 400 and leave it listening. */
async function waitForListener(url: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const res = await fetch(`${url}/?state=wrong&code=nope`);
      assert.equal(res.status, 400);
      await res.text();
      return;
    } catch (e) {
      if (e instanceof assert.AssertionError || Date.now() > deadline) throw e;
      await delay(100);
    }
  }
}

async function waitForExit(url: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const res = await fetch(`${url}/?state=wrong`);
      await res.text();
    } catch {
      return; // connection refused: the helper is gone
    }
    if (Date.now() > deadline) assert.fail(`the helper at ${url} is still listening`);
    await delay(100);
  }
}

test('helper end to end: a browser-like GET to the loopback URL leads to finish returning connected', async (t) => {
  const google = await fakeGoogle(t);
  const env = environment(t, google.base);
  const out = await env.ok('account connect', { provider: 'gmail', client_id: 'cid.apps.googleusercontent.com', client_secret: 'helper-secret' }, ATTEST);
  assert.equal(new URL(out.authorize_url).origin, google.base);
  const pending = readSecret<{ redirect_uri: string; state: string; verifier: string }>(env.rt, 'pending-gmail')!;
  await waitForListener(pending.redirect_uri);
  assert.equal(readSecret<{ status: string }>(env.rt, 'pending-gmail')!.status, 'pending', 'a wrong state changes nothing');

  const page = await fetch(`${pending.redirect_uri}/?state=${encodeURIComponent(pending.state)}&code=4%2Fhelper-code&scope=email`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/plain/);
  assert.match(await page.text(), /close this tab/i);

  const done = await env.ok('account finish', { provider: 'gmail', wait_seconds: 20 }, ATTEST);
  assert.equal(done.status, 'connected');
  assert.equal(done.account.address, 'person@example.com');
  assert.deepEqual(google.requests.map((r) => r.path), ['/token']);
  assert.deepEqual(google.requests[0]!.form, {
    code: '4/helper-code', client_id: 'cid.apps.googleusercontent.com', client_secret: 'helper-secret', code_verifier: pending.verifier, grant_type: 'authorization_code', redirect_uri: pending.redirect_uri,
  });
  assert.equal(readSecret<{ access_token: string }>(env.rt, `account-${done.account.id}`)!.access_token, 'ya29.helper-access');
  await waitForExit(pending.redirect_uri);
});

test('the helper exits when a second connect replaces its sign-in, and when the sign-in is gone', async (t) => {
  const google = await fakeGoogle(t);
  const env = environment(t, google.base);
  await env.ok('account connect', { provider: 'gmail', client_id: 'cid.apps.googleusercontent.com', no_open: true }, ATTEST);
  const first = readSecret<{ redirect_uri: string }>(env.rt, 'pending-gmail')!;
  await waitForListener(first.redirect_uri);

  await env.ok('account connect', { provider: 'gmail', client_id: 'cid.apps.googleusercontent.com', no_open: true }, ATTEST);
  const second = readSecret<{ redirect_uri: string }>(env.rt, 'pending-gmail')!;
  await waitForExit(first.redirect_uri);
  await waitForListener(second.redirect_uri);

  deleteSecret(env.rt, 'pending-gmail');
  await waitForExit(second.redirect_uri);
  assert.equal(google.requests.length, 0);
});

test('helper path: a sign-in without the send permission is provider_error and records no account', async (t) => {
  const google = await fakeGoogle(t, 'openid https://www.googleapis.com/auth/userinfo.email');
  const env = environment(t, google.base);
  await env.ok('account connect', { provider: 'gmail', client_id: 'cid.apps.googleusercontent.com', client_secret: 'helper-secret', no_open: true }, ATTEST);
  const pending = readSecret<{ redirect_uri: string; state: string }>(env.rt, 'pending-gmail')!;
  await waitForListener(pending.redirect_uri);
  const page = await fetch(`${pending.redirect_uri}/?state=${encodeURIComponent(pending.state)}&code=4%2Fhelper-code`);
  assert.match(await page.text(), /did not allow sending/);
  const res = await env.run('account finish', { provider: 'gmail', wait_seconds: 20 }, ATTEST);
  assert.equal(res.ok, false);
  const error = (res as { error: { code: string; message: string; hint: string } }).error;
  assert.equal(error.code, 'provider_error');
  assert.match(error.message, /did not allow sending/);
  assert.match(error.hint, /Send email on your behalf/);
  assert.equal((await env.ok('account list')).items.length, 0);
  await waitForExit(pending.redirect_uri);
});

test('helper path: when Google cannot be reached the sign-in is kept, the helper keeps listening, and the pasted address still finishes it', async (t) => {
  const google = await fakeGoogle(t);
  // A port that was free a moment ago: the exchange is refused before it reaches anything.
  const dead = createServer();
  await new Promise<void>((done) => dead.listen(0, '127.0.0.1', done));
  const deadUrl = `http://127.0.0.1:${(dead.address() as AddressInfo).port}/token`;
  await new Promise<void>((done) => dead.close(() => done()));
  const env = environment(t, google.base, deadUrl);
  await env.ok('account connect', { provider: 'gmail', client_id: 'cid.apps.googleusercontent.com', client_secret: 'helper-secret', no_open: true }, ATTEST);
  const pending = readSecret<{ redirect_uri: string; state: string; token_url: string }>(env.rt, 'pending-gmail')!;
  assert.equal(pending.token_url, deadUrl);
  await waitForListener(pending.redirect_uri);
  const redirect = `${pending.redirect_uri}/?state=${encodeURIComponent(pending.state)}&code=4%2Fhelper-code`;
  const page = await fetch(redirect);
  assert.match(await page.text(), /copy the full address of this page/i);
  assert.equal(readSecret<{ status: string }>(env.rt, 'pending-gmail')!.status, 'pending');
  await waitForListener(pending.redirect_uri);

  // The network is back (here: the token URL now answers); the person pastes the address to the agent.
  writeSecret(env.rt, 'pending-gmail', { ...readSecret<object>(env.rt, 'pending-gmail'), token_url: `${google.base}/token` });
  const done = await env.ok('account finish', { provider: 'gmail', redirect_url: redirect }, ATTEST);
  assert.equal(done.status, 'connected');
  assert.equal(done.account.address, 'person@example.com');
  await waitForExit(pending.redirect_uri);
});

test('the helper does not bring back a sign-in that was finished while its own exchange was running', async (t) => {
  let env!: TestEnv;
  // While the helper's exchange is on the wire, the agent's `finish --redirect-url` completes and clears the pending sign-in.
  const google = await fakeGoogle(t, undefined, () => deleteSecret(env.rt, 'pending-gmail'));
  env = environment(t, google.base);
  await env.ok('account connect', { provider: 'gmail', client_id: 'cid.apps.googleusercontent.com', client_secret: 'helper-secret', no_open: true }, ATTEST);
  const pending = readSecret<{ redirect_uri: string; state: string }>(env.rt, 'pending-gmail')!;
  await waitForListener(pending.redirect_uri);
  const page = await fetch(`${pending.redirect_uri}/?state=${encodeURIComponent(pending.state)}&code=4%2Fhelper-code`);
  assert.match(await page.text(), /no longer in progress/);
  await waitForExit(pending.redirect_uri);
  assert.equal(readSecret(env.rt, 'pending-gmail'), null, 'the cleared sign-in stays cleared');
});

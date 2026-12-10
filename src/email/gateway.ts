import type { AccountRow, MailGateway, OutboundMessage, Runtime, SendResult } from '../core/types.ts';
import { sendGmail } from './gmail.ts';
import { accessToken, endpoints } from './oauth.ts';
import type { ProviderSendResult } from './oauth.ts';
import { sendOutlook } from './outlook.ts';

type Token = Awaited<ReturnType<typeof accessToken>>;

async function tokenFor(rt: Runtime, account: AccountRow, forceRefresh: boolean, signal: AbortSignal): Promise<Token> {
  try {
    return await accessToken(rt, account, { forceRefresh, signal });
  } catch (e) {
    return { ok: false, reauth: false, message: `the stored sign-in could not be used (${e instanceof Error ? e.message : String(e)}); nothing was sent` };
  }
}

const send = (rt: Runtime, account: AccountRow, token: string, msg: OutboundMessage, signal: AbortSignal): Promise<ProviderSendResult> =>
  account.provider === 'gmail' ? sendGmail(rt, token, msg, signal) : sendOutlook(rt, token, msg, signal);

/** The result without the internal 401 marker. */
function plain(result: ProviderSendResult): SendResult {
  const { tokenRejected, ...rest } = result;
  void tokenRejected;
  return rest;
}

/** The outbox has stopped waiting, so nothing more is started; its outcome (`unknown`) stands. */
const STOPPED: SendResult = { kind: 'unknown', message: 'stopped: the send time limit passed before the provider answered' };

/**
 * Gets a usable token (refreshing it when needed), then sends through the account's provider. Nothing is sent when the token step fails.
 * A 401 means the provider did not accept the message, so the token is refreshed once and the send retried once; a second 401 is final.
 * Every request carries the outbox's signal, and none starts after it is aborted (checked again before the forced refresh and the retry).
 */
export const realGateway: MailGateway = {
  async deliver(rt, account, msg, signal) {
    if (signal.aborted) return STOPPED;
    try { endpoints(rt); } catch (e) { return { kind: 'failed', message: e instanceof Error ? e.message : String(e), reauth: false }; }
    const token = await tokenFor(rt, account, false, signal);
    if (signal.aborted) return STOPPED;
    if (!token.ok) return { kind: 'failed', message: token.message, reauth: token.reauth };
    const first = await send(rt, account, token.token, msg, signal);
    if (!first.tokenRejected) return plain(first);
    if (signal.aborted) return STOPPED;
    const fresh = await tokenFor(rt, account, true, signal);
    if (signal.aborted) return STOPPED;
    if (!fresh.ok) return { kind: 'failed', message: fresh.message, reauth: fresh.reauth };
    return plain(await send(rt, account, fresh.token, msg, signal));
  },
};

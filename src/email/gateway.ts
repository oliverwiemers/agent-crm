import type { AccountRow, MailGateway, OutboundMessage, Runtime, SendResult } from '../core/types.ts';
import { sendGmail } from './gmail.ts';
import { accessToken } from './oauth.ts';
import type { ProviderSendResult } from './oauth.ts';
import { sendOutlook } from './outlook.ts';

type Token = Awaited<ReturnType<typeof accessToken>>;

async function tokenFor(rt: Runtime, account: AccountRow, forceRefresh: boolean): Promise<Token> {
  try {
    return await accessToken(rt, account, { forceRefresh });
  } catch (e) {
    return { ok: false, reauth: false, message: `the stored sign-in could not be used (${e instanceof Error ? e.message : String(e)}); nothing was sent` };
  }
}

const send = (rt: Runtime, account: AccountRow, token: string, msg: OutboundMessage): Promise<ProviderSendResult> =>
  account.provider === 'gmail' ? sendGmail(rt, token, msg) : sendOutlook(rt, token, msg);

/** The result without the internal 401 marker. */
function plain(result: ProviderSendResult): SendResult {
  const { tokenRejected, ...rest } = result;
  void tokenRejected;
  return rest;
}

/**
 * Gets a usable token (refreshing it when needed), then sends through the account's provider. Nothing is sent when the token step fails.
 * A 401 means the provider did not accept the message, so the token is refreshed once and the send retried once; a second 401 is final.
 */
export const realGateway: MailGateway = {
  async deliver(rt, account, msg) {
    const token = await tokenFor(rt, account, false);
    if (!token.ok) return { kind: 'failed', message: token.message, reauth: token.reauth };
    const first = await send(rt, account, token.token, msg);
    if (!first.tokenRejected) return plain(first);
    const fresh = await tokenFor(rt, account, true);
    if (!fresh.ok) return { kind: 'failed', message: fresh.message, reauth: fresh.reauth };
    return plain(await send(rt, account, fresh.token, msg));
  },
};

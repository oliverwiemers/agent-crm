import type { MailGateway } from '../core/types.ts';
import { sendGmail } from './gmail.ts';
import { accessToken } from './oauth.ts';
import { sendOutlook } from './outlook.ts';

/** Gets a usable token (refreshing it when needed), then sends through the account's provider. Nothing is sent when the token step fails. */
export const realGateway: MailGateway = {
  async deliver(rt, account, msg) {
    let token: Awaited<ReturnType<typeof accessToken>>;
    try {
      token = await accessToken(rt, account);
    } catch (e) {
      return { kind: 'failed', message: `the stored sign-in could not be used (${e instanceof Error ? e.message : String(e)}); nothing was sent`, reauth: false };
    }
    if (!token.ok) return { kind: 'failed', message: token.message, reauth: token.reauth };
    return account.provider === 'gmail' ? sendGmail(rt, token.token, msg) : sendOutlook(rt, token.token, msg);
  },
};

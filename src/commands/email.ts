import { AcrmError } from '../core/errors.ts';
import { canonicalJson, sha256Hex } from '../core/json.ts';
import type { CommandDef, HandlerCtx, StageOutcome } from '../core/registry.ts';
import type { AccountRow, OutboundMessage, Runtime, SendMode, SendResult } from '../core/types.ts';
import type { Schema } from '../core/validate.ts';
import { addressProblem, hasLoneSurrogate } from '../email/mime.ts';
import { effectiveStatus, STALE_SENDING_MS } from '../email/status.ts';
import { deleteRow, insertRow, listCommand, present, requireRow, updateRow } from './entities.ts';
import type { EntitySpec } from './entities.ts';
import { getPolicy } from './policy.ts';

type Row = Record<string, unknown>;

const MAX_SUBJECT_CHARS = 998;
const MAX_BODY_CHARS = 200_000;
const MAX_ADDRESSES_PER_FIELD = 1000;
const MAX_ADDRESS_ARG_CHARS = 320;
const MAX_ERROR_CHARS = 500;
const DEFAULT_SEND_TIMEOUT_MS = 60_000;
const DAY_MS = 86_400_000;
const SUPPRESSION_LIST_DEFAULT = 100;
const SUPPRESSION_LIST_MAX = 500;
const EDITABLE = ['draft', 'failed'];
const STATUSES = ['draft', 'sending', 'sent', 'failed', 'unknown'];

/** The code a person approves in `ask` mode: eight hex digits derived from every part of the email a recipient would see, so any edit changes it. */
export function approvalCode(email: Record<string, unknown>): string {
  const { id, account_id, to, cc, bcc, subject, body_text, body_html } = email;
  return sha256Hex(canonicalJson({ id, account_id: account_id ?? null, to, cc, bcc, subject, body_text, body_html: body_html ?? null })).slice(0, 8).toUpperCase();
}

// ---- presentation ----

/** An email as agents see it: addresses as arrays named to, cc, bcc, and the status a reader should believe (a stale `sending` reads as `unknown`). */
function reshape(presented: Row, now: string): Row {
  const names: Record<string, string> = { to_addrs: 'to', cc_addrs: 'cc', bcc_addrs: 'bcc' };
  const out: Row = {};
  for (const [key, value] of Object.entries(presented)) out[names[key] ?? key] = value;
  out.status = effectiveStatus(presented, now);
  return out;
}
const presentEmail = (row: Row, now: string): Row => reshape(present('emails', row), now);

// ---- input checks ----

const refusal = (message: string, hint: string): AcrmError => new AcrmError('validation', message, hint);

function checkText(field: string, value: string): void {
  if (hasLoneSurrogate(value)) throw refusal(`${field} contains an unpaired surrogate`, `send ${field} as valid Unicode text`);
}

function checkSubject(subject: string): void {
  if (/[\r\n]/.test(subject)) throw refusal('subject contains a line break', 'a subject is one line; put line breaks in body_text');
  checkText('subject', subject);
}

/** Lower-cased, de-duplicated, in the given order. A bad address names its position and says what to change. */
function checkAddresses(field: string, value: string[], minimum: number): string[] {
  if (value.length < minimum) throw refusal(`${field} needs at least ${minimum} address`, `give ${field} as a list such as ["ada@example.com"]`);
  if (value.length > MAX_ADDRESSES_PER_FIELD) throw refusal(`${field} has more than ${MAX_ADDRESSES_PER_FIELD} addresses`, 'send to fewer recipients');
  const out: string[] = [];
  value.forEach((address, i) => {
    const problem = addressProblem(address);
    if (problem) throw refusal(`${field}[${i}] "${address.slice(0, 60)}" ${problem.message}`, problem.hint);
    const lower = address.toLowerCase();
    if (!out.includes(lower)) out.push(lower);
  });
  return out;
}

function checkRef(ctx: HandlerCtx, field: string, table: string, group: string, id: unknown): void {
  if (id === null || id === undefined) return;
  if (!ctx.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(String(id))) {
    throw refusal(`${field} "${String(id).slice(0, 100)}" does not exist`, `run \`acrm ${group} list\` to find the right id, or create it first`);
  }
}

function personByAddress(ctx: HandlerCtx, address: string): string | null {
  const hit = ctx.db.prepare('SELECT id FROM people WHERE email = ?').get(address) as { id: string } | undefined;
  return hit?.id ?? null;
}

/** The column values for the fields an argument set carries, checked. Addresses, text, links and the account. */
function emailValues(ctx: HandlerCtx, args: Row): Row {
  const values: Row = {};
  if (args.to !== undefined) values.to_addrs = checkAddresses('to', args.to as string[], 1);
  if (args.cc !== undefined) values.cc_addrs = checkAddresses('cc', args.cc as string[], 0);
  if (args.bcc !== undefined) values.bcc_addrs = checkAddresses('bcc', args.bcc as string[], 0);
  if (args.subject !== undefined) { checkSubject(args.subject as string); values.subject = args.subject; }
  if (args.body_text !== undefined) { checkText('body_text', args.body_text as string); values.body_text = args.body_text; }
  if (args.body_html !== undefined) {
    if (args.body_html !== null) checkText('body_html', args.body_html as string);
    values.body_html = args.body_html;
  }
  for (const [field, table, group] of [['person_id', 'people', 'person'], ['company_id', 'companies', 'company'], ['deal_id', 'deals', 'deal'], ['account_id', 'email_accounts', 'account']] as const) {
    if (args[field] === undefined) continue;
    checkRef(ctx, field, table, group, args[field]);
    values[field] = args[field];
  }
  return values;
}

// ---- schemas ----

const idArg = (what: string): Schema => ({ type: 'string', minLength: 1, maxLength: 100, description: what });
const addressList = (what: string): Schema => ({ type: 'array', items: { type: 'string', maxLength: MAX_ADDRESS_ARG_CHARS }, description: `${what}; plain addresses only (no display names), lower-cased on save; repeat the flag for several` });
const subjectArg = (): Schema => ({ type: 'string', minLength: 1, maxLength: MAX_SUBJECT_CHARS, description: `one line, at most ${MAX_SUBJECT_CHARS} characters` });
const textArg = (what: string): Schema => ({ type: 'string', maxLength: MAX_BODY_CHARS, description: `${what}, at most ${MAX_BODY_CHARS} characters` });
const linkArg = (what: string): Schema => ({ type: 'string', maxLength: 100, description: what });
const nullable = (schema: Schema): Schema => ({ ...schema, type: [schema.type as string, 'null'] });

const draftProperties = (): Record<string, Schema> => ({
  to: addressList('recipients, at least one'),
  cc: addressList('copied recipients'),
  bcc: addressList('blind-copied recipients'),
  subject: subjectArg(),
  body_text: textArg('the plain-text body'),
  body_html: textArg('an optional HTML body, sent as an alternative to body_text'),
  person_id: linkArg('the person this email is about (per_...); when left out, the person whose email is the first recipient is linked'),
  company_id: linkArg('the company this email is about (com_...)'),
  deal_id: linkArg('the deal this email is about (deal_...)'),
  account_id: linkArg('the email account to send from (acct_...); the default account when left out'),
});

// ---- draft, update, get, list, delete ----

const draft: CommandDef = {
  name: 'email draft', kind: 'write', role: 'writer',
  summary: 'Write an email into the outbox without sending it; `email send` sends it later',
  args: { type: 'object', additionalProperties: false, required: ['to', 'subject', 'body_text'], properties: draftProperties() },
  examples: ['acrm email draft --to ada@example.com --subject "Quote" --body-text "Hi Ada, the quote is attached." --as me'],
  handler(ctx, args) {
    const values = emailValues(ctx, args);
    if (values.person_id === undefined) values.person_id = personByAddress(ctx, (values.to_addrs as string[])[0]!);
    if (values.account_id === undefined) {
      values.account_id = (ctx.db.prepare('SELECT id FROM email_accounts WHERE is_default = 1 ORDER BY created_at, id LIMIT 1').get() as { id: string } | undefined)?.id ?? null;
    }
    return presentEmail(insertRow(ctx, 'emails', { cc_addrs: [], bcc_addrs: [], status: 'draft', attempt_count: 0, self_reported: 0, created_by_agent: ctx.actor.name, ...values }), ctx.now);
  },
};

/** An email can change or go away only while it is a draft or has failed. */
function requireEditable(row: Row, now: string, verb: string): void {
  const status = effectiveStatus(row, now);
  if (EDITABLE.includes(status)) return;
  const id = String(row.id);
  const why: Record<string, [string, string]> = {
    sent: [`email ${id} was already sent and cannot be ${verb}`, 'draft a new email instead'],
    sending: [`email ${id} is being sent and cannot be ${verb}`, `wait two minutes; if it then reads unknown, ask the person to check their Sent folder and run \`acrm email resolve ${id}\``],
    unknown: [`email ${id} may already have been delivered, so it cannot be ${verb}`, `ask the person to check their Sent folder, then run \`acrm email resolve ${id} --outcome sent|failed\``],
  };
  const [message, hint] = why[status] ?? [`email ${id} is ${status} and cannot be ${verb}`, 'only drafts and failed emails can change'];
  throw new AcrmError('conflict', message, hint);
}

function updateProperties(): Record<string, Schema> {
  const props = draftProperties();
  for (const name of ['body_html', 'person_id', 'company_id', 'deal_id', 'account_id']) props[name] = nullable(props[name]!);
  props.body_html!.description += '; null removes it';
  for (const name of ['person_id', 'company_id', 'deal_id', 'account_id']) props[name]!.description += '; null clears it';
  props.cc!.description += '; an empty list clears them';
  props.bcc!.description += '; an empty list clears them';
  return props;
}

const update: CommandDef = {
  name: 'email update', kind: 'write', role: 'writer', positional: ['id'],
  summary: 'Change a draft or failed email; only the given fields change. Any edit changes its approval code',
  args: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: idArg('the email id (eml_...), from `email list`'), ...updateProperties() } },
  examples: ['acrm email update eml_<id> --subject "New subject" --as me'],
  handler(ctx, args) {
    const { id, ...patch } = args;
    if (Object.keys(patch).length === 0) throw refusal('nothing to change', 'pass at least one field; `acrm help email update` lists them');
    const row = requireRow(ctx.db, 'emails', id);
    requireEditable(row, ctx.now, 'changed');
    const values = emailValues(ctx, patch);
    if (values.to_addrs !== undefined && patch.person_id === undefined && row.person_id === null) values.person_id = personByAddress(ctx, (values.to_addrs as string[])[0]!);
    return presentEmail(updateRow(ctx, 'emails', id, values), ctx.now);
  },
};

const get: CommandDef = {
  name: 'email get', kind: 'read', role: 'reader', positional: ['id'],
  summary: 'Show one email; status is what to believe (a send cut off more than two minutes ago reads as unknown)',
  args: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: idArg('the email id (eml_...), from `email list`') } },
  examples: ['acrm email get eml_<id> --as me'],
  handler: (ctx, args) => presentEmail(requireRow(ctx.db, 'emails', args.id), ctx.now),
};

const listSpec: EntitySpec = {
  name: 'email', table: 'emails', idPrefix: 'eml', searchField: 'subject', addExample: '',
  fields: [
    { name: 'person_id', type: 'string', ref: 'people', filter: true, maxLength: 100 },
    { name: 'company_id', type: 'string', ref: 'companies', filter: true, maxLength: 100 },
    { name: 'deal_id', type: 'string', ref: 'deals', filter: true, maxLength: 100 },
  ],
  extraFilters: {
    status: {
      schema: { type: 'string', enum: STATUSES, description: 'only emails with this status; unknown includes sends cut off more than two minutes ago' },
      clause(ctx, status: string) {
        const cutoff = new Date(Date.parse(ctx.now) - STALE_SENDING_MS).toISOString();
        if (status === 'sending') return { sql: "(status = 'sending' AND (claimed_at IS NULL OR claimed_at >= ?))", params: [cutoff] };
        if (status === 'unknown') return { sql: "(status = 'unknown' OR (status = 'sending' AND claimed_at IS NOT NULL AND claimed_at < ?))", params: [cutoff] };
        return { sql: 'status = ?', params: [status] };
      },
    },
  },
};

const list: CommandDef = (() => {
  const base = listCommand(listSpec);
  return {
    ...base,
    summary: 'List emails, newest first, 50 per page; filter by status, person_id, company_id, deal_id or q (subject). Bodies are left out: use `email get`',
    examples: ['acrm email list --status draft --as me', 'acrm email list --person-id per_<id> --limit 20 --as me', 'acrm email list --cursor <next_cursor> --as me'],
    handler(ctx, args) {
      const page = base.handler!(ctx, args) as { items: Row[]; next_cursor: string | null };
      return { ...page, items: page.items.map((item) => { const { body_text, body_html, ...rest } = reshape(item, ctx.now); void body_text; void body_html; return rest; }) };
    },
  } satisfies CommandDef;
})();

const del: CommandDef = {
  name: 'email delete', kind: 'write', role: 'writer', positional: ['id'],
  summary: 'Delete a draft or failed email (`audit revert` brings it back)',
  args: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: idArg('the email id (eml_...), from `email list`') } },
  examples: ['acrm email delete eml_<id> --as me'],
  handler(ctx, args) {
    requireEditable(requireRow(ctx.db, 'emails', args.id), ctx.now, 'deleted');
    return { id: args.id, ...deleteRow(ctx, 'emails', args.id, false) };
  },
};

// ---- activities for sent emails ----

/** One `email` activity on whatever the email is linked to; none when it is linked to nothing. */
function recordActivity(ctx: HandlerCtx, email: Row): string | null {
  if (email.person_id == null && email.company_id == null && email.deal_id == null) return null;
  return insertRow(ctx, 'activities', {
    kind: 'email', body: email.subject, occurred_at: email.sent_at, person_id: email.person_id ?? null, company_id: email.company_id ?? null,
    deal_id: email.deal_id ?? null, email_id: email.id, created_by_agent: ctx.actor.name,
  }).id as string;
}

// ---- send ----

const blocked = (message: string, hint: string, details: Record<string, unknown>): AcrmError => new AcrmError('policy_blocked', message, hint, details);
const asList = (text: unknown): string[] => JSON.parse(String(text)) as string[];

function refuseUnsendable(row: Row, status: string): never {
  const id = String(row.id);
  if (status === 'sent') throw new AcrmError('conflict', `email ${id} was already sent`, 'a sent email cannot be sent again; draft a new one');
  if (status === 'sending') throw new AcrmError('conflict', `email ${id} is being sent right now`, `wait; if it still reads sending after two minutes it will show as unknown, and then run \`acrm email resolve ${id}\` once the person has checked their Sent folder`);
  if (status === 'unknown') throw new AcrmError('conflict', `email ${id} may already have been delivered, so it will not be sent again`, `ask the person to check their Sent folder, then run \`acrm email resolve ${id} --outcome sent|failed\``);
  throw new AcrmError('conflict', `email ${id} is ${status} and cannot be sent`, 'only drafts and failed emails can be sent');
}

function loadAccount(ctx: HandlerCtx, row: Row): AccountRow {
  const id = String(row.id);
  if (row.account_id === null) throw new AcrmError('not_connected', `email ${id} has no account to send from`, `set one with \`acrm email update ${id} --account-id acct_<id>\`; the accounts are listed by \`acrm account list\``);
  const account = ctx.db.prepare('SELECT * FROM email_accounts WHERE id = ?').get(row.account_id as string) as Row | undefined;
  if (!account) throw new AcrmError('not_connected', `the account of email ${id} does not exist`, `choose another with \`acrm email update ${id} --account-id acct_<id>\``);
  if (account.status !== 'connected') {
    throw new AcrmError('not_connected', `the account ${String(account.address)} is ${String(account.status)}`,
      `reconnect it with \`acrm account connect ${String(account.provider)}\`, or pick another account with \`acrm email update ${id} --account-id acct_<id>\``);
  }
  return { id: account.id as string, provider: account.provider as AccountRow['provider'], address: account.address as string, client_id: account.client_id as string, tenant: (account.tenant as string | null) ?? null, is_default: account.is_default === 1, status: 'connected' };
}

/** Throws policy_blocked, naming the reason, when a recipient or a limit forbids this send. */
function enforceLimits(ctx: HandlerCtx, recipients: string[]): void {
  const json = JSON.stringify(recipients);
  const suppressed = (ctx.db.prepare('SELECT id FROM suppressions WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id').all(json) as { id: string }[]).map((r) => r.id);
  if (suppressed.length > 0) {
    throw blocked(`${suppressed.join(', ')} is on the suppression list`, 'remove the address from the email; only a person can lift a suppression (`acrm suppression remove` with --attest-human)', { reason: 'suppressed', addresses: suppressed });
  }
  const refused = (ctx.db.prepare('SELECT email FROM people WHERE do_not_email = 1 AND email IN (SELECT value FROM json_each(?)) ORDER BY email').all(json) as { email: string }[]).map((r) => r.email);
  if (refused.length > 0) {
    throw blocked(`${refused.join(', ')} is marked do_not_email`, 'remove the address from the email, or ask the person whether to clear do_not_email on that contact', { reason: 'do_not_email', addresses: refused });
  }
  const max = getPolicy<number>(ctx.db, 'email.max_recipients');
  if (recipients.length > max) {
    throw blocked(`${recipients.length} recipients is over the limit of ${max}`, `send to at most ${max} recipients, or ask the person to raise email.max_recipients (\`acrm policy set\`)`, { reason: 'too_many_recipients', recipients: recipients.length, max });
  }
  const cap = getPolicy<number>(ctx.db, 'email.daily_cap');
  const since = new Date(Date.parse(ctx.now) - DAY_MS).toISOString();
  const sent = (ctx.db.prepare("SELECT COUNT(*) AS n FROM emails WHERE self_reported = 0 AND claimed_at > ? AND status IN ('sending', 'sent', 'unknown')").get(since) as { n: number }).n;
  if (sent >= cap) {
    throw blocked(`${sent} emails were sent in the last 24 hours; the daily cap is ${cap}`, 'wait until the oldest of them is more than 24 hours old, or ask the person to raise email.daily_cap (`acrm policy set`)', { reason: 'daily_cap', sent_in_last_24h: sent, cap });
  }
}

interface Begun { id: string; account: AccountRow; message: OutboundMessage; claimedAt: string }

function begin(ctx: HandlerCtx, args: { id: string; approval_code?: string }): Begun {
  const row = requireRow(ctx.db, 'emails', args.id);
  const status = effectiveStatus(row, ctx.now);
  if (!EDITABLE.includes(status)) refuseUnsendable(row, status);

  const mode: SendMode = ctx.actor.emailSend ?? getPolicy<SendMode>(ctx.db, 'email.send_mode');
  if (mode === 'off') {
    throw blocked('sending is switched off', 'ask the person; an admin can change it with `acrm policy set email.send_mode` or `acrm agent update <name> --email-send`', { reason: 'mode_off' });
  }
  const account = loadAccount(ctx, row);
  const to = asList(row.to_addrs);
  const cc = asList(row.cc_addrs);
  const bcc = asList(row.bcc_addrs);
  enforceLimits(ctx, [...new Set([...to, ...cc, ...bcc])]);

  if (mode === 'ask') {
    const code = approvalCode(presentEmail(row, ctx.now));
    if ((args.approval_code ?? '').toUpperCase() !== code) {
      throw new AcrmError('approval_required', 'a person must approve this exact email before it is sent',
        `show the person the email in details.preview, and if they say yes, call \`acrm email send ${args.id} --approval-code ${code} --attest-human "<what they said>"\``,
        { preview: { from: account.address, to, cc, bcc, subject: row.subject, body_text: row.body_text, body_html: row.body_html ?? null }, approval_code: code });
    }
    if (!ctx.globals.attestHuman) {
      throw new AcrmError('attestation_required', 'sending in ask mode needs a human attestation', 'ask the person, then add --attest-human "<their words>"');
    }
  }

  const attempt = (row.attempt_count as number) + 1;
  const messageId = `<${args.id}.${attempt}@${account.address.slice(account.address.indexOf('@') + 1)}>`;
  updateRow(ctx, 'emails', args.id, { status: 'sending', claimed_at: ctx.now, attempt_count: attempt, message_id_header: messageId, error: null });
  return {
    id: args.id, account, claimedAt: ctx.now,
    message: { from: account.address, to, cc, bcc, subject: row.subject as string, text: row.body_text as string, html: (row.body_html as string | null) ?? null, messageId, date: ctx.now },
  };
}

function sendTimeoutMs(rt: Runtime): number {
  const n = Number.parseInt(rt.env.ACRM_SEND_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SEND_TIMEOUT_MS;
}

const clip = (text: unknown): string => String(text ?? '').slice(0, MAX_ERROR_CHARS);
const idOrNull = (v: unknown): string | null => (typeof v === 'string' ? v.slice(0, MAX_ERROR_CHARS) : null);

/** Calls the gateway once. Whatever goes wrong (a throw, silence past the limit, an answer of the wrong shape) is `unknown`: the request may have left. */
async function effect(rt: Runtime, begun: Begun): Promise<SendResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const delivery = Promise.resolve().then(() => rt.deps.mail.deliver(rt, begun.account, begun.message));
    delivery.catch(() => {}); // a late failure after the timeout must not surface as an unhandled rejection
    const silence = new Promise<SendResult>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'unknown', message: `the provider did not answer within ${sendTimeoutMs(rt)} ms` }), sendTimeoutMs(rt));
    });
    const result = await Promise.race([delivery, silence]);
    const kind = (result as { kind?: unknown } | null)?.kind;
    if (kind === 'sent') return { kind: 'sent', providerMessageId: idOrNull((result as { providerMessageId?: unknown }).providerMessageId), threadId: idOrNull((result as { threadId?: unknown }).threadId) };
    if (kind === 'failed') return { kind: 'failed', message: clip((result as { message?: unknown }).message), reauth: (result as { reauth?: unknown }).reauth === true };
    if (kind === 'unknown') return { kind: 'unknown', message: clip((result as { message?: unknown }).message) };
    return { kind: 'unknown', message: 'the mail gateway returned an answer that is not a send result' };
  } catch (e) {
    return { kind: 'unknown', message: clip(e instanceof Error ? e.message : e) || 'the mail gateway failed' };
  } finally {
    clearTimeout(timer);
  }
}

function end(ctx: HandlerCtx, begun: Begun, outcome: SendResult): StageOutcome {
  const row = requireRow(ctx.db, 'emails', begun.id);
  if (row.status !== 'sending' || row.claimed_at !== begun.claimedAt) {
    return { ok: false, error: new AcrmError('conflict', `email ${begun.id} changed while it was being sent (it is now ${String(row.status)}), so the result was not recorded`,
      `the provider answered "${outcome.kind}"; check the email's state with \`acrm email get ${begun.id}\` and the person's Sent folder`, { provider_result: outcome.kind }) };
  }
  if (outcome.kind === 'sent') {
    const sent = updateRow(ctx, 'emails', begun.id, {
      status: 'sent', sent_at: ctx.now, sent_via: begun.account.provider, provider_message_id: outcome.providerMessageId, provider_thread_id: outcome.threadId, error: null,
    });
    recordActivity(ctx, sent);
    return { ok: true, data: presentEmail(sent, ctx.now) };
  }
  if (outcome.kind === 'failed') {
    updateRow(ctx, 'emails', begun.id, { status: 'failed', error: outcome.message });
    if (outcome.reauth) updateRow(ctx, 'email_accounts', begun.account.id, { status: 'needs_reauth' });
    return { ok: false, error: new AcrmError('provider_error', `the provider refused the email: ${outcome.message}`, outcome.reauth
      ? `nothing was sent. The account needs to be reconnected: run \`acrm account connect ${begun.account.provider}\`, then \`acrm email send ${begun.id}\` again`
      : `nothing was sent. Fix the cause the message names if you can, then run \`acrm email send ${begun.id}\` again`) };
  }
  updateRow(ctx, 'emails', begun.id, { status: 'unknown', error: outcome.message });
  return { ok: false, error: new AcrmError('provider_error', `the provider did not confirm the email: ${outcome.message}`,
    `do not send it again: it may have been delivered. Ask the person to check their Sent folder for "${begun.message.subject.slice(0, 80)}", then run \`acrm email resolve ${begun.id} --outcome sent|failed --reason "<what they found>" --attest-human "<their words>"\``) };
}

const send: CommandDef = {
  name: 'email send', kind: 'staged', role: 'writer', sends: true, requiresReason: true, positional: ['id'],
  summary: 'Send a draft (or retry a failed email). In ask mode the first call returns approval_required with the preview and a code; show it to the person and call again with --approval-code and --attest-human',
  args: {
    type: 'object', additionalProperties: false, required: ['id'],
    properties: {
      id: idArg('the email id (eml_...), from `email list`'),
      approval_code: { type: 'string', maxLength: 64, description: 'the approval_code from the approval_required answer, after the person has seen the email; it changes when the email is edited' },
    },
  },
  examples: ['acrm email send eml_<id> --reason "<why>" --as me', 'acrm email send eml_<id> --approval-code <code> --attest-human "<the person\'s words>" --reason "<why>" --as me'],
  stages: { begin, effect, end },
};

// ---- resolve and record ----

const resolve: CommandDef = {
  name: 'email resolve', kind: 'write', role: 'writer', sensitive: true, requiresReason: true, positional: ['id'],
  summary: 'Settle an email whose send outcome is unknown, after the person has checked their Sent folder: sent (it was delivered) or failed (it was not, so it can be sent again)',
  args: {
    type: 'object', additionalProperties: false, required: ['id', 'outcome'],
    properties: { id: idArg('the email id (eml_...) of an email that reads unknown'), outcome: { type: 'string', enum: ['sent', 'failed'], description: 'sent if the email is in the Sent folder, failed if it is not' } },
  },
  examples: ['acrm email resolve eml_<id> --outcome sent --reason "found in Sent" --attest-human "<the person\'s words>" --as me'],
  handler(ctx, args) {
    const row = requireRow(ctx.db, 'emails', args.id);
    const status = effectiveStatus(row, ctx.now);
    if (status !== 'unknown') {
      throw new AcrmError('conflict', `email ${args.id} is ${status}, and only an email whose outcome is unknown can be resolved`,
        status === 'sending' ? 'it is still being sent; wait two minutes, then it reads unknown if the send never finished' : 'nothing to resolve');
    }
    if (args.outcome === 'failed') {
      return presentEmail(updateRow(ctx, 'emails', args.id, { status: 'failed', error: `the person confirmed it was not delivered (resolved by ${ctx.actor.name})` }), ctx.now);
    }
    const account = ctx.db.prepare('SELECT provider FROM email_accounts WHERE id = ?').get(row.account_id as string) as { provider: string } | undefined;
    const sent = updateRow(ctx, 'emails', args.id, { status: 'sent', sent_at: row.claimed_at ?? ctx.now, sent_via: account?.provider ?? null, error: null });
    recordActivity(ctx, sent);
    return presentEmail(sent, ctx.now);
  },
};

const record: CommandDef = {
  name: 'email record', kind: 'write', role: 'writer',
  summary: 'Log an email you already sent with your own mail tool, so the CRM has it; it is marked self-reported and does not count toward the daily cap',
  args: {
    type: 'object', additionalProperties: false, required: ['to', 'subject', 'body_text'],
    properties: {
      to: addressList('recipients, at least one'),
      subject: subjectArg(),
      body_text: textArg('the plain-text body that was sent'),
      sent_at: { type: 'string', format: 'date-time', description: 'when it was sent, an ISO-8601 time; now when left out' },
      person_id: linkArg('the person this email is about (per_...); when left out, the person whose email is the first recipient is linked'),
      company_id: linkArg('the company this email is about (com_...)'),
      deal_id: linkArg('the deal this email is about (deal_...)'),
    },
  },
  examples: ['acrm email record --to ada@example.com --subject "Quote" --body-text "Hi Ada..." --sent-at 2026-03-01T09:00:00Z --as me'],
  handler(ctx, args) {
    const values = emailValues(ctx, args);
    if (values.person_id === undefined) values.person_id = personByAddress(ctx, (values.to_addrs as string[])[0]!);
    let sentAt = ctx.now;
    if (args.sent_at !== undefined) {
      const t = Date.parse(args.sent_at);
      if (Number.isNaN(t)) throw refusal('sent_at is not a real time', 'give sent_at as an ISO-8601 time such as 2026-03-01T09:00:00Z');
      sentAt = new Date(t).toISOString();
    }
    const email = insertRow(ctx, 'emails', {
      cc_addrs: [], bcc_addrs: [], status: 'sent', sent_at: sentAt, sent_via: 'external', self_reported: 1, attempt_count: 0, created_by_agent: ctx.actor.name, ...values,
    });
    recordActivity(ctx, email);
    return presentEmail(email, ctx.now);
  },
};

// ---- suppressions ----

const suppressionView = (r: Row): Row => ({ address: r.id, reason: r.reason ?? null, created_at: r.created_at });
const addressArg = (what: string): Schema => ({ type: 'string', minLength: 1, maxLength: MAX_ADDRESS_ARG_CHARS, description: what });

function suppressionAddress(address: string): string {
  const problem = addressProblem(address);
  if (problem) throw refusal(`address "${address.slice(0, 60)}" ${problem.message}`, problem.hint);
  return address.toLowerCase();
}

const suppressionAdd: CommandDef = {
  name: 'suppression add', kind: 'write', role: 'writer', revertible: false, positional: ['address'],
  summary: 'Never email this address: any send that includes it is blocked. Adding one already listed returns the existing entry. Lifting it needs a person (`suppression remove`), and `audit revert` cannot undo it',
  args: { type: 'object', additionalProperties: false, required: ['address'], properties: { address: addressArg('the address to block, for example unsubscribed@example.com'), reason: { type: 'string', maxLength: 500, description: 'why it is blocked, for example "asked to stop" or "hard bounce"' } } },
  examples: ['acrm suppression add unsubscribed@example.com --reason "asked to stop" --as me'],
  handler(ctx, args) {
    const address = suppressionAddress(args.address);
    const existing = ctx.db.prepare('SELECT * FROM suppressions WHERE id = ?').get(address) as Row | undefined;
    if (existing) return suppressionView(existing);
    ctx.db.prepare('INSERT INTO suppressions(id, reason, created_at, updated_at) VALUES (?, ?, ?, ?)').run(address, args.reason ?? null, ctx.now, ctx.now);
    return suppressionView(ctx.db.prepare('SELECT * FROM suppressions WHERE id = ?').get(address) as Row);
  },
};

const suppressionRemove: CommandDef = {
  name: 'suppression remove', kind: 'write', role: 'writer', sensitive: true, requiresReason: true, positional: ['address'],
  summary: 'Allow emailing an address again. Only a person can decide this: ask them, then pass their words with --attest-human',
  args: { type: 'object', additionalProperties: false, required: ['address'], properties: { address: addressArg('the address to unblock') } },
  examples: ['acrm suppression remove ada@example.com --reason "she asked to hear from us again" --attest-human "<the person\'s words>" --as me'],
  handler(ctx, args) {
    const address = suppressionAddress(args.address);
    if (!ctx.db.prepare('SELECT 1 FROM suppressions WHERE id = ?').get(address)) {
      throw new AcrmError('not_found', `${address} is not on the suppression list`, 'run `acrm suppression list` to see the entries');
    }
    ctx.db.prepare('DELETE FROM suppressions WHERE id = ?').run(address);
    return { address, removed: true };
  },
};

const suppressionList: CommandDef = {
  name: 'suppression list', kind: 'read', role: 'reader',
  summary: `List suppressed addresses in order, ${SUPPRESSION_LIST_DEFAULT} per page`,
  args: {
    type: 'object', additionalProperties: false,
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: SUPPRESSION_LIST_MAX, description: `page size, default ${SUPPRESSION_LIST_DEFAULT}` },
      cursor: { type: 'string', maxLength: MAX_ADDRESS_ARG_CHARS, description: 'next_cursor from the previous page' },
    },
  },
  examples: ['acrm suppression list --as me', 'acrm suppression list --cursor <next_cursor> --as me'],
  handler(ctx, args) {
    const limit: number = args.limit ?? SUPPRESSION_LIST_DEFAULT;
    const rows = ctx.db.prepare('SELECT * FROM suppressions WHERE id > ? ORDER BY id LIMIT ?').all(args.cursor ?? '', limit + 1).map((r) => ({ ...r })) as Row[];
    const page = rows.slice(0, limit);
    return { items: page.map(suppressionView), next_cursor: rows.length > limit ? page[page.length - 1]!.id : null };
  },
};

export const emailCommands: CommandDef[] = [draft, update, get, list, del, send, resolve, record, suppressionAdd, suppressionRemove, suppressionList];

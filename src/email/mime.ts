import { sha256Hex } from '../core/json.ts';
import type { OutboundMessage } from '../core/types.ts';

const MAX_ADDRESS_CHARS = 254;
const MAX_LOCAL_CHARS = 64;
const MAX_LABEL_CHARS = 63;
const LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const LABEL = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/;
const MESSAGE_ID = /^<[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9.-]+>$/;
const PLAIN_SUBJECT = /^[\x21-\x7e]+( [\x21-\x7e]+)*$/;
const MAX_LINE = 78;
const BODY_LINE = 76;
/** An encoded word is at most 75 characters. On the first Subject line 9 go to "Subject: ", so a word is kept to 68: 12 of framing and 56 of base64, which carry 42 bytes. */
const MAX_WORD_BYTES = 42;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** True when the text has a UTF-16 surrogate with no partner: it cannot be written as UTF-8 and read back unchanged. */
export function hasLoneSurrogate(text: string): boolean {
  return /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);
}

/** Why a string cannot be used as one recipient address, or null when it can. Only plain ASCII addresses are accepted; there is no display name, no quoting and no comment syntax. */
export function addressProblem(address: unknown): { message: string; hint: string } | null {
  const hint = 'give one plain address such as ada@example.com: no display name, no angle brackets, no commas or spaces';
  if (typeof address !== 'string' || address === '') return { message: 'is empty', hint };
  if (/[^\x20-\x7e]/.test(address) && !/[\r\n\x00-\x1f\x7f]/.test(address)) {
    return { message: 'contains characters outside ASCII', hint: 'write an internationalised domain in its punycode form (for example xn--bcher-kva.example); local parts must be plain ASCII' };
  }
  if (/[\r\n]/.test(address)) return { message: 'contains a line break', hint };
  if (address.length > MAX_ADDRESS_CHARS) return { message: `is longer than ${MAX_ADDRESS_CHARS} characters`, hint };
  const parts = address.split('@');
  if (parts.length !== 2) return { message: 'must contain exactly one @', hint };
  const [local, domain] = parts as [string, string];
  if (local.length === 0 || local.length > MAX_LOCAL_CHARS || !LOCAL.test(local)) return { message: 'has an invalid part before the @', hint };
  const labels = domain.split('.');
  if (labels.length < 2 || labels.some((l) => l.length > MAX_LABEL_CHARS || !LABEL.test(l))) return { message: 'has an invalid domain after the @', hint };
  return null;
}

/** One address, ASCII only, at most 254 characters, no display name and no CR, LF, comma, space or angle bracket. */
export function isValidAddress(s: string): boolean {
  return addressProblem(s) === null;
}

function formatDate(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) throw new TypeError(`date "${iso.slice(0, 40)}" is not a real time`);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${DAYS[t.getUTCDay()]}, ${two(t.getUTCDate())} ${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()} ${two(t.getUTCHours())}:${two(t.getUTCMinutes())}:${two(t.getUTCSeconds())} +0000`;
}

/** An address list, one address per physical line, so no line grows with the number of recipients. */
function addressHeader(name: string, addresses: string[]): string {
  for (const a of addresses) if (!isValidAddress(a)) throw new TypeError(`"${String(a).slice(0, 60)}" is not a valid address`);
  return `${name}: ${addresses.join(',\r\n ')}`;
}

/** The Subject header. Plain printable ASCII is folded at its spaces when every line then fits in 78 characters; anything else (a token that does not fit, text that could pass for an encoded word) becomes RFC 2047 B words that never split a character. */
function subjectHeader(subject: string): string {
  if (subject === '') return 'Subject: ';
  const lines: string[] = [];
  if (PLAIN_SUBJECT.test(subject) && !subject.includes('=?')) {
    let line = 'Subject:';
    for (const token of subject.split(' ')) {
      if (line.length + 1 + token.length > MAX_LINE && line !== 'Subject:') { lines.push(line); line = ''; }
      line += ` ${token}`;
    }
    lines.push(line);
    if (lines.every((l) => l.length <= MAX_LINE)) return lines.join('\r\n');
    lines.length = 0;
  }
  let chunk = '';
  let bytes = 0;
  const flush = (): void => {
    lines.push(`${lines.length === 0 ? 'Subject:' : ''} =?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`);
    chunk = '';
    bytes = 0;
  };
  for (const char of subject) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > MAX_WORD_BYTES) flush();
    chunk += char;
    bytes += size;
  }
  flush();
  return lines.join('\r\n');
}

function base64Lines(text: string): string {
  const encoded = Buffer.from(text.replace(/\r\n|\r|\n/g, '\r\n'), 'utf8').toString('base64');
  let out = '';
  for (let i = 0; i < encoded.length; i += BODY_LINE) out += `${encoded.slice(i, i + BODY_LINE)}\r\n`;
  return out;
}

const contentHeaders = (type: string): string => `Content-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64`;

/**
 * The RFC 5322 message for Gmail's `raw` field. Bcc stays in the headers because Gmail reads recipients from them and removes it before delivery.
 * Every line ends in CRLF; the same message always builds the same bytes.
 */
export function buildMime(msg: OutboundMessage): string {
  if (!MESSAGE_ID.test(msg.messageId)) throw new TypeError('message id must look like <local@domain>');
  const headers = [addressHeader('From', [msg.from]), addressHeader('To', msg.to)];
  if (msg.cc.length > 0) headers.push(addressHeader('Cc', msg.cc));
  if (msg.bcc.length > 0) headers.push(addressHeader('Bcc', msg.bcc));
  headers.push(subjectHeader(msg.subject), `Date: ${formatDate(msg.date)}`, `Message-ID: ${msg.messageId}`, 'MIME-Version: 1.0');
  if (msg.html === null) {
    headers.push(contentHeaders('text/plain'));
    return `${headers.join('\r\n')}\r\n\r\n${base64Lines(msg.text)}`;
  }
  const boundary = `=_acrm_${sha256Hex(msg.messageId).slice(0, 32)}`;
  headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
  const part = (type: string, text: string): string => `--${boundary}\r\n${contentHeaders(type)}\r\n\r\n${base64Lines(text)}`;
  return `${headers.join('\r\n')}\r\n\r\n${part('text/plain', msg.text)}${part('text/html', msg.html)}--${boundary}--\r\n`;
}

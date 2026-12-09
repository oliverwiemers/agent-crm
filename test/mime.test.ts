import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { addressProblem, buildMime, hasLoneSurrogate, isValidAddress } from '../src/email/mime.ts';
import type { OutboundMessage } from '../src/core/types.ts';
import { RUNS } from './property/arbitraries.ts';

const MSG: OutboundMessage = {
  from: 'me@example.com', to: ['a@x.test', 'b@x.test'], cc: [], bcc: [], subject: 'Hello', text: 'Hi there\nsecond line',
  html: null, messageId: '<eml_abc.1@example.com>', date: '2026-12-09T10:00:00.000Z',
};
const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

/** Splits a message at the first blank line; unfolds the header block into one string per header. */
function parse(mime: string): { headers: string[]; rawHeaders: string; body: string } {
  const at = mime.indexOf('\r\n\r\n');
  const rawHeaders = mime.slice(0, at);
  return { rawHeaders, headers: rawHeaders.replace(/\r\n(?=[ \t])/g, '').split('\r\n'), body: mime.slice(at + 4) };
}

/** Decodes RFC 2047 B words, joining adjacent words; fails on any word over 75 characters or one whose bytes are not whole UTF-8 characters. */
function decodeWords(value: string): string {
  const joined = value.replace(/(\?=)\s+(=\?UTF-8\?B\?)/gi, '$1$2');
  return joined.replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]*)\?=/gi, (word, payload: string) => {
    assert.ok(word.length <= 75, `encoded word of ${word.length} characters`);
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(payload, 'base64'));
  });
}

test('plain text message has the pinned headers and CRLF line endings', () => {
  const mime = buildMime(MSG);
  assert.equal(mime, [
    'From: me@example.com',
    'To: a@x.test,',
    ' b@x.test',
    'Subject: Hello',
    'Date: Wed, 09 Dec 2026 10:00:00 +0000',
    'Message-ID: <eml_abc.1@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64('Hi there\r\nsecond line'),
    '',
  ].join('\r\n'));
  assert.equal(mime.replace(/\r\n/g, '').includes('\n'), false, 'no bare LF');
  assert.equal(mime.replace(/\r\n/g, '').includes('\r'), false, 'no bare CR');
});

test('Cc comes after To and Bcc after Cc, before Subject', () => {
  const { headers } = parse(buildMime({ ...MSG, to: ['a@x.test'], cc: ['c@x.test'], bcc: ['d@x.test'] }));
  assert.deepEqual(headers.slice(0, 5), ['From: me@example.com', 'To: a@x.test', 'Cc: c@x.test', 'Bcc: d@x.test', 'Subject: Hello']);
});

test('non-ASCII subject is RFC 2047 encoded and decodes back to the original', () => {
  const subject = 'Grüße 🎉 Zoë';
  const { headers, rawHeaders } = parse(buildMime({ ...MSG, subject }));
  const line = headers.find((h) => h.startsWith('Subject: '))!;
  assert.match(line, /=\?UTF-8\?B\?/);
  assert.equal(decodeWords(line.slice('Subject: '.length)), subject);
  assert.equal([...rawHeaders].every((c) => c.charCodeAt(0) < 128), true, 'headers are ASCII');
});

test('html makes multipart/alternative with text first, and the same message builds the same bytes', () => {
  const msg = { ...MSG, html: '<p>Hi <b>there</b></p>' };
  const mime = buildMime(msg);
  assert.equal(mime, buildMime(msg));
  const { headers, body } = parse(mime);
  const type = headers.find((h) => h.startsWith('Content-Type: '))!;
  const boundary = /boundary="([^"]+)"/.exec(type)![1]!;
  assert.match(type, /^Content-Type: multipart\/alternative;/);
  const parts = body.split(`--${boundary}`).slice(1, -1);
  assert.equal(parts.length, 2);
  assert.match(parts[0]!, /Content-Type: text\/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n/);
  assert.match(parts[1]!, /Content-Type: text\/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n/);
  assert.ok(body.trimEnd().endsWith(`--${boundary}--`));
  assert.equal(Buffer.from(parts[1]!.split('\r\n\r\n')[1]!.replace(/\r\n/g, ''), 'base64').toString('utf8'), msg.html);
  assert.notEqual(boundary, /boundary="([^"]+)"/.exec(buildMime({ ...msg, messageId: '<other@example.com>' }))![1]);
});

test('body with   and long lines round-trips through base64', () => {
  const text = `non breaking  double  spaces ${'x'.repeat(5000)}\nÄÖÜ 🎉\t tab`;
  const { body } = parse(buildMime({ ...MSG, text }));
  const lines = body.trimEnd().split('\r\n');
  assert.ok(lines.every((l) => l.length <= 76));
  assert.equal(lines.slice(0, -1).every((l) => l.length === 76), true);
  assert.equal(Buffer.from(lines.join(''), 'base64').toString('utf8'), text.replace(/\n/g, '\r\n'));
});

test('a long recipient list folds to one address per line, so no line passes 998 characters', () => {
  const to = Array.from({ length: 300 }, (_, i) => `${'u'.repeat(60)}${i}@${'d'.repeat(60)}.example`);
  const mime = buildMime({ ...MSG, to, cc: to, bcc: to });
  for (const line of mime.split('\r\n')) assert.ok(line.length <= 998, `line of ${line.length}`);
  assert.deepEqual(parse(mime).headers.find((h) => h.startsWith('To: '))!.slice(4).split(',').map((s) => s.trim()), to);
});

test('a subject with CR, LF or other control characters cannot add a header', () => {
  for (const subject of ['Hi\r\nBcc: x@evil.test', 'Hi\nBcc: x@evil.test', 'Hi\rBcc: x', 'a\u0000b', '=?UTF-8?B?aGk=?=']) {
    const { headers, rawHeaders } = parse(buildMime({ ...MSG, subject }));
    assert.equal(headers.some((h) => h.startsWith('Bcc:')), false, subject);
    assert.equal(rawHeaders.split('\r\n').filter((l) => !/^[ \t]/.test(l)).length, 8, `header count for ${JSON.stringify(subject)}`);
    assert.equal(decodeWords(headers.find((h) => h.startsWith('Subject: '))!.slice(9)), subject);
  }
});

test('buildMime refuses a header-bound value with CR or LF', () => {
  assert.throws(() => buildMime({ ...MSG, to: ['a@x.test\r\nBcc: e@evil.test'] }), /not a valid address/);
  assert.throws(() => buildMime({ ...MSG, from: 'me@example.com\n' }), /not a valid address/);
  assert.throws(() => buildMime({ ...MSG, messageId: '<a@b>\r\nX: y' }), /message id/);
});

test('the date is formatted in UTC whatever offset the input carries', () => {
  assert.match(buildMime({ ...MSG, date: '2026-12-09T23:30:00.000+02:00' }), /\r\nDate: Wed, 09 Dec 2026 21:30:00 \+0000\r\n/);
});

test('isValidAddress rejects CR, LF, commas, display names, and empty', () => {
  for (const ok of ['a@b.test', 'first.last+tag@sub.example.co', "o'brien@x.test", 'a_b@x-y.test']) assert.equal(isValidAddress(ok), true, ok);
  const bad = ['', 'a', '@b.test', 'a@', 'a@b', 'a@@b.test', 'a@b@c.test', 'a@b.test\r\n', 'a@b.test\nBcc: x@y.test', 'a@b.test\r', 'a@b.test,c@d.test', 'Ada <a@b.test>', '<a@b.test>',
    '"Ada" a@b.test', 'a b@c.test', 'a@b .test', 'ü@b.test', 'a@bü.test', 'a@b.test;c@d.test', '(c)a@b.test', 'a@b..test', '.a@b.test', 'a.@b.test', `${'a'.repeat(250)}@b.test`, 'a@b.test\u0000'];
  for (const s of bad) assert.equal(isValidAddress(s), false, JSON.stringify(s));
  assert.match(addressProblem('zoë@b.test')!.hint, /punycode/);
  assert.match(addressProblem('a@bücher.test')!.hint, /punycode/);
});

const longTokens = fc.constantFrom('x'.repeat(70), 'y'.repeat(300), 'z'.repeat(998), 'ü'.repeat(500), '😀'.repeat(100));
const subjects = fc.oneof(
  fc.string({ unit: 'grapheme', maxLength: 300 }),
  fc.string({ unit: 'grapheme-ascii', maxLength: 998 }),
  fc.array(fc.constantFrom('word', 'é', '🎉', ' ', '  ', '=?', '?=', 'x'.repeat(40), 'ü'.repeat(30), '😀'.repeat(12), ' tail'), { maxLength: 40 }).map((a) => a.join('')),
  fc.array(fc.oneof(longTokens, fc.constantFrom('word', ' ', 'a b c')), { minLength: 1, maxLength: 6 }).map((a) => a.join(' ').slice(0, 998)),
  fc.tuple(fc.nat(200), fc.nat(200), fc.constantFrom('a', 'word', 'x'.repeat(40))).map(([lead, run, word]) => `${' '.repeat(lead)}${word}${' '.repeat(run)}${word}${' '.repeat(run)}`),
).filter((s) => !hasLoneSurrogate(s) && !/[\r\n]/.test(s));

test('a 998-character subject in one token goes through encoded words: every Subject line is at most 78 characters', () => {
  for (const subject of ['x'.repeat(998), `${'a'.repeat(60)} ${'b'.repeat(70)}`, 'x'.repeat(70)]) {
    const mime = buildMime({ ...MSG, subject });
    const { headers, rawHeaders } = parse(mime);
    for (const line of rawHeaders.split('\r\n')) assert.ok(line.length <= 78 || line.startsWith('To:') || line.startsWith('From:') || line.startsWith('Message-ID:'), `line of ${line.length}`);
    for (const line of mime.split('\r\n')) assert.ok(line.length <= 998, `line of ${line.length}`);
    assert.equal(decodeWords(headers.find((h) => h.startsWith('Subject: '))!.slice(9)), subject);
  }
});

test('property: any Unicode subject up to 998 characters decodes back, encoded words stay within 75 characters, every Subject line is at most 78, and no message line passes 998', () => {
  fc.assert(fc.property(subjects, (subject) => {
    const mime = buildMime({ ...MSG, subject });
    const { headers, rawHeaders } = parse(mime);
    const line = headers.find((h) => h.startsWith('Subject: '))!;
    assert.equal(decodeWords(line.slice('Subject: '.length)), subject);
    const subjectLines = rawHeaders.split('\r\n').slice(rawHeaders.split('\r\n').findIndex((l) => l.startsWith('Subject:'))).filter((l, i) => i === 0 || /^[ \t]/.test(l));
    for (const physical of subjectLines) assert.ok(physical.length <= 78, `Subject line of ${physical.length}: ${physical}`);
    for (const physical of mime.split('\r\n')) assert.ok(physical.length <= 998, `message line of ${physical.length}`);
  }), { numRuns: RUNS * 5 });
});

test('runs of spaces never make a continuation line of only whitespace', () => {
  for (const subject of [`a${' '.repeat(70)}b`, `${' '.repeat(80)}a`, `a${' '.repeat(200)}`, `${'a'.repeat(30)} ${' '.repeat(75)}b`]) {
    const mime = buildMime({ ...MSG, subject });
    const { headers, rawHeaders } = parse(mime);
    for (const line of rawHeaders.split('\r\n')) assert.notEqual(line.trim(), '', 'a line of only whitespace');
    assert.equal(decodeWords(headers.find((h) => h.startsWith('Subject: '))!.slice(9)), subject);
  }
});

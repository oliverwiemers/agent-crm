import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveStatus, STALE_SENDING_MS } from '../src/email/status.ts';

const NOW = '2026-01-01T00:10:00.000Z';
const ago = (ms: number): string => new Date(Date.parse(NOW) - ms).toISOString();

test('STALE_SENDING_MS is 120 seconds', () => {
  assert.equal(STALE_SENDING_MS, 120_000);
});

test('a sending email claimed more than 120 seconds ago is unknown', () => {
  assert.equal(effectiveStatus({ status: 'sending', claimed_at: ago(STALE_SENDING_MS + 1) }, NOW), 'unknown');
});

test('a sending email claimed exactly 120 seconds ago, or less, is still sending', () => {
  assert.equal(effectiveStatus({ status: 'sending', claimed_at: ago(STALE_SENDING_MS) }, NOW), 'sending');
  assert.equal(effectiveStatus({ status: 'sending', claimed_at: ago(1000) }, NOW), 'sending');
});

test('other statuses are returned as stored, whatever claimed_at says', () => {
  for (const status of ['draft', 'failed', 'sent', 'unknown', 'queued']) {
    assert.equal(effectiveStatus({ status, claimed_at: ago(10 * STALE_SENDING_MS) }, NOW), status);
  }
});

test('a sending email with no usable claimed_at stays sending', () => {
  assert.equal(effectiveStatus({ status: 'sending', claimed_at: null }, NOW), 'sending');
  assert.equal(effectiveStatus({ status: 'sending' }, NOW), 'sending');
  assert.equal(effectiveStatus({ status: 'sending', claimed_at: 'garbage' }, NOW), 'sending');
});

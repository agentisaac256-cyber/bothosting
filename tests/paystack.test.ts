import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';

// The key must exist before config is loaded, hence the dynamic import.
process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit';

test('KSh pricing rounds up to the next 10', async () => {
  const ps = await import('../src/services/paystack.ts');
  assert.equal(ps.kesForUsd(1), 130);
  assert.equal(ps.kesForUsd(5), 650);
  assert.equal(ps.kesForUsd(0.01) % 10, 0);
});

test('webhook signature: valid passes, tampered/empty fail', async () => {
  const ps = await import('../src/services/paystack.ts');
  const body = Buffer.from('{"event":"charge.success","data":{"reference":"abc"}}');
  const sig = crypto.createHmac('sha512', 'sk_test_unit').update(body).digest('hex');
  assert.equal(ps.verifyWebhookSignature(body, sig), true);
  assert.equal(ps.verifyWebhookSignature(Buffer.from('{"event":"other"}'), sig), false);
  assert.equal(ps.verifyWebhookSignature(body, ''), false);
});

// Paystack (M-Pesa + cards, Kenya). This is the same integration as the
// standalone Nexus checkout — same two endpoints, same payload shape:
//   POST https://api.paystack.co/transaction/initialize
//   GET  https://api.paystack.co/transaction/verify/:reference
// Amounts go to Paystack in the lowest unit (KES cents), so KSh 130 = 13000.

import crypto from 'crypto';
import config from '../config';

const API = 'https://api.paystack.co';

export function isConfigured(): boolean {
  const k = config.paystack.secretKey.trim();
  return !!k && k !== 'sk_test_your_secret_key_here';
}

/** KSh price for a USD price, rounded up to the next KSh 10 so prices look clean. */
export function kesForUsd(usd: number): number {
  return Math.ceil((usd * config.paystack.usdToKes) / 10) * 10;
}

export interface InitResult {
  authorization_url: string;
  access_code: string;
  reference: string;
}

export async function initializeTransaction(args: {
  email: string;
  amountKes: number;
  name: string;
  description: string;
  callbackUrl: string;
  orderRef: string; // our own payment reference, carried along in the metadata
}): Promise<InitResult> {
  const payload = {
    email: args.email,
    amount: Math.round(args.amountKes * 100),
    currency: config.paystack.currency,
    callback_url: args.callbackUrl,
    metadata: {
      custom_fields: [
        { display_name: 'Customer Name', variable_name: 'customer_name', value: args.name || 'Valued Customer' },
        { display_name: 'Description', variable_name: 'description', value: args.description || 'Checkout Payment' },
        { display_name: 'Order', variable_name: 'order_ref', value: args.orderRef },
      ],
    },
  };
  const response = await fetch(`${API}/transaction/initialize`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.paystack.secretKey.trim()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  const data: any = await response.json().catch(() => ({}));
  if (!response.ok || !data.status) {
    throw new Error(data.message || 'Failed to initialize payment with Paystack.');
  }
  return data.data as InitResult;
}

export interface VerifyData {
  status: string; // 'success' | 'failed' | 'abandoned' | 'pending' | ...
  reference: string;
  amount: number; // KES cents
  currency: string;
  gateway_response?: string;
  channel?: string;
}

export async function verifyTransaction(reference: string): Promise<VerifyData> {
  const response = await fetch(`${API}/transaction/verify/${encodeURIComponent(reference)}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${config.paystack.secretKey.trim()}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  const data: any = await response.json().catch(() => ({}));
  if (!response.ok || !data.status) {
    throw new Error(data.message || 'Failed to verify transaction with Paystack.');
  }
  return data.data as VerifyData;
}

/** Paystack signs webhooks with HMAC-SHA512 of the raw body using the secret key. */
export function verifyWebhookSignature(rawBody: Buffer | string, signature: string): boolean {
  if (!signature) return false;
  const expected = crypto.createHmac('sha512', config.paystack.secretKey.trim()).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

import express, { type Request, type Response } from 'express';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import * as db from '../db';
import config from '../config';
import * as marzpay from '../services/marzpay';
import * as paystack from '../services/paystack';
import * as marzCountries from '../services/marzCountries';
import * as notifications from '../services/notifications';
import { requireAuth } from '../middleware/auth';
import type { User } from '../types';

const router = express.Router();

// Payment attempts cost real requests to MarzPay and touch real money —
// limit per IP so this can't be hammered.
const payLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
});

function flash(req: Request, type: 'success' | 'error', message: string): void {
  req.session.flash = { type, message };
}

// ── Initiate top-up ─────────────────────────────────────

router.post('/topup/pay', requireAuth, payLimiter, async (req: Request, res: Response) => {
  const user = req.user as User;
  if (!marzpay.isConfigured()) {
    flash(req, 'error', 'Automatic payments are not configured yet. Contact support.');
    return res.redirect('/topup');
  }

  const packageId = String(req.body.packageId || '');
  const phoneRaw = String(req.body.phone || '');
  const pkg = config.coinPackages.find((p) => String(p.coins) === packageId);

  if (!pkg) {
    flash(req, 'error', 'Please select a valid coin package.');
    return res.redirect('/topup');
  }

  const country = marzCountries.getCountry(req.body.country || config.marzpay.country);
  if (!country) {
    flash(req, 'error', 'Please choose your country.');
    return res.redirect('/topup');
  }
  const phone = marzCountries.normalizePhone(phoneRaw, country);
  if (!phone) {
    flash(req, 'error', `Enter a valid ${country.name} mobile number (e.g. ${country.example}).`);
    return res.redirect('/topup');
  }
  const amountLocal = marzCountries.priceFor(pkg, country); // same function the page used to show the price

  // Guard against double-submits firing two mobile money prompts —
  // if there's already a pending request from the last 90s, send them
  // back to that one instead of starting a new charge.
  const recent = await db.listPaymentsForUser(user.id, 1);
  const last = recent[0];
  if (last && last.status === 'pending' && Date.now() - Number(last.created_at) < 90 * 1000) {
    flash(req, 'error', 'A payment request is already in progress — check your phone or wait a moment before retrying.');
    return res.redirect(`/topup/status/${last.id}`);
  }

  const reference = marzpay.generateReference();
  const callbackUrl = `${config.server.baseUrl}/webhooks/marzpay`;

  let payment;
  try {
    payment = await db.createPayment({
      userId: user.id,
      reference,
      coins: pkg.coins,
      amountUgx: pkg.amountUgx, // UGX-equivalent, kept for reports whatever the country
      phoneNumber: phone,
      country: country.code,
      currency: country.currency,
      amountLocal,
    });
  } catch (err) {
    console.error('[payments] createPayment failed:', err);
    flash(req, 'error', 'Could not start payment. Please try again.');
    return res.redirect('/topup');
  }

  try {
    const result = await marzpay.collectMoney({
      amount: amountLocal,
      country: country.code,
      phoneNumber: phone,
      reference,
      description: `${pkg.coins} JC top-up — ${config.branding.siteName}`,
      callbackUrl,
      metadata: [
        { orderId: reference },
        { userId: String(user.id) },
        { coins: String(pkg.coins) },
        { email: user.email, isPII: true },
      ],
    });

    const marzUuid = result?.data?.transaction?.uuid || null;
    if (marzUuid) {
      await db.updatePaymentStatus(payment.id, {
        status: 'pending',
        marzUuid,
        provider: result?.data?.collection?.provider || null,
      });
    }

    flash(req, 'success', `Payment request sent to ${phone}. Approve the prompt on your phone. Coins will appear automatically once paid.`);
    return res.redirect(`/topup/status/${payment.id}`);
  } catch (err: any) {
    console.error('[payments] MarzPay collect failed:', err.message, err.response || '');
    await db.updatePaymentStatus(payment.id, {
      status: 'failed',
      failureMessage: err.message,
    });
    flash(req, 'error', err.message || 'Payment provider rejected the request. Try again or use a different number.');
    return res.redirect('/topup');
  }
});

// ── Initiate a manual MiniPay top-up ─────────────────────
// No live provider call here — this just opens a tracked payment
// request (status 'pending') and hands the user off to the status
// page, which shows the send-money instructions and a WhatsApp button
// for submitting proof. An admin reviews it from Admin -> Payments.

router.post('/topup/minipay', requireAuth, payLimiter, async (req: Request, res: Response) => {
  const user = req.user as User;
  const packageId = String(req.body.packageId || '');
  const pkg = config.coinPackages.find((p) => String(p.coins) === packageId);

  if (!pkg) {
    flash(req, 'error', 'Please select a valid coin package.');
    return res.redirect('/topup');
  }

  const reference = `JX-MP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  try {
    const payment = await db.createPayment({
      userId: user.id,
      reference,
      coins: pkg.coins,
      amountUgx: pkg.amountUgx,
    });
    await db.updatePaymentStatus(payment.id, { status: 'pending', provider: 'minipay-manual' });
    res.redirect(`/topup/status/${payment.id}`);
  } catch (err) {
    console.error('[payments] createPayment (minipay) failed:', err);
    flash(req, 'error', 'Could not start payment. Please try again.');
    res.redirect('/topup');
  }
});

// ── Paystack (M-Pesa + card, Kenya) ─────────────────────
// Same flow as the Nexus checkout: initialize a Paystack transaction, send
// the buyer to Paystack's page, then verify with Paystack before crediting.
// Covers both bot coins (packageId) and hosting coins (plan = pro1 / pro2).

/** Verifies a Paystack payment with Paystack itself and credits it exactly once. */
async function settlePaystackPayment(payment: Awaited<ReturnType<typeof db.getPaymentById>>): Promise<'completed' | 'failed' | 'pending'> {
  if (!payment) return 'pending';
  if (payment.status === 'completed') return 'completed';
  if (payment.status === 'failed' || !payment.paystack_ref) return payment.status === 'failed' ? 'failed' : 'pending';

  const v = await paystack.verifyTransaction(payment.paystack_ref);
  if (v.status === 'success') {
    // Never credit on the status alone: the amount and currency must match what we asked for.
    const expectedCents = Number(payment.amount_kes) * 100;
    if (v.currency !== config.paystack.currency || Number(v.amount) < expectedCents) {
      console.warn(`[paystack] amount/currency mismatch for ${payment.reference}: got ${v.amount} ${v.currency}, expected ${expectedCents}`);
      await db.updatePaymentStatus(payment.id, { status: 'failed', failureMessage: 'The amount paid did not match this order. Contact support with your reference.' });
      return 'failed';
    }
    const result = await db.completePaymentAndCredit(payment.reference);
    await db.updatePaymentStatus(payment.id, { status: 'completed', provider: 'paystack', providerTxnId: v.channel || null });
    if (result.ok && result.payment) {
      console.log(`[paystack] credited ${result.payment.coins} to user ${result.payment.user_id} (${payment.reference})`);
      const buyer = await db.getUserById(result.payment.user_id);
      if (buyer) notifications.notifyPaymentCompleted(buyer, result.payment).catch((err) => console.error('[payments] completion email failed:', err));
    }
    return 'completed';
  }
  if (v.status === 'failed' || v.status === 'reversed') {
    await db.updatePaymentStatus(payment.id, { status: 'failed', failureMessage: v.gateway_response || 'The payment was not completed. You were not charged.' });
    return 'failed';
  }
  return 'pending'; // 'abandoned' / 'pending' / 'ongoing' — still waiting on the buyer
}

router.post('/topup/paystack', requireAuth, payLimiter, async (req: Request, res: Response) => {
  const user = req.user as User;
  if (!paystack.isConfigured()) {
    flash(req, 'error', 'Kenya payments (M-Pesa / card) are not set up yet. Use MiniPay, or contact support.');
    return res.redirect('/topup');
  }

  // What is being bought: a hosting plan (HC) or a bot-coin package (JC).
  const planId = String(req.body.plan || '');
  let coins = 0, usd = 0, prefix = 'JX-PS', label = '';
  if (planId) {
    const mult = planId === 'pro2' ? 2 : planId === 'pro1' ? 1 : 0;
    if (!mult) {
      flash(req, 'error', 'Choose a valid hosting plan.');
      return res.redirect('/topup#hosting');
    }
    coins = config.sites.proCoins * mult;
    usd = config.sites.proUsd * mult;
    prefix = 'JX-HC-PS'; // "JX-HC-" routes the credit to the hosting wallet
    label = `${coins} hosting coins`;
  } else {
    const pkg = config.coinPackages.find((p) => String(p.coins) === String(req.body.packageId || ''));
    if (!pkg) {
      flash(req, 'error', 'Please select a valid coin package.');
      return res.redirect('/topup');
    }
    coins = pkg.coins; usd = pkg.usd; label = `${pkg.coins} JC`;
  }

  const amountKes = paystack.kesForUsd(usd);
  const reference = `${prefix}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  let payment;
  try {
    payment = await db.createPayment({
      userId: user.id,
      reference,
      coins,
      amountUgx: Math.round(usd * config.sites.usdToUgx), // kept so admin lists and the receipt stay consistent
    });
  } catch (err) {
    console.error('[paystack] createPayment failed:', err);
    flash(req, 'error', 'Could not start payment. Please try again.');
    return res.redirect('/topup');
  }

  // The buyer comes back to the same host they paid from (like the Nexus checkout does).
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0];
  const host = String(req.headers['x-forwarded-host'] || req.get('host'));
  const callbackUrl = `${proto}://${host}/topup/paystack/callback`;

  try {
    const init = await paystack.initializeTransaction({
      email: user.email,
      amountKes,
      name: user.username || user.email.split('@')[0],
      description: `${label} — ${config.branding.siteName}`,
      callbackUrl,
      orderRef: reference,
    });
    await db.setPaymentPaystack(payment.id, init.reference, amountKes);
    return res.redirect(init.authorization_url);
  } catch (err: any) {
    console.error('[paystack] initialize failed:', err.message);
    await db.updatePaymentStatus(payment.id, { status: 'failed', failureMessage: err.message });
    flash(req, 'error', err.message || 'Paystack rejected the request. Try again.');
    return res.redirect(planId ? '/topup#hosting' : '/topup');
  }
});

// Paystack sends the buyer back here (?reference=...&trxref=...). No login
// needed: everything is decided by asking Paystack, never by the URL.
router.get('/topup/paystack/callback', async (req: Request, res: Response) => {
  const ref = String(req.query.reference || req.query.trxref || '');
  if (!ref) return res.redirect('/topup');
  try {
    const payment = await db.getPaymentByPaystackRef(ref);
    if (!payment) return res.redirect('/topup');
    await settlePaystackPayment(payment);
    return res.redirect(`/topup/status/${payment.id}`);
  } catch (err) {
    console.error('[paystack] callback failed:', err);
    const payment = await db.getPaymentByPaystackRef(ref).catch(() => null);
    return res.redirect(payment ? `/topup/status/${payment.id}` : '/topup');
  }
});

// Webhook: lets the credit land even if the buyer closes the browser before
// being sent back. Verified by Paystack's HMAC signature.
router.post('/webhooks/paystack', async (req: Request, res: Response) => {
  const raw: Buffer | undefined = (req as any).rawBody;
  const signature = String(req.headers['x-paystack-signature'] || '');
  if (!paystack.isConfigured() || !raw || !paystack.verifyWebhookSignature(raw, signature)) {
    console.warn('[paystack webhook] rejected: bad or missing signature');
    return res.status(401).send('Invalid signature');
  }
  try {
    const event = req.body?.event;
    const ref = req.body?.data?.reference;
    console.log(`[paystack webhook] event=${event} reference=${ref}`);
    if (event === 'charge.success' && ref) {
      const payment = await db.getPaymentByPaystackRef(String(ref));
      if (payment) await settlePaystackPayment(payment);
    }
  } catch (err) {
    console.error('[paystack webhook] processing error:', err);
  }
  res.status(200).json({ received: true });
});

// ── Payment status page ─────────────────────────────────

router.get('/topup/status/:id', requireAuth, async (req: Request, res: Response) => {
  const authUser = req.user as User;
  const payment = await db.getPaymentById(req.params.id);
  if (!payment || payment.user_id !== authUser.id) {
    return res.status(404).render('404', { title: 'Not found' });
  }
  // Refresh user coins in case webhook already credited
  const user = await db.getUserById(authUser.id);

  // Payments don't store a USD price (no schema change for a display
  // value) — looked up from the package it was created from instead;
  // falls back to a rough estimate if the package list has changed
  // since (e.g. an old payment for a since-removed tier).
  const matchingPkg = config.coinPackages.find((p) => p.coins === payment.coins);
  // Web-hosting plan payments (JX-HS-…) have their own USD price, so work
  // it back from the UGX amount rather than matching a coin package.
  const packageUsd = payment.reference.startsWith('JX-HC-')
    ? Number(payment.amount_ugx) / config.sites.usdToUgx
    : matchingPkg ? matchingPkg.usd : Number(payment.amount_ugx) / 3865;

  const whatsappMessage =
    `Hi! I'm purchasing coins on ${config.branding.siteName}.\n\n` +
    `Reference: ${payment.reference}\n` +
    `Package: ${payment.coins} JC\n` +
    `Amount sent: ${Number(payment.amount_ugx).toLocaleString()} UGX\n` +
    `Account: ${authUser.email}\n\n` +
    `I've attached my payment screenshot below.`;

  res.render('topup-status', {
    title: 'Payment status',
    payment,
    user,
    packageUsd,
    minipayNumber: config.payments.minipay.number,
    whatsappProofUrl: `https://wa.me/${config.payments.minipay.whatsappNumber}?text=${encodeURIComponent(whatsappMessage)}`,
  });
});

const paystackLastCheck = new Map<number, number>();

// JSON poll endpoint for the status page
router.get('/topup/status/:id/json', requireAuth, async (req: Request, res: Response) => {
  const authUser = req.user as User;
  const payment = await db.getPaymentById(req.params.id);
  if (!payment || payment.user_id !== authUser.id) {
    return res.status(404).json({ error: 'not_found' });
  }
  let current = payment;
  if (payment.status === 'pending' && payment.provider === 'paystack' && payment.paystack_ref && paystack.isConfigured()) {
    const last = paystackLastCheck.get(payment.id) || 0;
    if (Date.now() - last > 4000) {
      paystackLastCheck.set(payment.id, Date.now());
      try {
        await settlePaystackPayment(payment);
        current = (await db.getPaymentById(payment.id)) || payment;
      } catch (err) {
        console.error('[paystack] poll verify failed:', err);
      }
    }
  }
  const user = await db.getUserById(authUser.id);
  res.json({
    status: current.status,
    coins: payment.coins,
    balance: user!.coins,
    failure_message: current.failure_message,
  });
});

// ── MarzPay webhook (no auth — verified by signature if configured) ──

router.post('/webhooks/marzpay', express.json({ type: '*/*' }), async (req: Request, res: Response) => {
  // Always acknowledge quickly so MarzPay does not retry unnecessarily
  const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
  const timestamp = req.headers['x-marzpay-timestamp'] || '';
  const signature = req.headers['x-marzpay-signature'] || '';

  if (config.marzpay.webhookSecret) {
    if (!marzpay.verifyWebhookSignature(rawBody, timestamp, signature)) {
      console.warn('[marzpay webhook] invalid signature');
      return res.status(401).send('Invalid signature');
    }
  } else {
    // No MARZPAY_WEBHOOK_SECRET set — signature is NOT verified, so
    // anyone who obtains a payment reference could fake a completed
    // event and credit themselves coins. Set MARZPAY_WEBHOOK_SECRET
    // (enable signing in the MarzPay dashboard) to close this gap.
    console.warn('[marzpay webhook] WARNING: processing unverified webhook — MARZPAY_WEBHOOK_SECRET is not set');
  }

  const payload = typeof req.body === 'object' && req.body !== null ? req.body : {};
  const eventType = payload.event_type || '';
  const txn = payload.transaction || {};
  const collection = payload.collection || {};
  const reference = txn.reference;

  console.log(`[marzpay webhook] event=${eventType} reference=${reference} status=${txn.status}`);

  if (!reference) {
    return res.status(200).json({ received: true });
  }

  try {
    const payment = await db.getPaymentByReference(reference);
    if (!payment) {
      console.warn('[marzpay webhook] unknown reference', reference);
      return res.status(200).json({ received: true });
    }

    if (eventType === 'collection.completed' || txn.status === 'completed') {
      const result = await db.completePaymentAndCredit(reference);
      if (result.ok && result.payment) {
        console.log(`[marzpay webhook] credited ${result.payment.coins} JC to user ${result.payment.user_id}`);
        const buyer = await db.getUserById(result.payment.user_id);
        if (buyer) notifications.notifyPaymentCompleted(buyer, result.payment).catch((err) => console.error('[payments] completion email failed:', err));
      } else {
        console.log(`[marzpay webhook] skip credit: ${result.reason}`);
      }
      await db.updatePaymentStatus(payment.id, {
        status: 'completed',
        provider: collection.provider || txn.provider,
        providerTxnId: collection.provider_transaction_id || null,
        marzUuid: txn.uuid,
      });
    } else if (eventType === 'collection.failed' || txn.status === 'failed' || txn.status === 'cancelled') {
      await db.updatePaymentStatus(payment.id, {
        status: 'failed',
        provider: collection.provider || txn.provider,
        providerTxnId: collection.provider_transaction_id || null,
        marzUuid: txn.uuid,
        failureMessage: `Payment ${txn.status || 'failed'}`,
      });
    }
  } catch (err) {
    console.error('[marzpay webhook] processing error:', err);
    // Still return 200 so MarzPay does not keep retrying a permanent error
  }

  res.status(200).json({ received: true });
});

export default router;

// Countries MarzPay collects mobile money in ("set `country` on each request").
// One place that knows, per country: dial code, how local numbers look, the
// local currency and its price. Used by the top-up page AND the server, so the
// price shown is exactly the price charged.
//
// Exchange rates are approximate mid-market values per 1 USD. Override any of
// them without a code change by setting MARZPAY_USD_RATES in Railway, e.g.
//   {"KES":130,"XOF":575}
import config from '../config';
import type { CoinPackage } from '../types';

export interface MarzCountry {
  code: string;      // ISO country code sent to MarzPay
  name: string;
  flag: string;
  dial: string;      // without '+'
  currency: string;
  rate: number;      // local currency per 1 USD
  round: number;     // charge is rounded UP to a multiple of this
  digits: RegExp;    // national number (no country code, no trunk 0)
  keepZero?: boolean;// a leading 0 is part of the number (e.g. Côte d'Ivoire), not a trunk prefix
  example: string;
  networks: string;
}

const DEFAULT_RATES: Record<string, number> = {
  UGX: 3865, KES: 129, RWF: 1450, CDF: 2850, ZMW: 26, XAF: 590, XOF: 590, SLE: 23,
};

function rateOverrides(): Record<string, number> {
  try {
    const parsed = JSON.parse(process.env.MARZPAY_USD_RATES || '{}');
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) if (Number(v) > 0) out[k.toUpperCase()] = Number(v);
    return out;
  } catch {
    return {};
  }
}

const rates = { ...DEFAULT_RATES, ...rateOverrides() };

export const COUNTRIES: MarzCountry[] = [
  { code: 'UG', name: 'Uganda',               flag: '🇺🇬', dial: '256', currency: 'UGX', rate: rates.UGX, round: 100, digits: /^7\d{8}$/,      example: '0772 123 456', networks: 'MTN · Airtel' },
  { code: 'KE', name: 'Kenya',                flag: '🇰🇪', dial: '254', currency: 'KES', rate: rates.KES, round: 1,   digits: /^[17]\d{8}$/,   example: '0712 345 678', networks: 'M-Pesa · Airtel' },
  { code: 'RW', name: 'Rwanda',               flag: '🇷🇼', dial: '250', currency: 'RWF', rate: rates.RWF, round: 10,  digits: /^7\d{8}$/,      example: '0788 123 456', networks: 'MTN · Airtel' },
  { code: 'CD', name: 'DR Congo',             flag: '🇨🇩', dial: '243', currency: 'CDF', rate: rates.CDF, round: 100, digits: /^[89]\d{8}$/,   example: '0991 234 567', networks: 'M-Pesa · Airtel · Orange' },
  { code: 'ZM', name: 'Zambia',               flag: '🇿🇲', dial: '260', currency: 'ZMW', rate: rates.ZMW, round: 1,   digits: /^[79]\d{8}$/,   example: '0977 123 456', networks: 'MTN · Airtel · Zamtel' },
  { code: 'CM', name: 'Cameroon',             flag: '🇨🇲', dial: '237', currency: 'XAF', rate: rates.XAF, round: 25,  digits: /^6\d{8}$/,      example: '6 71 23 45 67', networks: 'MTN · Orange' },
  { code: 'BJ', name: 'Benin',                flag: '🇧🇯', dial: '229', currency: 'XOF', rate: rates.XOF, round: 25,  digits: /^(\d{8}|\d{10})$/, keepZero: true, example: '01 97 12 34 56', networks: 'MTN · Moov' },
  { code: 'CI', name: "Côte d'Ivoire",        flag: '🇨🇮', dial: '225', currency: 'XOF', rate: rates.XOF, round: 25,  digits: /^\d{10}$/,      keepZero: true, example: '07 12 34 56 78', networks: 'Orange · MTN · Moov' },
  { code: 'GA', name: 'Gabon',                flag: '🇬🇦', dial: '241', currency: 'XAF', rate: rates.XAF, round: 25,  digits: /^\d{7,8}$/,     keepZero: true, example: '06 12 34 56', networks: 'Airtel · Moov' },
  { code: 'SN', name: 'Senegal',              flag: '🇸🇳', dial: '221', currency: 'XOF', rate: rates.XOF, round: 25,  digits: /^7\d{8}$/,      example: '77 123 45 67', networks: 'Orange · Free · Wave' },
  { code: 'SL', name: 'Sierra Leone',         flag: '🇸🇱', dial: '232', currency: 'SLE', rate: rates.SLE, round: 1,   digits: /^\d{8}$/,       example: '076 123 456', networks: 'Orange · Africell' },
];

export function getCountry(code: unknown): MarzCountry | null {
  const c = String(code || '').toUpperCase();
  return COUNTRIES.find((x) => x.code === c) || null;
}

/** What to charge for a package in this country, in whole local currency units. */
export function priceFor(pkg: Pick<CoinPackage, 'usd' | 'amountUgx'>, country: MarzCountry): number {
  if (country.code === 'UG') return pkg.amountUgx; // the explicit Uganda price list stays as configured
  const raw = pkg.usd * country.rate;
  return Math.max(country.round, Math.ceil(raw / country.round) * country.round);
}

/** Local number -> E.164 ("+254712345678"), or null if it can't be a number in that country. */
export function normalizePhone(raw: unknown, country: MarzCountry): string | null {
  let p = String(raw || '').replace(/[\s\-().]/g, '');
  if (p.startsWith('+')) p = p.slice(1);
  else if (p.startsWith('00')) p = p.slice(2);
  if (p.startsWith(country.dial) && p.length > country.dial.length + 6) p = p.slice(country.dial.length);
  if (!country.keepZero && p.startsWith('0')) p = p.slice(1);
  if (!/^\d+$/.test(p) || !country.digits.test(p)) return null;
  return `+${country.dial}${p}`;
}

export function formatMoney(amount: number, currency: string): string {
  return `${Number(amount).toLocaleString('en-US')} ${currency}`;
}

// Everything the top-up page needs, computed once per request.
export function pageData(packages: CoinPackage[]) {
  return {
    countries: COUNTRIES.map((c) => ({ code: c.code, name: c.name, flag: c.flag, dial: c.dial, currency: c.currency, example: c.example, networks: c.networks })),
    prices: Object.fromEntries(COUNTRIES.map((c) => [c.code, Object.fromEntries(packages.map((p) => [p.coins, priceFor(p, c)]))])),
    defaultCountry: getCountry(config.marzpay.country) ? config.marzpay.country.toUpperCase() : 'UG',
  };
}

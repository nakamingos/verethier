import { consentCommitment } from './consent-proof.util';
import {
  getPkhfromPk,
  validateAddress,
  validatePublicKey,
  validateSignature,
  verifySignature,
  ValidationResult,
} from '@taquito/utils';

/** Personal (implicit) Tezos accounts. KT1 contracts can't sign, and tz5 has no wallet support yet. */
const TEZOS_ACCOUNT = /^tz[1-4][1-9A-HJ-NP-Za-km-z]{33}$/;
const PUBLIC_KEY = /^(edpk|sppk|p2pk|BLpk)[1-9A-HJ-NP-Za-km-z]{40,100}$/;
const SIGNATURE = /^(edsig|spsig1|p2sig|BLsig|sig)[1-9A-HJ-NP-Za-km-z]{80,200}$/;

export function isTezosAddress(value: unknown): value is string {
  return typeof value === 'string' && TEZOS_ACCOUNT.test(value) && validateAddress(value) === ValidationResult.VALID;
}

export function normalizeTezosAddress(value: string): string {
  if (!isTezosAddress(value)) throw new Error('Use a Tezos account address (tz1, tz2, tz3 or tz4).');
  return value;
}

/** The wallet's public key, which must belong to the address. Beacon returns it when the wallet connects. */
export function normalizeTezosPublicKey(address: string, publicKey: string): string {
  normalizeTezosAddress(address);
  if (typeof publicKey !== 'string' || !PUBLIC_KEY.test(publicKey) || validatePublicKey(publicKey) !== ValidationResult.VALID)
    throw new Error('Invalid Tezos public key.');
  let owner: string;
  try { owner = getPkhfromPk(publicKey); } catch { throw new Error('Invalid Tezos public key.'); }
  if (owner !== address) throw new Error('This public key does not belong to the Tezos address.');
  return publicKey;
}

/**
 * Wallets sign text as a packed Michelson string: 05 (pack), 01 (string), a 4-byte length, then the bytes.
 * Temple and Kukai show the decoded text, and Michelson strings must be printable ASCII or newlines.
 */
export function tezosPayload(message: string): string {
  if (typeof message !== 'string' || !message || !/^[\x20-\x7e\n]+$/.test(message)) throw new Error('Invalid Tezos message.');
  const bytes = Buffer.from(message, 'utf8');
  if (bytes.length > 8192) throw new Error('Invalid Tezos message.');
  return '0501' + bytes.length.toString(16).padStart(8, '0') + bytes.toString('hex');
}

export function verifyTezosMessage(address: string, publicKey: string, message: string, signature: string): void {
  try {
    normalizeTezosPublicKey(address, publicKey);
    if (typeof signature !== 'string' || !SIGNATURE.test(signature) || validateSignature(signature) !== ValidationResult.VALID)
      throw new Error();
    if (!verifySignature(tezosPayload(message), publicKey, signature)) throw new Error();
  } catch {
    throw new Error('Invalid Tezos signature.');
  }
}

export function tezosMessage(input: {
  origin: string;
  purpose: 'verification' | 'wallet_link';
  address: string;
  nonce: string;
  expiry: number;
  privacy?: string;
  issuedAt?: Date;
}): string {
  const url = new URL(input.origin);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Invalid verification origin.');
  normalizeTezosAddress(input.address);
  for (const value of [input.nonce, input.privacy]) {
    if (value !== undefined && (typeof value !== 'string' || !/^[\x20-\x7e]*$/.test(value)))
      throw new Error('Invalid Tezos challenge.');
  }
  if (!Number.isSafeInteger(input.expiry) || input.expiry * 1000 <= Date.now())
    throw new Error('Verification has expired.');
  const issuedAt = (input.issuedAt ?? new Date()).toISOString();
  const message = [
    // "Tezos Signed Message: <dapp> <time> <text>" is the format wallets expect for sign-in messages.
    `Tezos Signed Message: ${url.origin} ${issuedAt} Bouncer Tezos wallet proof`,
    '',
    'Network: Tezos mainnet',
    `Purpose: ${input.purpose}`,
    `Address: ${input.address}`,
    `Nonce: ${input.nonce}`,
    `Expires at: ${new Date(input.expiry * 1000).toISOString()}`,
    ...(input.privacy !== undefined ? [`Consent hash: ${consentCommitment(input.nonce, input.privacy)}`] : []),
    '',
    input.purpose === 'wallet_link'
      ? 'Link this wallet to Bouncer. This does not verify community roles.'
      : 'Verify this wallet for eligible Discord roles.',
    'This message does not authorize transactions, transfers or spending.',
  ].join('\n');
  tezosPayload(message);
  return message;
}

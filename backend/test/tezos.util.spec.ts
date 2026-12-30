import { InMemorySigner } from '@taquito/signer';
import { b58Encode, PrefixV2 } from '@taquito/utils';
import {
  isTezosAddress,
  normalizeTezosAddress,
  normalizeTezosPublicKey,
  tezosMessage,
  tezosPayload,
  verifyTezosMessage,
} from '@/utils/tezos.util';

// The public BIP-39 test mnemonic and a fixed BLS key: test-only keys, never real wallets.
const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const blsKey = () => { const raw = new Uint8Array(32); raw[31] = 7; return b58Encode(raw, PrefixV2.BLS12_381SecretKey); };
const signers: Array<[string, () => InMemorySigner]> = [
  ['tz1 (Ed25519)', () => InMemorySigner.fromMnemonic({ mnemonic, curve: 'ed25519' })],
  ['tz2 (secp256k1)', () => InMemorySigner.fromMnemonic({ mnemonic, curve: 'secp256k1' })],
  ['tz3 (P-256)', () => InMemorySigner.fromMnemonic({ mnemonic, curve: 'p256' })],
  ['tz4 (BLS)', () => new InMemorySigner(blsKey())],
];
const expiry = () => Math.floor(Date.now() / 1000) + 600;

async function signed(signer: InMemorySigner, message: string) {
  return { address: await signer.publicKeyHash(), publicKey: await signer.publicKey(), signature: (await signer.sign(tezosPayload(message))).prefixSig };
}

describe('Tezos wallet proofs', () => {
  it.each(signers)('verifies a %s signature over the packed message', async (_, make) => {
    const signer = make();
    const address = await signer.publicKeyHash();
    const message = tezosMessage({ origin: 'https://bouncer.example', purpose: 'verification', address, nonce: 'n'.repeat(64), expiry: expiry() });
    const proof = await signed(signer, message);
    expect(() => verifyTezosMessage(proof.address, proof.publicKey, message, proof.signature)).not.toThrow();
  });

  it('rejects a changed message, another key and a key that is not the address owner', async () => {
    const a = signers[0][1](), b = signers[1][1]();
    const address = await a.publicKeyHash();
    const message = tezosMessage({ origin: 'https://bouncer.example', purpose: 'verification', address, nonce: 'n'.repeat(64), expiry: expiry() });
    const proof = await signed(a, message);
    expect(() => verifyTezosMessage(address, proof.publicKey, message + ' ', proof.signature)).toThrow('Invalid Tezos signature.');
    const other = await signed(b, message);
    expect(() => verifyTezosMessage(address, proof.publicKey, message, other.signature)).toThrow('Invalid Tezos signature.');
    expect(() => normalizeTezosPublicKey(address, other.publicKey)).toThrow('does not belong');
    expect(() => verifyTezosMessage(address, 'edpk-not-a-key', message, proof.signature)).toThrow('Invalid Tezos signature.');
  });

  it('packs text as a Michelson string and refuses characters wallets cannot show', () => {
    expect(tezosPayload('abc')).toBe('050100000003616263');
    expect(() => tezosPayload('caf\u00e9')).toThrow('Invalid Tezos message.');
    expect(() => tezosPayload('')).toThrow('Invalid Tezos message.');
  });

  it('accepts tz1–tz4 accounts and refuses contracts, tz5 and bad checksums', async () => {
    for (const [, make] of signers) expect(isTezosAddress(await make().publicKeyHash())).toBe(true);
    expect(isTezosAddress('KT1PWx2mnDueood7fEmfbBDKx1D9BAnnXitn')).toBe(false);
    expect(isTezosAddress('tz1VQA4RP4fLjEEMW2FR4pE9kAg5abb5h5GM')).toBe(false);
    expect(isTezosAddress('tz5' + 'a'.repeat(33))).toBe(false);
    expect(() => normalizeTezosAddress(' tz1VQA4RP4fLjEEMW2FR4pE9kAg5abb5h5GL')).toThrow('Tezos account address');
  });

  it('builds the wallet sign-in format with the proof details and consent hash', () => {
    const issuedAt = new Date('2026-12-30T12:00:00.000Z');
    const message = tezosMessage({ origin: 'https://bouncer.example/verify/x', purpose: 'wallet_link', address: 'tz1VQA4RP4fLjEEMW2FR4pE9kAg5abb5h5GL', nonce: 'abc', expiry: expiry(), privacy: '{"share":true}', issuedAt });
    const lines = message.split('\n');
    expect(lines[0]).toBe('Tezos Signed Message: https://bouncer.example 2026-12-30T12:00:00.000Z Bouncer Tezos wallet proof');
    expect(lines).toEqual(expect.arrayContaining(['Network: Tezos mainnet', 'Purpose: wallet_link', 'Address: tz1VQA4RP4fLjEEMW2FR4pE9kAg5abb5h5GL', 'Nonce: abc']));
    expect(lines.some(line => /^Consent hash: 0x[0-9a-f]{64}$/.test(line))).toBe(true);
    expect(message).toContain('This message does not authorize transactions');
  });

  it('refuses an expired challenge, a credentialed origin and line breaks in fields', () => {
    const address = 'tz1VQA4RP4fLjEEMW2FR4pE9kAg5abb5h5GL';
    expect(() => tezosMessage({ origin: 'https://bouncer.example', purpose: 'verification', address, nonce: 'n', expiry: 1 })).toThrow('expired');
    expect(() => tezosMessage({ origin: 'https://user:pw@bouncer.example', purpose: 'verification', address, nonce: 'n', expiry: expiry() })).toThrow('origin');
    expect(() => tezosMessage({ origin: 'https://bouncer.example', purpose: 'verification', address, nonce: 'n\nPurpose: x', expiry: expiry() })).toThrow('Invalid Tezos challenge.');
  });
});

import { InMemorySigner } from '@taquito/signer';
import { NonceService } from '../src/services/nonce.service';
import { TezosSignatureService } from '../src/services/tezos-signature.service';
import { EnvironmentConfig } from '../src/config/environment.config';
import { tezosMessage, tezosPayload } from '../src/utils/tezos.util';

// Test-only keys from the public BIP-39 test mnemonic, never a real wallet.
const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('Tezos nonce-bound verification', () => {
  let service: TezosSignatureService, nonces: NonceService;
  const signer = InMemorySigner.fromMnemonic({ mnemonic, curve: 'ed25519' });
  const other = InMemorySigner.fromMnemonic({ mnemonic, curve: 'secp256k1' });
  let address: string, publicKey: string;
  beforeAll(async () => { address = await signer.publicKeyHash(); publicKey = await signer.publicKey(); });
  beforeEach(() => {
    jest.replaceProperty(EnvironmentConfig, 'TEZOS_ENABLED', true);
    jest.replaceProperty(EnvironmentConfig, 'BASE_URL', 'https://bouncer.example');
    const cache = new Map();
    nonces = new NonceService({ get: async (k) => cache.get(k), set: async (k, v) => cache.set(k, v), del: async (k) => cache.delete(k) } as any);
    service = new TezosSignatureService(nonces, { getRulesByChannel: async () => [{ asset_type: 'tezos_nft' }] } as any);
  });
  afterEach(() => jest.restoreAllMocks());
  const sign = async (message: string, key = signer) => (await key.sign(tezosPayload(message))).prefixSig;
  async function challenge() {
    const nonce = await nonces.createNonce('member', 'server', undefined, 'channel');
    const proof = await service.createChallenge('member', 'server', nonce, address, publicKey);
    const data = { userId: 'member', discordId: 'server', nonce, address, expiry: proof.expiry, walletType: 'tezos' } as any;
    return { data, signature: await sign(proof.message), proof };
  }

  it('accepts an exact wallet signature once and consumes the nonce', async () => {
    const { data, signature, proof } = await challenge();
    expect(proof.message.startsWith('Tezos Signed Message: https://bouncer.example ')).toBe(true);
    expect(proof.message).not.toMatch(/Discord (?:user|server|channel):/);
    expect((await service.verify(data, signature)).address).toBe(address);
    await expect(service.verify(data, signature)).rejects.toThrow('nonce');
  });

  it('allows only one concurrent submission of the same signed proof', async () => {
    const { data, signature } = await challenge();
    const outcomes = await Promise.allSettled([service.verify(data, signature), service.verify(data, signature)]);
    expect(outcomes.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('rejects mismatched member, server, account, expiry, chain and privacy without consuming the proof', async () => {
    const { data, signature } = await challenge();
    for (const altered of [
      { userId: 'other' }, { discordId: 'other' }, { address: await other.publicKeyHash() },
      { expiry: 1 }, { chainId: 1 }, { privacy: { share_wallets: true } },
    ]) await expect(service.verify({ ...data, ...altered }, signature)).rejects.toThrow();
    expect((await service.verify(data, signature)).address).toBe(address);
  });

  it("refuses a public key that isn't the address owner's when the challenge is created", async () => {
    const nonce = await nonces.createNonce('member', 'server', undefined, 'channel');
    await expect(service.createChallenge('member', 'server', nonce, address, await other.publicKey())).rejects.toThrow('does not belong');
  });

  it("rejects another key's signature and a wallet-link signature used for verification", async () => {
    const { data, proof } = await challenge();
    await expect(service.verify(data, await sign(proof.message, other))).rejects.toThrow('Invalid Tezos signature');
    const link = tezosMessage({ origin: 'https://bouncer.example', purpose: 'wallet_link', address, nonce: data.nonce, expiry: data.expiry });
    await expect(service.verify(data, await sign(link))).rejects.toThrow('Invalid Tezos signature');
  });

  it('rejects disabled verification and channels without Tezos rules', async () => {
    const { data } = await challenge();
    const evmOnly = new TezosSignatureService(nonces, { getRulesByChannel: async () => [{ asset_type: 'nft' }] } as any);
    await expect(evmOnly.createChallenge(data.userId, data.discordId, data.nonce, address, publicKey)).rejects.toThrow('no Tezos');
    jest.replaceProperty(EnvironmentConfig, 'TEZOS_ENABLED', false);
    await expect(service.createChallenge(data.userId, data.discordId, data.nonce, address, publicKey)).rejects.toThrow('not enabled');
  });
});

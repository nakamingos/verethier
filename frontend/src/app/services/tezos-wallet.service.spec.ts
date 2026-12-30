import { TezosWalletService, tezosPayload } from './tezos-wallet.service';

// Test-only address from the public BIP-39 test mnemonic.
const address = 'tz1VQA4RP4fLjEEMW2FR4pE9kAg5abb5h5GL';
const publicKey = 'edpku4Ld4xZZ3HhQq2ipb6c3GYG2ZBkWZmnNzGDSY4k1gYM9QjX1Zt';

describe('Tezos wallet (Beacon)', () => {
  let service: TezosWalletService;
  let client: jasmine.SpyObj<any>;
  beforeEach(() => {
    service = new TezosWalletService();
    client = jasmine.createSpyObj('DAppClient', ['clearActiveAccount', 'requestPermissions', 'requestSignPayload']);
    client.clearActiveAccount.and.resolveTo();
    client.requestPermissions.and.resolveTo({ address, publicKey });
    client.requestSignPayload.and.resolveTo({ signature: 'edsigTest', signingType: 'micheline' });
    spyOn<any>(service, 'beacon').and.resolveTo({ client, beacon: { SigningType: { MICHELINE: 'micheline' } } });
  });

  it('packs text exactly as the backend does', () => {
    expect(tezosPayload('abc')).toBe('050100000003616263');
    expect(() => tezosPayload('caf\u00e9')).toThrowError(/invalid Tezos message/);
  });

  it('asks for a fresh pairing, then keeps the address and the public key the wallet reported', async () => {
    expect(await service.connect()).toBe(address);
    expect(client.clearActiveAccount).toHaveBeenCalledBefore(client.requestPermissions);
    expect(service.publicKey).toBe(publicKey);
  });

  it('refuses contract addresses and wallets that hide their public key', async () => {
    client.requestPermissions.and.resolveTo({ address: 'KT1PWx2mnDueood7fEmfbBDKx1D9BAnnXitn', publicKey });
    await expectAsync(service.connect()).toBeRejectedWithError(/tz1, tz2, tz3 or tz4/);
    client.requestPermissions.and.resolveTo({ address });
    await expectAsync(service.connect()).toBeRejectedWithError(/public key/);
    expect(service.publicKey).toBeNull();
  });

  it('turns a refused connection into a plain message', async () => {
    client.requestPermissions.and.rejectWith({ errorType: 'ABORTED_ERROR' });
    await expectAsync(service.connect()).toBeRejectedWithError('Tezos wallet connection was cancelled. Please try again.');
  });

  it('signs the packed Michelson payload from the connected address only', async () => {
    await service.connect();
    expect(await service.signMessage(address, 'abc')).toEqual({ signature: 'edsigTest', address });
    expect(client.requestSignPayload).toHaveBeenCalledWith({ signingType: 'micheline', payload: '050100000003616263', sourceAddress: address });
    await expectAsync(service.signMessage('tz2V8sWp1WJGnFuWmCpcLVuGknMNWXE95bf4', 'abc')).toBeRejectedWithError(/changed/);
  });

  it('forgets the account on disconnect', async () => {
    await service.connect();
    await service.disconnect();
    expect(service.publicKey).toBeNull();
    await expectAsync(service.signMessage(address, 'abc')).toBeRejectedWithError(/changed/);
  });
});

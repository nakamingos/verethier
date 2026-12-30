import { Injectable } from '@angular/core';
import { BehaviorSubject } from 'rxjs';

const TEZOS_ACCOUNT = /^tz[1-4][1-9A-HJ-NP-Za-km-z]{33}$/;

/**
 * Wallets sign text as a packed Michelson string: 05 (pack), 01 (string), a 4-byte length, then the bytes.
 * The backend builds the same bytes to check the signature.
 */
export function tezosPayload(message: string): string {
  if (!message || !/^[\x20-\x7e\n]+$/.test(message)) throw new Error('Bouncer sent an invalid Tezos message. Request a new link.');
  const bytes = new TextEncoder().encode(message);
  return '0501' + bytes.length.toString(16).padStart(8, '0') + [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * One Connect button for every Tezos wallet through Beacon (Temple, Kukai, Umami, AirGap and others),
 * with QR pairing for phone wallets. Beacon is large, so it loads only when a member picks Tezos.
 */
@Injectable({ providedIn: 'root' })
export class TezosWalletService {
  private readonly addressState = new BehaviorSubject<string | null>(null);
  readonly address$ = this.addressState.asObservable();
  private client?: any;
  private account?: { address: string; publicKey: string };
  private generation = 0;

  get publicKey(): string | null { return this.account?.publicKey ?? null; }

  private async beacon() {
    // Beacon expects Node's Buffer global, which browsers don't have. `buffer` is CommonJS, so its
    // export can arrive as a named export or under `default` depending on the bundler's interop.
    const buffer: any = await import('buffer');
    (globalThis as any).Buffer ??= buffer.Buffer ?? buffer.default?.Buffer;
    const beacon = await import('@airgap/beacon-dapp');
    this.client ??= new beacon.DAppClient({ name: 'Bouncer', network: { type: beacon.NetworkType.MAINNET } });
    return { client: this.client, beacon };
  }

  async connect(): Promise<string> {
    const generation = ++this.generation;
    const { client } = await this.beacon();
    // Always ask, so a member can pick another wallet or account instead of reusing the last pairing.
    await client.clearActiveAccount();
    let permissions: any;
    try { permissions = await client.requestPermissions(); }
    catch (error) { throw new Error(this.message(error, 'Tezos wallet connection was cancelled. Please try again.')); }
    if (generation !== this.generation) throw new Error('Your Tezos wallet connection changed. Connect again.');
    const address = permissions?.address ?? permissions?.accountInfo?.address;
    const publicKey = permissions?.publicKey ?? permissions?.accountInfo?.publicKey;
    if (typeof address !== 'string' || !TEZOS_ACCOUNT.test(address))
      throw new Error('Connect a Tezos account address (tz1, tz2, tz3 or tz4).');
    if (typeof publicKey !== 'string' || !publicKey) throw new Error('Your Tezos wallet did not share its public key. Try another wallet.');
    this.account = { address, publicKey };
    this.addressState.next(address);
    return address;
  }

  async signMessage(address: string, message: string): Promise<{ signature: string; address: string }> {
    if (!this.account || this.account.address !== address) throw new Error('Your Tezos wallet changed. Connect again before signing.');
    const generation = this.generation;
    const { client, beacon } = await this.beacon();
    let response: any;
    try {
      response = await client.requestSignPayload({ signingType: beacon.SigningType.MICHELINE, payload: tezosPayload(message), sourceAddress: address });
    } catch (error) {
      throw new Error(this.message(error, 'Message signing was cancelled. Please sign again in your Tezos wallet.'));
    }
    if (generation !== this.generation || this.account?.address !== address) throw new Error('Your Tezos wallet changed. Connect again before signing.');
    if (typeof response?.signature !== 'string' || !response.signature) throw new Error('Your Tezos wallet did not return a signature. Please sign again.');
    return { signature: response.signature, address };
  }

  async disconnect(): Promise<void> {
    this.generation++;
    this.account = undefined;
    this.addressState.next(null);
    try { await this.client?.clearActiveAccount(); } catch { /* Nothing to clear. */ }
  }

  private message(error: any, fallback: string): string {
    // Beacon reports a refusal as ABORTED_ERROR; anything else keeps a short, readable reason.
    const type = error?.errorType ?? error?.type;
    if (type === 'ABORTED_ERROR' || /abort|cancel|reject/i.test(String(error?.message ?? ''))) return fallback;
    const detail = typeof error?.description === 'string' ? error.description : typeof error?.message === 'string' ? error.message : '';
    return detail ? `${fallback.split('.')[0]}: ${detail.slice(0, 160)}` : fallback;
  }
}

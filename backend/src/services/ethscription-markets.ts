import { Logger } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Marketplace contracts that hold Ethscriptions while they are listed for sale,
 * from Floored's /v1/marketplaces on December 11, 2026. A listed item is still
 * its seller's: the contract is the owner and the seller the previous owner.
 */
export const SEED_MARKET_CONTRACTS: readonly string[] = [
  '0x0e720b468737664ec57bb545f798f71bc57605c1', // MemeScribe
  '0x57b8792c775d34aa96092400983c3e112fcbc296', // Etch Market
  '0x690d2bba571b9765e44951aca58aba44ca890af3', // floored Market
  '0xc33f8610941be56fb0d84e25894c0d928cc97dde', // Ordex Market
  '0xd3418772623be1a3cc6b6d45cb46420cedd9154a', // EtherPhunks Market
  '0xa48a43186612b179c0bc68ea34b4932549a70bfa', // QuantumPhunks Market
  '0xa8ee53258865c55a521727127d8a64c414163d36', // Ittybits Market
  '0xd729a94d6366a4feac4a6869c8b3573cee4701a9', // Ethscriptions.com
  '0xe6a0939270d6998f74c23dd355afaa679a974e9f', // MfPurrs Market
  '0x7d5897f180fb74fb47fabf654fe369d2b71bbdbe', // Mingo Mart
  '0xb030160e291eca17bac6887386199fbdf557213a', // floored Auctions
  '0xdd5e5766c65b6446e5c58c617e53a6e9906682d4', // Mingo Mart Auctions
];

const ADDRESS = /^0x[0-9a-f]{40}$/;
const TABLE = 'ethscription_market_contracts';
const LOAD_RETRY_MS = 10 * 60_000;

/**
 * Known market contracts, used by both the Floored check and the
 * marketplace-database fallback (which runs when Floored is unavailable). The
 * seed list is extended when scheduled checks start, from Floored's list, and
 * saved so new markets survive restarts. Contracts are never dropped: an item
 * still held by a retired market remains its seller's.
 */
export class EthscriptionMarkets {
  private readonly logger = new Logger(EthscriptionMarkets.name);
  private readonly known = new Set<string>(SEED_MARKET_CONTRACTS);
  private loaded = false;
  private loadRetryAt = 0;
  private loading?: Promise<void>;
  private readonly unsaved = new Set<string>();
  private saving = false;

  constructor(private readonly db?: SupabaseClient) {}

  async addresses(): Promise<string[]> {
    await this.load();
    return [...this.known].sort();
  }

  /** Adds contracts from Floored's list; a failed save is retried on the next refresh. */
  remember(addresses: Iterable<string>): void {
    for (const raw of addresses) {
      const address = raw.toLowerCase();
      if (!ADDRESS.test(address) || this.known.has(address)) continue;
      this.known.add(address);
      this.unsaved.add(address);
    }
    if (!this.db || !this.unsaved.size || this.saving) return;
    const batch = [...this.unsaved];
    const warn = () => this.logger.warn('Ethscriptions market list could not be saved; it will be retried on the next refresh.');
    this.saving = true;
    void Promise.resolve(this.db.from(TABLE).upsert(batch.map(address => ({ address })), { onConflict: 'address', ignoreDuplicates: true }))
      .then(result => {
        if (result.error) return warn();
        for (const address of batch) this.unsaved.delete(address);
      }, warn)
      .finally(() => { this.saving = false; });
  }

  private load(): Promise<void> {
    if (!this.db || this.loaded || Date.now() < this.loadRetryAt) return Promise.resolve();
    return this.loading ||= Promise.resolve(this.db.from(TABLE).select('address')).then(({ data, error }) => {
      if (error || !Array.isArray(data)) throw error || new Error('invalid response');
      for (const row of data) if (typeof row?.address === 'string' && ADDRESS.test(row.address)) this.known.add(row.address);
      this.loaded = true;
    }).catch(() => {
      // The seed list still applies; the saved copy is retried later.
      this.loadRetryAt = Date.now() + LOAD_RETRY_MS;
    }).finally(() => { this.loading = undefined; });
  }
}

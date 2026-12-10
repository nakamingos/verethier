import { AsyncSemaphore } from '@/utils/async-semaphore.util';
import { Injectable, Logger } from '@nestjs/common';
import { EnvironmentConfig } from '@/config/environment.config';
import { OrdinalWalletInventory } from '@/models/ordinal-collection.interface';
import { ORDINAL_INSCRIPTION_ID } from '@/utils/ordinal-rule.util';
import { normalizeBitcoinAddress } from '@/utils/wallet-address.util';
import { DbService } from './db.service';
import { NftCheckContext } from './nft-ownership.service';
import { OrdinalRequestWork, OrdinalsRequestScheduler, ordinalRequestWork } from './ordinals-request-scheduler.service';
import { ordiscanCallKind, recordProviderCall } from './utils/provider-usage.util';

type Provider = OrdinalWalletInventory['provider'];
type PublicProvider = Exclude<Provider, 'xverse'>;
type NumberInventory = (wallet: string, work: OrdinalRequestWork) => Promise<Map<string, number>>;
const UNAVAILABLE = 'Ordinals verification is temporarily unavailable. Please try again.';

@Injectable()
export class OrdinalWalletInventoryService {
  private readonly reads = new AsyncSemaphore(3);
  private readonly cooldowns = new Map<Provider, number>();
  private warnedSandshrew = false;
  private readonly health = new Map<PublicProvider, { expires: number; work: OrdinalRequestWork; result: Promise<void> }>();

  constructor(private readonly requests: OrdinalsRequestScheduler, private readonly db: DbService) {}

  inventory(wallet: string, context: NftCheckContext, numbers: boolean, xverse: NumberInventory): Promise<OrdinalWalletInventory> {
    context.ordinalWalletInventories ||= new Map();
    const key = JSON.stringify([wallet, numbers]);
    if (!context.ordinalWalletInventories.has(key)) {
      const work = ordinalRequestWork(context);
      const numbered = numbers ? undefined : context.ordinalWalletInventories.get(JSON.stringify([wallet, true]));
      // Prefer one numbered inventory when a run needs both capabilities, but
      // never make ID-only checks depend on a successful numbered lookup.
      const result = !numbers && (numbered || context.ordinalNeedsNumbers)
        ? (numbered || this.inventory(wallet, context, true, xverse))
          .catch(() => this.lookup(wallet, false, work, xverse))
        : this.lookup(wallet, numbers, work, xverse);
      // Keep the two promises separate: ID fallback must not satisfy a number
      // rule, and parallel ID rules/recommendations must share the same rescue.
      context.ordinalWalletInventories.set(key, result);
    }
    return context.ordinalWalletInventories.get(key)!;
  }

  private providers(): Provider[] {
    const configured = EnvironmentConfig.ORDINALS_OWNERSHIP_PROVIDERS.split(',').map(value => value.trim().toLowerCase());
    // Sandshrew's domain registration expired in 2026. Never send requests (or
    // its key) to that domain, even if an older configuration still lists it.
    const providers = configured.filter(value => value !== 'sandshrew');
    if (providers.length !== configured.length && !this.warnedSandshrew) {
      this.warnedSandshrew = true;
      Logger.warn('Ignoring sandshrew in ORDINALS_OWNERSHIP_PROVIDERS: the service is no longer available.');
    }
    if (!providers.length || providers.some(value => !['ordiscan', 'subfrost', 'xverse'].includes(value))
      || new Set(providers).size !== providers.length) throw new Error('Invalid ORDINALS_OWNERSHIP_PROVIDERS configuration.');
    return providers as Provider[];
  }

  /** True when Ordiscan has a key and is not cooling down or out of its monthly allowance. */
  ordiscanReady(): boolean {
    return !!EnvironmentConfig.ORDISCAN_API_KEY && (this.cooldowns.get('ordiscan') || 0) <= Date.now();
  }

  /** True when a configured wallet listing other than Xverse can answer right now. */
  hasPublicListing(numbers: boolean): boolean {
    return this.providers().some(provider => provider !== 'xverse' && !(numbers && provider === 'subfrost')
      && (provider !== 'ordiscan' || this.ordiscanReady()) && (this.cooldowns.get(provider) || 0) <= Date.now());
  }

  /** Whether Ordiscan knows this inscription ID. Throws when Ordiscan cannot answer. */
  async inscriptionExists(id: string, work: OrdinalRequestWork): Promise<boolean> {
    if (!EnvironmentConfig.ORDISCAN_API_KEY || !ORDINAL_INSCRIPTION_ID.test(id)) throw new Error(UNAVAILABLE);
    const data = await this.http('ordiscan', `https://api.ordiscan.com/v1/inscription/${id}`, {
      headers: { Authorization: `Bearer ${EnvironmentConfig.ORDISCAN_API_KEY}`, Accept: 'application/json' },
    }, work, true);
    if (data === null) return false;
    if (data?.data?.inscription_id !== id) throw new Error(UNAVAILABLE);
    return true;
  }

  private lookup(wallet: string, numbers: boolean, work: OrdinalRequestWork, xverse: NumberInventory): Promise<OrdinalWalletInventory> {
    // Interactive verification must not wait for a background inventory: its
    // provider priority pauses background requests until verification finishes.
    if (work.priority === 'interactive') return this.readInventory(wallet, numbers, work, xverse);
    return this.reads.run(() => this.readInventory(wallet, numbers, work, xverse));
  }

  private async readInventory(wallet: string, numbers: boolean, work: OrdinalRequestWork, xverse: NumberInventory): Promise<OrdinalWalletInventory> {
    normalizeBitcoinAddress(wallet);
    for (const provider of this.providers()) {
      if ((this.cooldowns.get(provider) || 0) > Date.now()) continue;
      if (provider === 'ordiscan' && !EnvironmentConfig.ORDISCAN_API_KEY
        || provider === 'xverse' && !EnvironmentConfig.XVERSE_API_KEY) continue;
      // The public ord address response contains IDs only. Do not enrich every
      // inscription or build a permanent number index just to evaluate a range.
      if (numbers && provider === 'subfrost') continue;
      try {
        if (provider === 'xverse') {
          const inventory = await xverse(wallet, work);
          return { ids: new Set(inventory.keys()), numbers: inventory, provider };
        }
        if (provider === 'ordiscan') return await this.ordiscan(wallet, numbers, work);
        await this.checkHealth(provider, work);
        const result = await this.rpc(provider, 'ord_address', [wallet], work);
        if (!result || !Array.isArray(result.inscriptions)) throw new Error(UNAVAILABLE);
        return { ids: this.ids(result.inscriptions), provider };
      } catch {
        if ((this.cooldowns.get(provider) || 0) <= Date.now()) this.cooldowns.set(provider, Date.now() + 30000);
        Logger.warn(`Ordinals wallet lookup through ${provider} failed; trying the next configured provider.`);
      }
    }
    throw new Error(UNAVAILABLE);
  }

  private ids(values: unknown[]): Set<string> {
    if (values.length > 100000 || values.some(id => typeof id !== 'string' || !ORDINAL_INSCRIPTION_ID.test(id))) throw new Error(UNAVAILABLE);
    const ids = new Set(values as string[]);
    if (ids.size !== values.length) throw new Error(UNAVAILABLE);
    return ids;
  }

  /** Resolves one inscription number to its permanent ID through Ordiscan. */
  async inscriptionIdByNumber(number: number, work: OrdinalRequestWork): Promise<string> {
    if (!EnvironmentConfig.ORDISCAN_API_KEY || !Number.isSafeInteger(number)) throw new Error(UNAVAILABLE);
    const data = await this.http('ordiscan', `https://api.ordiscan.com/v1/inscription/${number}`, {
      headers: { Authorization: `Bearer ${EnvironmentConfig.ORDISCAN_API_KEY}`, Accept: 'application/json' },
    }, work);
    const item = data?.data;
    if (!item || item.inscription_number !== number || typeof item.inscription_id !== 'string'
      || !ORDINAL_INSCRIPTION_ID.test(item.inscription_id)) throw new Error(UNAVAILABLE);
    return item.inscription_id;
  }

  private async ordiscan(wallet: string, numbers: boolean, work: OrdinalRequestWork): Promise<OrdinalWalletInventory> {
    const base = `https://api.ordiscan.com/v1/address/${wallet}`;
    const headers = { Authorization: `Bearer ${EnvironmentConfig.ORDISCAN_API_KEY}`, Accept: 'application/json' };
    if (!numbers) {
      const data = await this.http('ordiscan', base + '/inscription-ids', { headers }, work);
      if (!data || !Array.isArray(data.data)) throw new Error(UNAVAILABLE);
      return { ids: this.ids(data.data), provider: 'ordiscan' };
    }
    const listing = await this.ordiscanListing(wallet, work);
    const inventory = new Map([...listing].map(([id, item]) => [id, item.number] as [string, number]));
    return { ids: new Set(inventory.keys()), numbers: inventory, provider: 'ordiscan' };
  }

  /** Whether Ordiscan knows this collection slug. Throws when Ordiscan cannot answer. */
  async hasCollection(slug: string, work: OrdinalRequestWork): Promise<boolean> {
    if (!EnvironmentConfig.ORDISCAN_API_KEY || !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(slug)) throw new Error(UNAVAILABLE);
    const data = await this.http('ordiscan', `https://api.ordiscan.com/v1/collection/${slug}`, {
      headers: { Authorization: `Bearer ${EnvironmentConfig.ORDISCAN_API_KEY}`, Accept: 'application/json' },
    }, work, true);
    if (data === null) return false;
    if (data?.data?.slug !== slug) throw new Error(UNAVAILABLE);
    return true;
  }

  /** IDs this wallet holds in an Ordiscan collection, from its full Ordiscan listing. */
  async collectionIds(wallet: string, slug: string, work: OrdinalRequestWork): Promise<Set<string>> {
    if (!EnvironmentConfig.ORDISCAN_API_KEY) throw new Error(UNAVAILABLE);
    const listing = await this.ordiscanListing(normalizeBitcoinAddress(wallet), work);
    return new Set([...listing].filter(([, item]) => item.collection === slug).map(([id]) => id));
  }

  private async ordiscanListing(wallet: string, work: OrdinalRequestWork): Promise<Map<string, { number: number; collection: string | null }>> {
    const base = `https://api.ordiscan.com/v1/address/${wallet}`;
    const headers = { Authorization: `Bearer ${EnvironmentConfig.ORDISCAN_API_KEY}`, Accept: 'application/json' };
    const listing = new Map<string, { number: number; collection: string | null }>();
    const seenNumbers = new Set<number>();
    for (let page = 1; page <= 1000; page++) {
      const data = await this.http('ordiscan', base + `/inscriptions?page=${page}`, { headers }, work);
      if (!data || !Array.isArray(data.data) || data.data.length > 100) throw new Error(UNAVAILABLE);
      for (const item of data.data) {
        if (!item || typeof item.inscription_id !== 'string' || !ORDINAL_INSCRIPTION_ID.test(item.inscription_id)
          || listing.has(item.inscription_id) || !Number.isSafeInteger(item.inscription_number)
          || seenNumbers.has(item.inscription_number) || typeof item.owner_address !== 'string'
          || item.owner_address !== item.owner_address.trim() || normalizeBitcoinAddress(item.owner_address) !== wallet
          || item.collection_slug != null && typeof item.collection_slug !== 'string') throw new Error(UNAVAILABLE);
        listing.set(item.inscription_id, { number: item.inscription_number, collection: item.collection_slug ?? null });
        seenNumbers.add(item.inscription_number);
      }
      if (data.data.length < 100) return listing;
    }
    throw new Error(UNAVAILABLE);
  }

  private checkHealth(provider: 'subfrost', work: OrdinalRequestWork): Promise<void> {
    let cached = this.health.get(provider);
    if (cached && cached.expires > Date.now()) {
      if (work.priority === 'interactive') this.requests.promote(cached.work);
      return cached.result;
    }
    const healthWork = { priority: work.priority };
    const result = Promise.all([
      this.rpc(provider, 'ord_blockheight', [], healthWork),
      this.rpc(provider, 'btc_getblockcount', [], healthWork),
    ]).then(([indexed, tip]) => {
      if (!Number.isSafeInteger(indexed) || !Number.isSafeInteger(tip) || indexed < 0 || tip < indexed || tip - indexed > 2) throw new Error(UNAVAILABLE);
    }).catch(() => {
      this.health.delete(provider);
      throw new Error(UNAVAILABLE);
    });
    cached = { expires: Date.now() + 30000, work: healthWork, result };
    this.health.set(provider, cached);
    return result;
  }

  private async rpc(provider: 'subfrost', method: string, params: unknown[], work: OrdinalRequestWork): Promise<any> {
    const url = 'https://mainnet.subfrost.io/v4/jsonrpc';
    const data = await this.http(provider, url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }, work);
    // Gateways preserve Bitcoin Core's JSON-RPC 1.0 envelope for btc_* methods.
    const validVersion = data?.jsonrpc === '2.0' || method.startsWith('btc_') && data?.jsonrpc === '1.0';
    if (!data || !validVersion || data.id !== 1 || data.error || !Object.prototype.hasOwnProperty.call(data, 'result')) throw new Error(UNAVAILABLE);
    return data.result;
  }

  /** With notFound, a 404 resolves to null instead of cooling the provider down. */
  private http(provider: PublicProvider, url: string, options: RequestInit, work: OrdinalRequestWork, notFound = false): Promise<any> {
    return this.requests.enqueue(provider, work, async queueWait => {
      if (queueWait > 45000 || (this.cooldowns.get(provider) || 0) > Date.now()) throw new Error(UNAVAILABLE);
      if (provider === 'ordiscan' && !await this.db.reserveOrdinalProviderRequest()) {
        const now = new Date();
        this.cooldowns.set(provider, Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
        throw new Error(UNAVAILABLE);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      try {
        if (provider === 'ordiscan') recordProviderCall('ordiscan', ordiscanCallKind(url), work.priority);
        const response = await fetch(url, { ...options, signal: controller.signal, redirect: 'error' });
        if (notFound && response.status === 404) return null;
        if (!response.ok) {
          const header = response.headers.get('retry-after');
          const seconds = header == null ? NaN : Number(header);
          const until = Number.isFinite(seconds) ? Date.now() + Math.max(seconds, 1) * 1000 : Date.parse(header || '');
          const delay = Number.isFinite(until) ? Math.max(1000, until - Date.now()) : 60000;
          this.cooldowns.set(provider, Date.now() + Math.min(delay, 31 * 24 * 60 * 60 * 1000));
          throw new Error(UNAVAILABLE);
        }
        return await response.json();
      } finally { clearTimeout(timer); }
    });
  }
}

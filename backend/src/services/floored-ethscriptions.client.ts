import { ethscriptionCatalogSlug } from '@/utils/collection-input.util';
import { AsyncSemaphore } from '@/utils/async-semaphore.util';
import type { EthscriptionAsset } from '@/models/ethscription-ownership.interface';

const ORIGIN = 'https://api.floored.app/v1';
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const HASH = /^0x[0-9a-f]{64}$/i;
const reads = new AsyncSemaphore(4);
const PAGE_SIZE = 100;
const MAX_PAGES = 100;
const READ_BUDGET_MS = 20_000;
// Floored slugs can use capitals and punctuation (e.g. "ETHSid"); exclude only
// characters that would change a URL path, and the "." / ".." path segments.
const SLUG = /^(?!\.{1,2}$)[^\s/\\?#%]{1,100}$/u;
const CATALOG_PAGE = 50;
const CATALOG_MAX_PAGES = 40;
const object = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Controlled diagnostics only: never include upstream messages or request URLs. */
export class FlooredReadError extends Error {
  constructor(reason: string) { super(reason); this.name = 'FlooredReadError'; }
}

/** Read-only v1 adapter. Never interprets failed/incomplete reads as empty wallets. */
export class FlooredEthscriptionsClient {
  private cooldownUntil = 0;
  /** `knownMarkets` supplies the saved marketplace-contract list (see EthscriptionMarkets). */
  constructor(private readonly apiKey?: string, private readonly knownMarkets: () => Promise<readonly string[]> = async () => []) {}

  get configured(): boolean { return !!this.apiKey; }

  supportsCollection(slug?: string): boolean {
    return !!this.apiKey && !!slug &&
      !['ALL', 'all-collections'].includes(slug);
  }

  /**
   * A wallet's Ethscriptions in one collection, or every Ethscription it holds
   * when `slug` is null (for ALL rules; those items carry no collection or traits).
   */
  async inventory(wallets: string[], slug: string | null): Promise<EthscriptionAsset[]> {
    if (slug === null ? !this.apiKey : !this.supportsCollection(slug)) throw new FlooredReadError('unsupported_collection');
    if (!wallets.every(wallet => ADDRESS.test(wallet))) throw new FlooredReadError('invalid_wallet');
    const deadline = Date.now() + READ_BUDGET_MS;
    const result = new Map<string, EthscriptionAsset>();
    const inventories = await Promise.all([...new Set(wallets.map(wallet => wallet.toLowerCase()))]
      .map(wallet => this.walletInventory(wallet, slug, deadline)));
    for (const assets of inventories) for (const asset of assets) result.set(asset.hashId, asset);
    return [...result.values()];
  }

  private async walletInventory(wallet: string, slug: string | null, deadline: number): Promise<EthscriptionAsset[]> {
    // Translate only outgoing requests; saved rules keep their original slug.
    // Small provider membership differences are accepted.
    const providerSlug = slug === null ? null : ethscriptionCatalogSlug(slug);
    const items = new Map<string, EthscriptionAsset>();
    let expectedTotal: number | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const offset = page * PAGE_SIZE;
      const params = new URLSearchParams({ ...(providerSlug ? { collection: providerSlug } : {}), limit: String(PAGE_SIZE), offset: String(offset) });
      const body = await this.request(`/accounts/${wallet}/ethscriptions?${params}`, deadline);
      const pagination = body.pagination;
      if (!Array.isArray(body.data) || body.data.length > PAGE_SIZE || !object(pagination) ||
        pagination.limit !== PAGE_SIZE || pagination.offset !== offset || typeof pagination.hasMore !== 'boolean')
        throw new FlooredReadError('invalid_pagination');
      if (pagination.total !== undefined) {
        if (!Number.isSafeInteger(pagination.total) || pagination.total < 0 ||
          (expectedTotal !== undefined && expectedTotal !== pagination.total))
          throw new FlooredReadError('inventory_changed');
        expectedTotal = pagination.total;
      }
      for (const row of body.data) {
        if (!object(row) || !HASH.test(row.transactionHash) || !ADDRESS.test(row.currentOwner) ||
          typeof row.isEscrowed !== 'boolean' ||
          (providerSlug && (!object(row.collectionItem) || row.collectionItem.collectionSlug !== providerSlug)))
          throw new FlooredReadError('invalid_asset');
        const id = row.transactionHash.toLowerCase();
        if (items.has(id)) throw new FlooredReadError('duplicate_asset');
        if (row.currentOwner.toLowerCase() !== wallet) {
          // A previous owner alone does not establish beneficial ownership: the
          // holder must also be a known marketplace contract (an item listed for
          // sale). The collection-scoped account endpoint reports isEscrowed=false
          // for listings on every market, including Floored's own, so the flag is
          // not required. The saved list is refreshed by scheduled checks.
          if (!ADDRESS.test(row.previousOwner) || row.previousOwner.toLowerCase() !== wallet ||
            !(await this.knownMarkets()).includes(row.currentOwner.toLowerCase()))
            throw new FlooredReadError('ownership_mismatch');
        }
        if (slug === null) {
          items.set(id, { hashId: id, slug: 'ALL', attributes_new: null });
          continue;
        }
        const attributes = row.collectionItem.attributes;
        if (!object(attributes)) throw new FlooredReadError('missing_traits');
        items.set(id, { hashId: id, slug, attributes_new: { values: attributes } });
      }
      if (!pagination.hasMore) {
        if (expectedTotal !== undefined && items.size !== expectedTotal) throw new FlooredReadError('incomplete_inventory');
        return [...items.values()];
      }
      if (body.data.length !== PAGE_SIZE || (expectedTotal !== undefined && items.size >= expectedTotal))
        throw new FlooredReadError('incomplete_inventory');
    }
    throw new FlooredReadError('inventory_limit');
  }

  /** Every collection Floored lists, as slug and display name. */
  async collections(): Promise<{ slug: string; name: string }[]> {
    const deadline = Date.now() + READ_BUDGET_MS;
    const result = new Map<string, string>();
    for (let page = 0; page < CATALOG_MAX_PAGES; page++) {
      const offset = page * CATALOG_PAGE;
      const body = await this.request(`/collections?limit=${CATALOG_PAGE}&offset=${offset}`, deadline);
      const pagination = body.pagination;
      if (!Array.isArray(body.data) || !object(pagination) || pagination.offset !== offset || typeof pagination.hasMore !== 'boolean')
        throw new FlooredReadError('invalid_pagination');
      for (const row of body.data) {
        if (!object(row)) throw new FlooredReadError('invalid_collection');
        if (typeof row.slug !== 'string' || !SLUG.test(row.slug)) continue; // One unusable slug shouldn't drop the catalog.
        const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim().slice(0, 100) : row.slug;
        result.set(row.slug, name);
      }
      if (!pagination.hasMore) return [...result].map(([slug, name]) => ({ slug, name }));
      if (!body.data.length) throw new FlooredReadError('incomplete_catalog');
    }
    throw new FlooredReadError('catalog_limit');
  }

  /** A collection's trait categories and values, with item counts. */
  async traits(slug: string): Promise<{ key: string; values: { value: string; count: number }[] }[]> {
    const providerSlug = ethscriptionCatalogSlug(slug);
    if (!this.supportsCollection(providerSlug) || !SLUG.test(providerSlug)) throw new FlooredReadError('unsupported_collection');
    const body = await this.request(`/collections/${encodeURIComponent(providerSlug)}/traits`, Date.now() + READ_BUDGET_MS);
    if (!Array.isArray(body.data)) throw new FlooredReadError('invalid_traits');
    return body.data.map(row => {
      if (!object(row) || typeof row.category !== 'string' || !Array.isArray(row.values)) throw new FlooredReadError('invalid_traits');
      return { key: row.category, values: row.values.map(item => {
        if (!object(item) || !['string', 'number', 'boolean'].includes(typeof item.value) || !Number.isSafeInteger(item.itemCount))
          throw new FlooredReadError('invalid_traits');
        return { value: String(item.value), count: item.itemCount };
      }) };
    });
  }

  /** Floored's marketplace-contract list, read by the scheduled refresh. */
  async marketplaces(): Promise<string[]> {
    const body = await this.request('/marketplaces', Date.now() + READ_BUDGET_MS);
    if (!Array.isArray(body.data) || !body.data.length ||
      !body.data.every(row => object(row) && ADDRESS.test(row.address)))
      throw new FlooredReadError('invalid_marketplaces');
    return body.data.map(row => row.address.toLowerCase());
  }

  private async request(path: string, deadline: number): Promise<Record<string, any>> {
    return reads.run(async () => {
      if (!this.apiKey || this.cooldownUntil > Date.now()) throw new FlooredReadError('provider_cooldown');
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new FlooredReadError('read_deadline');
      let response: Response;
      try {
        response = await fetch(ORIGIN + path, {
          headers: { 'X-API-Key': this.apiKey },
          signal: AbortSignal.timeout(Math.min(10_000, remaining)),
          redirect: 'error',
        });
      } catch {
        this.cooldownUntil = Date.now() + 15_000;
        throw new FlooredReadError('request_failed');
      }
      if (!response.ok) {
        const retryAfter = response.headers.get('retry-after');
        const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : 60;
        if (response.status === 429) this.cooldownUntil = Date.now() + Math.min(300, Math.max(1, seconds)) * 1000;
        else if ([401, 403].includes(response.status) || response.status >= 500) this.cooldownUntil = Date.now() + 60_000;
        const requestId = response.headers.get('x-request-id');
        const suffix = requestId && /^[a-zA-Z0-9_-]{1,100}$/.test(requestId) ? `; request_id=${requestId}` : '';
        throw new FlooredReadError(`http_${response.status}${suffix}`);
      }
      let body: unknown;
      try { body = await response.json(); }
      catch { throw new FlooredReadError('invalid_json'); }
      if (!object(body)) throw new FlooredReadError('invalid_response');
      return body;
    });
  }
}

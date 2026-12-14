import { ethscriptionCatalogSlug } from '@/utils/collection-input.util';
import type { EthscriptionCatalogEntry } from '@/services/discord-commands/utils/ethscription-slug-choices.util';
import { FlooredEthscriptionsClient, FlooredReadError } from '@/services/floored-ethscriptions.client';
import { AsyncSemaphore } from '@/utils/async-semaphore.util';
import { EthscriptionDataUnavailableError } from '@/utils/ethscription-data-error.util';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { EthscriptionMarkets } from '@/services/ethscription-markets';
import { EnvironmentConfig } from '@/config/environment.config';
import { AppLogger } from '@/utils/app-logger.util';
import { CONSTANTS } from '@/constants';
import type { NftCheckContext } from './nft-ownership.service';
import type { EthscriptionAsset } from '@/models/ethscription-ownership.interface';
import { normalizeTraitFilter, TraitFilter } from '@/utils/trait-filter.util';
import { IncompleteEthscriptionInventoryError, IncompleteEthscriptionTraitsError, matchEthscriptionTraits } from '@/utils/ethscription-traits.util';

// Validate environment on service load
EnvironmentConfig.validate();

const supabase = createClient(
  EnvironmentConfig.DATA_SUPABASE_URL!, 
  EnvironmentConfig.DATA_SUPABASE_ANON_KEY!
);

/**
 * The marketplace database cancels slow statements, sometimes on the first
 * request after an idle period; one immediate retry usually succeeds. Used for
 * every read except the quick setup health check.
 */
async function retryStatementTimeout<T extends { error: any }>(run: () => PromiseLike<T>): Promise<T> {
  const first = await run();
  return first.error?.code === '57014' ? run() : first;
}

/**
 * DataService
 * 
 * Handles all data operations related to asset ownership verification.
 * Connects to the data Supabase instance to query ethscriptions and metadata.
 * 
 * Key responsibilities:
 * - Check asset ownership for verification
 * - Query assets with specific attributes and criteria
 * - Support slug-based and attribute-based filtering
 * - Handle marketplace escrow scenarios
 */
/** Inventories that fell back to the marketplace after Floored failed for an ALL rule. */
const partialInventories = new WeakSet<EthscriptionAsset[]>();

@Injectable()
export class DataService {
  private readonly logger = new Logger(DataService.name);
  private readonly traitReads = new AsyncSemaphore(2);
  private readonly markets: EthscriptionMarkets;
  private readonly floored: FlooredEthscriptionsClient;

  constructor(@Optional() @Inject('SUPABASE_CLIENT') private readonly db?: SupabaseClient) {
    this.markets = new EthscriptionMarkets(db);
    this.floored = new FlooredEthscriptionsClient(EnvironmentConfig.FLOORED_API_KEY, () => this.markets.addresses());
  }

  /** Refreshes the saved marketplace-contract list when scheduled checks start. */
  @Cron(EnvironmentConfig.DYNAMIC_ROLE_CRON)
  async refreshMarkets(): Promise<void> {
    if (EnvironmentConfig.IS_TEST || !this.floored.configured) return;
    try { this.markets.remember(await this.floored.marketplaces()); }
    catch (error) {
      const reason = error instanceof FlooredReadError ? error.message : 'request_failed';
      this.logger.warn(`Ethscriptions market list refresh unavailable; using the saved list; reason=${reason}`);
    }
  }

  async checkSetupHealth(traits: boolean): Promise<void> {
    const result = await supabase.from('ethscriptions').select('hashId').limit(1).abortSignal(AbortSignal.timeout(6000));
    if (result.error) throw new Error('Ethscriptions data unavailable.');
    if (traits) {
      const attributes = await supabase.from('attributes').select('sha').limit(1).abortSignal(AbortSignal.timeout(6000));
      if (attributes.error) throw new Error('Ethscriptions traits unavailable.');
    }
  }

  private hasAttributeCriteria(attributeKey?: string, attributeValue?: string): boolean {
    return (
      (!!attributeKey && attributeKey !== 'ALL') ||
      (!!attributeValue && attributeValue !== 'ALL')
    );
  }
  
  async getAllSlugs(): Promise<string[]> {
    // Rule validation treats a missing slug as an unknown collection, so read
    // every page; a single request stops at the API's row limit (1,000).
    const pageSize = 1000;
    const uniqueSlugs = new Set<string>();
    for (let offset = 0; ; offset += pageSize) {
      const { data, error } = await retryStatementTimeout(() => supabase
        .from('collections')
        .select('slug')
        .order('slug', { ascending: true })
        .range(offset, offset + pageSize - 1));
      if (error || !Array.isArray(data)) throw new Error(error?.message || 'Collections could not be read.');
      for (const row of data) if (row.slug) uniqueSlugs.add(row.slug);
      if (data.length < pageSize) break;
    }
    return ['all-collections', ...uniqueSlugs];
  }

  /**
   * Collections members can choose for Ethscriptions rules: Floored's catalog plus
   * the marketplace's, under the slug Bouncer saves. Collections Bouncer rules use
   * come first, then the marketplace's, then the rest of Floored's. The catalog is
   * loaded in the background and kept for six hours (a failed source keeps its last
   * good list and retries sooner); the in-use list is kept for five minutes.
   */
  async ethscriptionCatalog(): Promise<EthscriptionCatalogEntry[]> {
    const [entries, inUse] = await Promise.all([this.catalogEntries(), this.slugsInUse()]);
    const tier = (entry: EthscriptionCatalogEntry) => (inUse.has(entry.slug) ? 0 : entry.marketplace ? 1 : 2);
    return entries
      .map(entry => (inUse.has(entry.slug) ? { ...entry, inUse: true } : entry))
      .sort((a, b) => tier(a) - tier(b) || a.slug.localeCompare(b.slug));
  }

  private async catalogEntries(): Promise<EthscriptionCatalogEntry[]> {
    if (this.catalog && this.catalog.expires > Date.now()) return this.catalog.entries;
    if (!this.catalogLoad) {
      this.catalogLoad = this.loadCatalog().finally(() => { this.catalogLoad = undefined; });
      this.catalogLoad.catch(() => undefined); // A background refresh failure is logged in loadCatalog.
    }
    if (this.catalog) return this.catalog.entries; // Serve the previous list while refreshing.
    return this.catalogLoad;
  }

  private inUse?: { slugs: Set<string>; expires: number };
  private inUseLoad?: Promise<Set<string>>;

  /** Ethscriptions collections saved on any Bouncer rule; empty when unreadable. */
  private async slugsInUse(): Promise<Set<string>> {
    if (this.inUse && this.inUse.expires > Date.now()) return this.inUse.slugs;
    if (!this.inUseLoad) {
      this.inUseLoad = this.loadSlugsInUse().finally(() => { this.inUseLoad = undefined; });
    }
    if (this.inUse) return this.inUse.slugs; // Serve the previous list while refreshing.
    return this.inUseLoad;
  }

  private async loadSlugsInUse(): Promise<Set<string>> {
    const slugs = new Set<string>();
    try {
      if (!this.db) return slugs;
      for (let offset = 0; ; offset += 1000) {
        const { data, error } = await this.db.from('verifier_rules').select('slug')
          .eq('asset_type', 'ethscription').order('id').range(offset, offset + 999);
        if (error || !Array.isArray(data)) throw new Error('Rule collections could not be read.');
        for (const row of data) if (typeof row.slug === 'string' && row.slug) slugs.add(ethscriptionCatalogSlug(row.slug));
        if (data.length < 1000) break;
      }
      this.inUse = { slugs, expires: Date.now() + 5 * 60_000 };
      return slugs;
    } catch {
      this.logger.warn('Ethscriptions catalog: rule collections unavailable');
      if (this.inUse) this.inUse.expires = Date.now() + 60_000;
      return this.inUse?.slugs ?? slugs;
    }
  }

  /** Slugs accepted for Ethscriptions rules, including the ALL choice. */
  async getCatalogSlugs(): Promise<string[]> {
    return ['all-collections', ...(await this.ethscriptionCatalog()).map(entry => entry.slug)];
  }

  private catalog?: { entries: EthscriptionCatalogEntry[]; marketplace: Set<string>; expires: number };
  private catalogLoad?: Promise<EthscriptionCatalogEntry[]>;
  private catalogSources: { floored?: { slug: string; name: string }[]; marketplace?: { slug: string; name: string }[] } = {};

  private async loadCatalog(): Promise<EthscriptionCatalogEntry[]> {
    const [floored, marketplace] = await Promise.allSettled([
      this.floored.configured ? this.floored.collections() : Promise.resolve([]),
      this.marketplaceCollections(),
    ]);
    if (floored.status === 'fulfilled') this.catalogSources.floored = floored.value;
    else this.logger.warn(`Ethscriptions catalog: Floored unavailable; reason=${floored.reason instanceof FlooredReadError ? floored.reason.message : 'request_failed'}`);
    if (marketplace.status === 'fulfilled') this.catalogSources.marketplace = marketplace.value;
    else this.logger.warn('Ethscriptions catalog: marketplace collections unavailable');
    const { floored: fromFloored, marketplace: fromMarketplace } = this.catalogSources;
    if (!fromFloored && !fromMarketplace) throw new Error('Ethscriptions collections could not be read.');
    const names = new Map<string, string>();
    for (const entry of [...(fromFloored || []), ...(fromMarketplace || [])])
      names.set(ethscriptionCatalogSlug(entry.slug), names.get(ethscriptionCatalogSlug(entry.slug)) || entry.name);
    const inMarketplace = new Set((fromMarketplace || []).map(entry => ethscriptionCatalogSlug(entry.slug)));
    const entries: EthscriptionCatalogEntry[] = [...names]
      .map(([slug, name]) => (inMarketplace.has(slug) ? { slug, name, marketplace: true } : { slug, name }));
    const complete = floored.status === 'fulfilled' && marketplace.status === 'fulfilled';
    this.catalog = {
      entries,
      marketplace: inMarketplace,
      expires: Date.now() + (complete ? 6 * 3600_000 : 10 * 60_000),
    };
    return entries;
  }

  private async marketplaceCollections(): Promise<{ slug: string; name: string }[]> {
    const rows: { slug: string; name: string }[] = [];
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await retryStatementTimeout(() => supabase
        .from('collections').select('slug, name').order('slug', { ascending: true }).range(offset, offset + 999));
      if (error || !Array.isArray(data)) throw new Error(error?.message || 'Collections could not be read.');
      for (const row of data) if (typeof row.slug === 'string' && row.slug)
        rows.push({ slug: row.slug, name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : row.slug });
      if (data.length < 1000) return rows;
    }
  }

  /**
   * Floored reports zero items, not an error, for a collection it doesn't list, so
   * only listed collections are read there. Without Floored's list, a collection
   * the marketplace has is read from the marketplace.
   */
  private async flooredListsCollection(slug: string): Promise<boolean> {
    await this.catalogEntries().catch(() => undefined);
    const target = ethscriptionCatalogSlug(slug);
    const listed = (entries?: { slug: string }[]) => entries?.some(entry => ethscriptionCatalogSlug(entry.slug) === target);
    const { floored, marketplace } = this.catalogSources;
    if (floored) return !!listed(floored);
    return !listed(marketplace);
  }

  /** Floored supplies traits for collections the marketplace database doesn't have. */
  private async flooredTraitCollection(slug?: string): Promise<boolean> {
    if (!slug || slug === 'ALL' || slug === 'all-collections' || !this.floored.configured) return false;
    try {
      await this.ethscriptionCatalog();
      return !!this.catalog && !this.catalog.marketplace.has(slug) && this.catalog.entries.some(entry => entry.slug === slug);
    } catch {
      return false;
    }
  }

  private flooredTraits = new Map<string, { expires: number; traits: Promise<{ key: string; values: { value: string; count: number }[] }[]> }>();

  private traitsFromFloored(slug: string) {
    const cached = this.flooredTraits.get(slug);
    if (cached && cached.expires > Date.now()) return cached.traits;
    const traits = this.floored.traits(slug);
    this.flooredTraits.set(slug, { expires: Date.now() + 6 * 3600_000, traits });
    traits.catch(() => this.flooredTraits.delete(slug));
    return traits;
  }

  async getCollectionNames(
    slugs: string[]
  ): Promise<Record<string, { name?: string; singleName?: string }>> {
    const uniqueSlugs = Array.from(new Set(
      slugs
        .map(slug => slug?.trim())
        .filter((slug): slug is string => !!slug && slug !== 'ALL' && slug !== 'all-collections')
    ));

    if (uniqueSlugs.length === 0) {
      return {};
    }

    const { data, error } = await retryStatementTimeout(() => supabase
      .from('collections')
      .select('slug, name, singleName')
      .in('slug', [...new Set(uniqueSlugs.map(ethscriptionCatalogSlug))]));

    if (error) throw new Error(error.message);

    const collectionNames: Record<string, { name?: string; singleName?: string }> = {};
    data?.forEach(record => {
      if (!record.slug) return;

      const names = {
        name: typeof record.name === 'string' && record.name.trim().length > 0
          ? record.name.trim()
          : undefined,
        singleName: typeof record.singleName === 'string' && record.singleName.trim().length > 0
          ? record.singleName.trim()
          : undefined,
      };
      // Key by the slug each rule saved, including older spellings of a renamed collection.
      for (const slug of uniqueSlugs) if (ethscriptionCatalogSlug(slug) === record.slug) collectionNames[slug] = names;
    });

    // Collections only Floored lists take their name from the catalog.
    const missing = uniqueSlugs.filter(slug => !collectionNames[slug]?.name);
    if (missing.length) {
      const catalog: { slug: string; name: string }[] = await this.ethscriptionCatalog().catch(() => []);
      for (const slug of missing) {
        const name = catalog.find(entry => entry.slug === ethscriptionCatalogSlug(slug))?.name;
        if (name && name !== slug) collectionNames[slug] = { ...collectionNames[slug], name };
      }
    }

    return collectionNames;
  }

  /**
   * Get all unique attribute keys for a specific collection slug
   * @param slug - Collection slug to filter by (optional)
   * @returns Array of unique attribute keys
   */
  async getAttributeKeys(slug?: string): Promise<string[]> {
    try {
      // If no slug specified or it's 'ALL', get a small sample of attributes
      if (!slug || slug === 'ALL' || slug === 'all-collections') {
        const { data, error } = await retryStatementTimeout(() => supabase
          .from('attributes')
          .select('values')
          .limit(CONSTANTS.LIMITS.ATTRIBUTE_SAMPLE_SIZE));
        
        if (error) throw new Error(error.message);
        
        const allKeys = new Set<string>();
        (data || []).forEach(item => {
          if (item.values && typeof item.values === 'object') {
            Object.keys(item.values).forEach(key => allKeys.add(key));
          }
        });
        
        return Array.from(allKeys).sort().slice(0, CONSTANTS.LIMITS.AUTOCOMPLETE_RESULTS);
      }

      if (await this.flooredTraitCollection(slug))
        return (await this.traitsFromFloored(slug)).map(trait => trait.key).filter(key => key.trim())
          .sort().slice(0, CONSTANTS.LIMITS.AUTOCOMPLETE_RESULTS);

      // For specific slug, get first 200 items (sufficient for ~12 attribute keys)
      const { data, error } = await retryStatementTimeout(() => supabase
        .from('attributes')
        .select('values')
        .eq('slug', ethscriptionCatalogSlug(slug))
        .limit(CONSTANTS.LIMITS.ATTRIBUTE_PAGINATION));

      if (error) {
        throw new Error(error.message);
      }

      const allKeys = new Set<string>();
      (data || []).forEach(item => {
        if (item.values && typeof item.values === 'object') {
          Object.keys(item.values).forEach(key => {
            if (key && key.trim() !== '') {
              allKeys.add(key);
            }
          });
        }
      });

      const finalKeys = Array.from(allKeys).sort();
      return Array.from(allKeys).sort().slice(0, CONSTANTS.LIMITS.AUTOCOMPLETE_RESULTS); // Discord limit
    } catch (error) {
      this.logger.error('Error getting attribute keys:', error);
      return ['ALL'];
    }
  }

  /**
   * Get all unique attribute values for a specific attribute key and collection slug
   * Returns the rarest values first (lowest frequency) to prioritize rare traits
   * @param attributeKey - Attribute key to get values for
   * @param slug - Collection slug to filter by (optional)
   * @returns Array of unique attribute values sorted by rarity (rarest first)
   */
  async getAttributeValues(attributeKey: string, slug?: string): Promise<string[]> {
    try {
      if (!attributeKey || attributeKey === 'ALL') {
        return [];
      }

      if (await this.flooredTraitCollection(slug)) {
        const trait = (await this.traitsFromFloored(slug!)).find(item => item.key.toLowerCase() === attributeKey.toLowerCase());
        return (trait?.values || []).slice().sort((a, b) => a.count - b.count).slice(0, 25)
          .map(item => `${item.value} (${item.count}×)`);
      }

      let data;
      
      // If no slug specified or it's 'ALL', get a small sample
      if (!slug || slug === 'ALL' || slug === 'all-collections') {
        const { data: attributeData, error } = await retryStatementTimeout(() => supabase
          .from('attributes')
          .select('values')
          .limit(50)); // Limit to prevent large responses
        
        if (error) throw new Error(error.message);
        data = attributeData;
      } else {
        // For specific slug, use pagination to get ALL records to ensure accurate counts
        // This is important for correct rarity calculations and occurrence counts
        const allData: any[] = [];
        let page = 0;
        const pageSize = 2000; // Balanced page size for performance
        const maxPages = 5; // Allow up to 10k records to capture full collections

        AppLogger.debug(`📊 [DataService] Starting full pagination for slug: "${slug}"`, 'DataService');

        while (page < maxPages) {
          const offset = page * pageSize;
          
          AppLogger.debug(`📄 [DataService] Fetching page ${page + 1}, offset: ${offset}`, 'DataService');
          
          const { data: pageData, error } = await retryStatementTimeout(() => supabase
            .from('attributes')
            .select('values')
            .eq('slug', ethscriptionCatalogSlug(slug))
            .range(offset, offset + pageSize - 1));

          if (error) {
            AppLogger.error(`❌ [DataService] Error on page ${page + 1}:`, error.message, 'DataService');
            throw new Error(error.message);
          }

          AppLogger.debug(`📄 [DataService] Page ${page + 1} returned ${pageData?.length || 0} records`, 'DataService');

          if (!pageData || pageData.length === 0) {
            AppLogger.debug(`📄 [DataService] No more data, stopping at page ${page + 1}`, 'DataService');
            break;
          }

          allData.push(...pageData);

          // If we got less than pageSize records, we've reached the end
          if (pageData.length < pageSize) {
            AppLogger.debug(`📄 [DataService] Reached end of data (got ${pageData.length} < ${pageSize})`, 'DataService');
            break;
          }

          page++;
        }

        AppLogger.debug(`📊 [DataService] Pagination complete: ${page + 1} pages, ${allData.length} total records`, 'DataService');
        data = allData;
      }

      // Track frequency of each attribute value
      const valueFrequency = new Map<string, number>();
      
      (data || []).forEach(item => {
        const attributes = item.values;
        if (!attributes || typeof attributes !== 'object') return;
        const key = Object.keys(attributes).find(key => key.toLowerCase() === attributeKey.toLowerCase());
        const value = key === undefined ? null : attributes[key];
        if (value !== null && value !== undefined) {
          const text = value.toString();
          valueFrequency.set(text, (valueFrequency.get(text) || 0) + 1);
        }
      });

      // Convert to array and sort by frequency (ascending = rarest first)
      // Return both value and frequency for display purposes
      const sortedByRarity = Array.from(valueFrequency.entries())
        .sort((a, b) => a[1] - b[1]) // Sort by frequency (ascending)
        .slice(0, 25); // Take top 25 rarest

      // Take the top 25 rarest values (no need to reserve slot for 'ALL')
      if (sortedByRarity.length > 0) {
        return sortedByRarity.map(([value, count]) => `${value} (${count}×)`);
      } else {
        return [];
      }
    } catch (error) {
      this.logger.error('Error getting attribute values:', error);
      return [];
    }
  }

  /**
   * Get attribute values for autocomplete without occurrence counts
   * This method returns clean values for Discord autocomplete to avoid display issues
   * 
   * @param attributeKey - The attribute key to search for
   * @param slug - Collection slug to filter by (optional)
   * @returns Array of clean attribute values sorted by rarity (rarest first)
   */
  async getAttributeValuesForAutocomplete(attributeKey: string, slug?: string): Promise<string[]> {
    try {
      if (!attributeKey || attributeKey === 'ALL') {
        return [];
      }

      // Get the full values with counts
      const valuesWithCounts = await this.getAttributeValues(attributeKey, slug);
      
      // Extract clean values without occurrence counts
      const cleanValues = valuesWithCounts.map(value => {
        const match = value.match(/^(.+?)\s*\((\d+)×\)$/);
        if (match) {
          return match[1].trim(); // Return just the clean value
        }
        return value; // Fallback for values without count format
      });

      return cleanValues;
    } catch (error) {
      this.logger.error('Error getting attribute values for autocomplete:', error);
      return [];
    }
  }

  /**
   * Get ALL attribute values for a collection + attribute (not limited to rarest 25)
   * Used for autocomplete filtering to allow manual entry of any valid value
   * 
   * @param attributeKey - The attribute key to search for
   * @param slug - Collection slug to filter by
   * @returns Array of ALL unique attribute values (no rarity filtering)
   */
  async getAllAttributeValues(attributeKey: string, slug: string): Promise<string[]> {
    try {
      AppLogger.debug(`Getting ALL attribute values for ${slug}:${attributeKey}`);
      
      if (!attributeKey || attributeKey === 'ALL') {
        return [];
      }

      if (await this.flooredTraitCollection(slug)) {
        const trait = (await this.traitsFromFloored(slug)).find(item => item.key.toLowerCase() === attributeKey.toLowerCase());
        return [...new Set((trait?.values || []).map(item => item.value.trim()).filter(Boolean))].sort();
      }

      // Use the same table and pagination logic as getAttributeValues but without rarity filtering
      const allData: any[] = [];
      let page = 0;
      const pageSize = 2000;
      const maxPages = 5;

      while (page < maxPages) {
        const offset = page * pageSize;
        
        // Handle specific slug vs all collections; 'ALL' reads every collection.
        const { data: pageData, error } = await retryStatementTimeout(() => {
          const query = supabase.from('attributes').select('values');
          return (slug && slug !== 'ALL' && slug !== 'all-collections' ? query.eq('slug', ethscriptionCatalogSlug(slug)) : query)
            .range(offset, offset + pageSize - 1);
        });

        if (error) {
          AppLogger.error(`Error fetching ALL attribute values for ${slug}:${attributeKey}:`, error.message);
          return [];
        }

        if (!pageData || pageData.length === 0) {
          break;
        }

        allData.push(...pageData);

        if (pageData.length < pageSize) {
          break;
        }

        page++;
      }

      // Extract all unique values without frequency counting
      const allUniqueValues = new Set<string>();
      
      allData.forEach(item => {
        const attributes = item.values;
        if (!attributes || typeof attributes !== 'object') return;
        const key = Object.keys(attributes).find(key => key.toLowerCase() === attributeKey.toLowerCase());
        const value = key === undefined ? null : attributes[key];
        if (value !== null && value !== undefined) {
          const text = value.toString().trim();
          if (text) allUniqueValues.add(text);
        }
      });

      // Convert to sorted array
      const result = Array.from(allUniqueValues).sort();
      
      AppLogger.debug(`Found ${result.length} total unique values for ${slug}:${attributeKey}`);
      return result;

    } catch (error) {
      AppLogger.error(`Failed to get ALL attribute values for ${slug}:${attributeKey}:`, error);
      return [];
    }
  }

  /**
   * Check asset ownership with specific criteria (slug, attributes, minimum count)
   * 
   * @param address - Wallet address to check
   * @param slug - Collection slug to filter by (optional) 
   * @param attributeKey - Attribute key to filter by (optional)
   * @param attributeValue - Attribute value to filter by (optional)
   * @param minItems - Minimum required assets (minimum 1, even if 0 is passed)
   * @returns Number of matching assets, or 0 if requirements not met
   */
  async checkAssetOwnershipWithCriteria(address: string | string[], slug?: string, attributeKey?: string, attributeValue?: string, minItems = 1, context?: NftCheckContext): Promise<number> {
    const ids = await this.matchingAssetIdsWithCriteria(address, slug, attributeKey, attributeValue, 1, context);
    return ids.length >= minItems ? ids.length : 0;
  }

  async matchingAssetIdsWithCriteria(
    address: string | string[],
    slug?: string,
    attributeKey?: string,
    attributeValue?: string,
    minItems: number = 1,
    context?: NftCheckContext,
    traitFilter?: TraitFilter | null,
  ): Promise<string[]> {
    if (slug?.includes(',')) throw new Error('Use one collection per rule.');
    const wallets = [...new Set((Array.isArray(address) ? address : [address]).map(wallet => wallet.toLowerCase()))].sort();
    if (!wallets.length) return [];
    const inventories: Map<string, Promise<EthscriptionAsset[]>> = context
      ? (context.ethscriptionAssets ||= new Map()) : new Map();
    const collection = slug?.trim();
    const legacyKey = JSON.stringify(wallets);
    const legacy = () => {
      if (!inventories.has(legacyKey)) inventories.set(legacyKey, this.readEthscriptionAssets(wallets));
      return inventories.get(legacyKey)!;
    };
    const filter = traitFilter !== undefined ? normalizeTraitFilter(traitFilter) : null;
    const anyCollection = !collection || collection === 'ALL' || collection === 'all-collections';
    const needsTraits = !!filter || (traitFilter === undefined && this.hasAttributeCriteria(attributeKey, attributeValue));
    let assets: EthscriptionAsset[];
    if (anyCollection && !needsTraits && this.floored.configured) {
      // Every Ethscription the wallets hold. The marketplace only covers its own
      // collections, so after a Floored failure its count is a lower bound.
      const key = `floored:ALL:${legacyKey}`;
      if (!inventories.has(key)) inventories.set(key, this.floored.inventory(wallets, null).catch(async error => {
        const reason = error instanceof FlooredReadError ? error.message : 'request_failed';
        this.logger.warn(`Ethscriptions Floored unavailable for an ALL rule; partial marketplace count; reason=${reason}`);
        const partial = [...await legacy()];
        partialInventories.add(partial);
        return partial;
      }));
      assets = (await inventories.get(key))!;
      const ids = [...new Set(assets.map(asset => asset.hashId.toLowerCase()))];
      if (partialInventories.has(assets)) throw new IncompleteEthscriptionInventoryError(ids);
      return ids;
    } else if (this.floored.supportsCollection(collection) && await this.flooredListsCollection(collection!)) {
      const key = `floored:${collection}:${legacyKey}`;
      if (!inventories.has(key)) inventories.set(key, this.floored.inventory(wallets, collection!).catch(error => {
        // No upstream response bodies, URLs, keys or wallet addresses in logs.
        const reason = error instanceof FlooredReadError ? error.message : 'request_failed';
        this.logger.warn(`Ethscriptions Floored unavailable; using marketplace fallback; reason=${reason}`);
        return legacy();
      }));
      assets = (await inventories.get(key))!;
    } else {
      assets = await legacy();
    }
    let scoped = !anyCollection
      // Marketplace rows use the catalog name; Floored rows keep the rule's slug.
      ? assets.filter(asset => asset.slug === collection || asset.slug === ethscriptionCatalogSlug(collection!)) : assets;
    if (needsTraits) {
      scoped = await this.withEthscriptionTraits(scoped, context);
    }
    if (traitFilter !== undefined) {
      const matching = new Set<string>();
      let unknownItems = 0;
      for (const asset of scoped) {
        const match = matchEthscriptionTraits(asset.attributes_new?.values, filter);
        if (match === true) matching.add(asset.hashId.toLowerCase());
        else if (match === 'unknown') unknownItems++;
      }
      const ids = [...matching];
      if (unknownItems) throw new IncompleteEthscriptionTraitsError(ids, unknownItems);
      return ids;
    }
    const matching: EthscriptionAsset[] = this.hasAttributeCriteria(attributeKey, attributeValue)
      ? this.filterByAttributes(scoped, attributeKey || 'ALL', attributeValue) : scoped;
    return [...new Set(matching.map(asset => asset.hashId.toLowerCase()))];
  }

  private async readEthscriptionAssets(wallets: string[]): Promise<EthscriptionAsset[]> {
    const startedAt = Date.now();
    const assets = new Map<string, EthscriptionAsset>();
    let pages = 0;
    try {
      // A listed item is held by a market contract with the seller as previous owner.
      const markets = await this.markets.addresses();
      // Separate direct and escrow predicates so neither needs a cross-column OR.
      // Do not join metadata while locating owned rows. Both inventories must be
      // complete before any rule can interpret a zero as absence of holdings.
      for (let index = 0; index < wallets.length; index += 50) {
        const batch = wallets.slice(index, index + 50);
        const reads = await Promise.allSettled([false, true].map(async escrow => {
          for (let offset = 0; ; offset += 500) {
            const { data, error } = await retryStatementTimeout(() => {
              const query = supabase.from('ethscriptions').select('hashId, slug');
              return (escrow ? query.in('owner', markets).in('prevOwner', batch) : query.in('owner', batch))
                .order('hashId', { ascending: true }).range(offset, offset + 499);
            });
            pages++;
            if (error || !Array.isArray(data)) throw error || { code: 'invalid_response' };
            for (const row of data) {
              if (!row || typeof row.hashId !== 'string' || !row.hashId || (row.slug !== null && typeof row.slug !== 'string'))
                throw { code: 'invalid_response' };
              assets.set(row.hashId.toLowerCase(), { hashId: row.hashId, slug: row.slug, attributes_new: null });
            }
            if (data.length < 500) break;
          }
        }));
        const failed = reads.find((read): read is PromiseRejectedResult => read.status === 'rejected');
        if (failed) throw failed.reason;
      }
      this.logger.log(`Ethscriptions holdings: status=complete; ${Date.now() - startedAt}ms; wallets=${wallets.length}; assets=${assets.size}; pages=${pages}`);
      return [...assets.values()];
    } catch (error) {
      this.logEthscriptionReadFailure('holdings', startedAt, pages, error);
      throw new EthscriptionDataUnavailableError();
    }
  }

  private async withEthscriptionTraits(assets: EthscriptionAsset[], context?: NftCheckContext): Promise<EthscriptionAsset[]> {
    const traits = context ? (context.ethscriptionTraits ||= new Map()) : new Map();
    // Inline traits are collection-specific; never put them in the legacy hash-only cache.
    const missing = [...new Map(assets.filter(asset => !asset.attributes_new && !traits.has(asset.hashId.toLowerCase()))
      .map(asset => [asset.hashId.toLowerCase(), asset])).values()];
    let failure: unknown;
    for (let index = 0; index < missing.length; index += 50) {
      const batch = missing.slice(index, index + 50);
      const read = this.traitReads.run(async () => {
        if (failure) throw failure;
        try { return await this.readEthscriptionTraits(batch.map(asset => asset.hashId)); }
        catch (error) { failure = error; throw error; }
      });
      // Install all promises before awaiting so concurrent AND/OR rules share
      // both successful metadata and failures. Collection-only rules stay usable.
      for (const asset of batch) traits.set(asset.hashId.toLowerCase(), read.then(rows => rows.get(asset.hashId.toLowerCase()) ?? null));
    }
    return Promise.all(assets.map(async asset => ({ ...asset,
      attributes_new: asset.attributes_new || await traits.get(asset.hashId.toLowerCase()) || null })));
  }

  private async readEthscriptionTraits(ids: string[]): Promise<Map<string, EthscriptionAsset['attributes_new']>> {
    const startedAt = Date.now();
    try {
      // The join now starts from at most 50 already identified primary keys,
      // rather than joining metadata during an entire ownership scan.
      const { data, error } = await retryStatementTimeout(() => supabase.from('ethscriptions')
        .select('hashId, attributes_new:attributes(values)').in('hashId', ids));
      if (error || !Array.isArray(data)) throw error || { code: 'invalid_response' };
      const result = new Map<string, EthscriptionAsset['attributes_new']>();
      for (const row of data) {
        if (!row || typeof row.hashId !== 'string') throw { code: 'invalid_response' };
        const attributes: unknown = row.attributes_new;
        result.set(row.hashId.toLowerCase(), attributes && typeof attributes === 'object' && !Array.isArray(attributes)
          ? attributes as EthscriptionAsset['attributes_new'] : null);
      }
      return result;
    } catch (error) {
      this.logEthscriptionReadFailure('traits', startedAt, 1, error);
      throw new EthscriptionDataUnavailableError();
    }
  }

  private logEthscriptionReadFailure(phase: 'holdings' | 'traits', startedAt: number, pages: number, error: any): void {
    const code = typeof error?.code === 'string' && /^(?:[A-Z0-9]{5}|PGRST\d{3}|invalid_response)$/.test(error.code) ? error.code : 'unknown';
    const reason = code === '57014' ? 'statement_timeout' : code === 'invalid_response' ? 'invalid_response' : 'request_failed';
    this.logger.warn(`Ethscriptions marketplace read: status=unavailable; phase=${phase}; elapsed_ms=${Date.now() - startedAt}; pages=${pages}; code=${code}; reason=${reason}. Dependent checks remain unavailable; this is not an empty-wallet result.`);
  }

  /**
   * Filter ethscriptions by attribute key/value with optimized logic
   * @private
   */
  private filterByAttributes(ethscriptions: any[], attributeKey: string, attributeValue?: string): any[] {
    return ethscriptions.filter(item => {
      const attributes = item.attributes_new?.values;
      if (!attributes || typeof attributes !== 'object') return false;
      return Object.entries(attributes).some(([key, value]) =>
        (attributeKey === 'ALL' || key.toLowerCase() === attributeKey.toLowerCase())
        && (!attributeValue || attributeValue === 'ALL'
          || (value !== null && value !== undefined && String(value).toLowerCase() === attributeValue.toLowerCase())));
    });
  }
}

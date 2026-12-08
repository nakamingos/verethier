import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InscriptionCriteria } from '@/models/inscription-criteria.interface';
import { inscriptionCriteria, inscriptionCriteriaCapacity } from '@/utils/inscription-rule.util';
import { DbService } from './db.service';
import { OrdinalRequestWork } from './ordinals-request-scheduler.service';
import { OrdinalWalletInventoryService } from './ordinal-wallet-inventory.service';

/** Largest selection checked by ID batch: four Xverse owner lookups. */
export const MAX_INDEXED_SELECTION = 100;
/** Ordiscan lookups the hourly backfill may spend from the monthly allowance. */
const BACKFILL_LIMIT = 60;
/** How long a database miss is trusted before reading the table again. */
const MISS_TTL = 5 * 60 * 1000;

/**
 * Learns the permanent ID of each inscription number used by small number
 * rules without an ord.net collection. Once every number in a rule is known,
 * the rule can check owners in one shared batch instead of listing wallets.
 */
@Injectable()
export class OrdinalNumberIndexService {
  private readonly logger = new Logger('OrdinalNumberIndex');
  private readonly known = new Map<number, string>();
  private readonly misses = new Map<number, number>();
  private backfilling = false;

  constructor(@Optional() private readonly db?: DbService,
    @Optional() private readonly inventories?: OrdinalWalletInventoryService) {}

  /** Every number in a small unscoped number selection, or null when the index does not apply. */
  numbers(criteria: InscriptionCriteria | null): number[] | null {
    if (criteria?.kind !== 'numbers' || criteria.collection_slug
      || inscriptionCriteriaCapacity(criteria) > BigInt(MAX_INDEXED_SELECTION)) return null;
    const numbers: number[] = [];
    for (const [start, end] of criteria.ranges) for (let number = start; number <= end; number++) numbers.push(number);
    return numbers;
  }

  /** Sorted IDs for the whole selection, or null while any number is still unknown. */
  async ids(criteria: InscriptionCriteria | null): Promise<string[] | null> {
    const numbers = this.numbers(criteria);
    if (!numbers) return null;
    const now = Date.now();
    const unread = numbers.filter(number => !this.known.has(number) && (this.misses.get(number) ?? 0) <= now);
    if (unread.length && this.db) {
      try {
        const found = await this.db.getOrdinalInscriptionIds(unread);
        for (const number of unread) {
          const id = found.get(number);
          if (id) { this.known.set(number, id); this.misses.delete(number); }
          else this.misses.set(number, now + MISS_TTL);
        }
      } catch {
        // The index only saves calls; the caller falls back to wallet listings.
        return null;
      }
    }
    if (numbers.some(number => !this.known.has(number))) return null;
    const ids = [...new Set(numbers.map(number => this.known.get(number)!))].sort();
    // One ID per number; anything else means corrupt pairs, so do not trust them.
    return ids.length === numbers.length ? ids : null;
  }

  /** Saves pairs from a numbered wallet listing that fall inside this selection. */
  learn(criteria: InscriptionCriteria | null, inventory: Map<string, number> | undefined): void {
    if (!inventory || !this.numbers(criteria)) return;
    const ranges = (criteria as Extract<InscriptionCriteria, { kind: 'numbers' }>).ranges;
    const pairs = new Map<number, string>();
    for (const [id, number] of inventory) {
      if (!this.known.has(number) && ranges.some(([start, end]) => number >= start && number <= end)) pairs.set(number, id);
    }
    if (pairs.size) void this.save(pairs);
  }

  /** Looks up every unknown number in the selection through Ordiscan. Stops at the first failure. */
  async resolve(criteria: InscriptionCriteria | null, work: OrdinalRequestWork, limit = MAX_INDEXED_SELECTION): Promise<number> {
    const numbers = this.numbers(criteria);
    if (!numbers || !this.inventories) return 0;
    await this.ids(criteria);
    const pairs = new Map<number, string>();
    try {
      for (const number of numbers) {
        if (this.known.has(number)) continue;
        if (pairs.size >= limit) break;
        pairs.set(number, await this.inventories.inscriptionIdByNumber(number, work));
      }
    } catch {
      // Out of allowance or unavailable: keep what was found and retry later.
    }
    await this.save(pairs);
    return pairs.size;
  }

  /** Hourly: resolves numbers for saved rules that are not fully indexed yet. */
  @Cron('20 * * * *', { timeZone: 'UTC' })
  async backfill(): Promise<void> {
    if (this.backfilling || !this.db || !this.inventories) return;
    this.backfilling = true;
    let spent = 0;
    try {
      for (const row of await this.db.getOrdinalCatalogRules()) {
        if (spent >= BACKFILL_LIMIT) break;
        let criteria: InscriptionCriteria | null = null;
        try { criteria = inscriptionCriteria({ asset_type: 'ordinal', slug: row.slug, inscription_criteria: row.inscription_criteria as any }); }
        catch { continue; }
        if (!this.numbers(criteria) || await this.ids(criteria)) continue;
        const found = await this.resolve(criteria, { priority: 'background' }, BACKFILL_LIMIT - spent);
        spent += found;
        if (!found) break; // Ordiscan is unavailable or out of allowance for now.
      }
      if (spent) this.logger.log(`Learned ${spent} inscription number(s).`);
    } catch (error) {
      this.logger.warn(`Inscription number backfill skipped: ${error.message}`);
    } finally {
      this.backfilling = false;
    }
  }

  private async save(pairs: Map<number, string>): Promise<void> {
    if (!pairs.size) return;
    for (const [number, id] of pairs) { this.known.set(number, id); this.misses.delete(number); }
    try { await this.db?.saveOrdinalInscriptionIds(pairs); }
    catch { this.logger.warn('Inscription numbers could not be saved; they will be learned again.'); }
  }
}

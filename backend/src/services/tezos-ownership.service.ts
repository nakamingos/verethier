import { Injectable } from '@nestjs/common';
import { EnvironmentConfig } from '@/config/environment.config';
import { NftRuleFields } from '@/models/verifier-role.interface';
import { isTezosAddress } from '@/utils/tezos.util';
import { isTezosContract, TezosCriteria, tezosCriteria, TezosRuleInput } from '@/utils/tezos-rule.util';
import { matchesTraits, ruleTraits } from '@/utils/trait-filter.util';
import { NftCheckContext } from './nft-ownership.service';

const UNAVAILABLE = 'Tezos ownership is temporarily unavailable. Please try again.';
const PAGE = 1000;
/** Rows read for one wallet and scope. Beyond this the check reports unavailable rather than guessing. */
const MAX_ROWS = 20_000;
/** Tokens one artist rule can cover. Larger catalogs need a contract rule. */
export const TEZOS_MAX_CREATOR_TOKENS = 5_000;
const ID_BATCH = 150;
const MAX_BLOCK_AGE_MS = 10 * 60_000;
/** An artist's .tez name is a token they minted; it isn't their art. */
const TEZOS_DOMAINS = 'KT1GBZmSxmnKJXGMdMLbugPfLyUPmuLSMwKS';
const HEN_OBJKTS = 'KT1RJ6PbjHpwc3M5rw5s2Nbmefwbuwbdxton';

/**
 * Marketplaces that hold a listed item until it sells or the listing is
 * cancelled. The seller still owns it, so it counts for the seller. objkt.com's
 * current marketplace doesn't take custody, so its listings stay in the wallet.
 */
export const TEZOS_ESCROW_MARKETS = [
  { name: 'hic et nunc (v1)', contract: 'KT1Hkg5qeNhfwpKW4fXvq7HGZB9z2EnmCCA9', bigmap: 'swaps', amount: 'objkt_amount', fa2: undefined },
  { name: 'hic et nunc (v2)', contract: 'KT1HbQepzV1nVGg8QVznG7z4RcHseD5kwqBn', bigmap: 'swaps', amount: 'objkt_amount', fa2: undefined },
  { name: 'Teia', contract: 'KT1PHubm9HtyQEJ4BBpMTVomq6mhbfNZ9z5w', bigmap: 'swaps', amount: 'objkt_amount', fa2: 'fa2' },
  { name: 'objkt.com (old)', contract: 'KT1FvqJwEDWb1Gwc55Jd1jjTHRVWbYKUUpyq', bigmap: 'asks', amount: 'amount', fa2: 'fa2' },
] as const;

interface TezosToken { id: number; contract: string; tokenId: string; decimals: unknown; attributes: unknown }
interface Listing { market: string; contract: string; tokenId: string; amount: bigint }

const NAT = /^(0|[1-9][0-9]{0,77})$/;
const nat = (value: unknown): bigint => {
  if (typeof value !== 'string' || !NAT.test(value)) throw new Error(UNAVAILABLE);
  return BigInt(value);
};
const tokenKey = (contract: string, tokenId: string) => `${contract}:${tokenId}`;

/**
 * Tezos NFT holdings from TzKT. TzKT ignores query filters it doesn't
 * recognise, so every row is checked here against what was asked for, and any
 * provider problem is reported as unavailable, never as zero holdings.
 */
@Injectable()
export class TezosOwnershipService {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;

  /** Validates the scope against TzKT and returns the rule's stored fields. */
  async prepareRule(input: TezosRuleInput | undefined, collectionName?: string | null): Promise<NftRuleFields> {
    const criteria = tezosCriteria(input);
    await this.checkHealth();
    let name: string | null = null;
    if (criteria.contract) {
      const contract = await this.get(`/contracts/${criteria.contract}`, undefined, true);
      if (!contract) throw new Error(`Tezos contract ${criteria.contract} was not found.`);
      if (contract.address !== criteria.contract || !Array.isArray(contract.tzips) || !contract.tzips.includes('fa2'))
        throw new Error('That contract isn’t a Tezos FA2 token contract.');
      name = typeof contract.alias === 'string' ? contract.alias : typeof contract.metadata?.name === 'string' ? contract.metadata.name : null;
    }
    if (criteria.token_ids) {
      let found = 0;
      for (let index = 0; index < criteria.token_ids.length; index += ID_BATCH)
        found += Number(await this.get(`/tokens/count?${new URLSearchParams({ contract: criteria.contract!, 'tokenId.in': criteria.token_ids.slice(index, index + ID_BATCH).join(',') })}`));
      if (!found) throw new Error('None of those token IDs exist in this contract.');
    }
    if (criteria.creator) {
      const minted = (await this.creatorTokens(criteria, undefined)).size;
      if (!minted) throw new Error(`That address hasn’t minted any NFTs${criteria.contract ? ' in this contract' : ''}.`);
      const domains = await this.get(`/domains?${new URLSearchParams({ address: criteria.creator, reverse: 'true', select: 'name', limit: '1' })}`);
      const artist = Array.isArray(domains) && typeof domains[0] === 'string' ? domains[0] : null;
      name = artist && name ? `${artist} in ${name}` : artist;
    }
    const override = typeof collectionName === 'string' ? collectionName.trim() : '';
    if (override.length > 100) throw new Error('Collection names can be up to 100 characters.');
    name = (override || name || '').slice(0, 100) || null;
    return { asset_type: 'tezos_nft', chain_id: null, tezos_criteria: criteria, collection_name: name };
  }

  /** TzKT must be synced and close to the chain head. */
  async checkHealth(): Promise<void> {
    const head = await this.get('/head');
    const level = Number(head?.level), known = Number(head?.knownLevel), time = Date.parse(head?.timestamp);
    if (head?.synced !== true || !Number.isSafeInteger(level) || !Number.isSafeInteger(known) || known - level > 2
      || !Number.isFinite(time) || Date.now() - time > MAX_BLOCK_AGE_MS) throw new Error(UNAVAILABLE);
  }

  async count(rule: NftRuleFields, wallets: string[], context?: NftCheckContext): Promise<bigint> {
    let total = 0n;
    for (const copies of (await this.matchingAssets(rule, wallets, context || { checks: new Map() })).values()) total += copies;
    return total;
  }

  /** Copies held per token ("contract:tokenId"), including the wallets' items in escrow marketplaces. */
  async matchingAssets(rule: NftRuleFields, wallets: string[], context: NftCheckContext): Promise<Map<string, bigint>> {
    if (rule.asset_type !== 'tezos_nft') throw new Error('Only Tezos NFT rules are supported.');
    const criteria = tezosCriteria(rule.tezos_criteria);
    const addresses = [...new Set(wallets.filter(isTezosAddress))].sort();
    const owned = new Map<string, bigint>();
    if (!addresses.length) return owned;
    context.tezosHealth ||= this.checkHealth();
    await context.tezosHealth;
    const artist = criteria.creator ? await this.creatorTokens(criteria, context) : undefined;
    if (artist && !artist.size) return owned;
    const ids = criteria.token_ids ? new Set(criteria.token_ids) : undefined;
    const traits = !!ruleTraits(rule);
    const selected = (token: TezosToken) => (!criteria.contract || token.contract === criteria.contract) && (!ids || ids.has(token.tokenId))
      && (!artist || artist.get(tokenKey(token.contract, token.tokenId))?.id === token.id) && isNft(token)
      && (!traits || matchesTraits(attributes(token.attributes), rule));
    const add = (token: TezosToken, copies: bigint) => {
      const key = tokenKey(token.contract, token.tokenId);
      owned.set(key, (owned.get(key) || 0n) + copies);
    };
    for (const wallet of addresses) {
      const rows = await this.walletTokens(wallet, criteria, artist, context);
      for (const { token, balance } of rows) if (selected(token)) add(token, balance);
      for (const { token, balance } of await this.listedTokens(wallet, criteria, artist, context)) if (selected(token)) add(token, balance);
    }
    return owned;
  }

  /** Every NFT the artist minted (optionally in one contract), keyed by token. */
  private async creatorTokens(criteria: TezosCriteria, context: NftCheckContext | undefined): Promise<Map<string, TezosToken>> {
    const filter: Record<string, string> = { firstMinter: criteria.creator!, ...(criteria.contract ? { contract: criteria.contract } : {}) };
    const rows = await this.pages('/tokens', filter, 'id,contract.address,tokenId,metadata.decimals,metadata.attributes,firstMinter.address', context, TEZOS_MAX_CREATOR_TOKENS);
    const tokens = new Map<string, TezosToken>();
    for (const row of rows) {
      if (row['firstMinter.address'] !== criteria.creator) throw new Error(UNAVAILABLE);
      const token = parseToken(row, '');
      if (criteria.contract && token.contract !== criteria.contract) throw new Error(UNAVAILABLE);
      if (token.contract === TEZOS_DOMAINS || !isNft(token)) continue;
      tokens.set(tokenKey(token.contract, token.tokenId), token);
    }
    return tokens;
  }

  private async walletTokens(wallet: string, criteria: TezosCriteria, artist: Map<string, TezosToken> | undefined, context: NftCheckContext) {
    const select = 'id,account.address,balance,token.id,token.contract.address,token.tokenId,token.metadata.decimals,token.metadata.attributes';
    const base: Record<string, string> = { account: wallet, 'balance.gt': '0' };
    // A small catalog is looked up token by token; a large one by its contracts, then matched here.
    const catalog = artist ? [...artist.values()] : [];
    const batches = !artist ? [{ ...base, 'token.contract': criteria.contract! }]
      : catalog.length <= 2 * ID_BATCH ? chunks(catalog.map(token => String(token.id)), ID_BATCH).map(batch => ({ ...base, 'token.id.in': batch.join(',') }))
        : chunks([...new Set(catalog.map(token => token.contract))].sort(), 50).map(batch => ({ ...base, 'token.contract.in': batch.join(',') }));
    const held: Array<{ token: TezosToken; balance: bigint }> = [];
    for (const filter of batches) {
      for (const row of await this.pages('/tokens/balances', filter, select, context, MAX_ROWS)) {
        if (row['account.address'] !== wallet) throw new Error(UNAVAILABLE);
        held.push({ token: parseToken(row, 'token.'), balance: nat(row.balance) });
      }
    }
    return held;
  }

  /** The wallet's listings in escrow marketplaces, capped at what each marketplace actually holds. */
  private async listedTokens(wallet: string, criteria: TezosCriteria, artist: Map<string, TezosToken> | undefined, context: NftCheckContext) {
    const listings: Listing[] = [];
    for (const market of TEZOS_ESCROW_MARKETS) {
      // TzKT drops the row ID when fields are selected here, so read whole rows.
      const rows = await this.pages(`/contracts/${market.contract}/bigmaps/${market.bigmap}/keys`, { active: 'true', 'value.issuer': wallet }, undefined, context, MAX_ROWS);
      for (const row of rows) {
        const value = row.value;
        if (value?.issuer !== wallet) throw new Error(UNAVAILABLE);
        const contract = market.fa2 ? value[market.fa2] : HEN_OBJKTS;
        if (!isTezosContract(contract)) throw new Error(UNAVAILABLE);
        const tokenId = String(nat(value.objkt_id)), amount = nat(value[market.amount]);
        if (amount && (!criteria.contract || contract === criteria.contract) && (!artist || artist.has(tokenKey(contract, tokenId))))
          listings.push({ market: market.contract, contract, tokenId, amount });
      }
    }
    if (!listings.length) return [];
    const listed = new Map<string, bigint>();
    for (const item of listings) {
      const key = `${item.market}|${tokenKey(item.contract, item.tokenId)}`;
      listed.set(key, (listed.get(key) || 0n) + item.amount);
    }
    const result: Array<{ token: TezosToken; balance: bigint }> = [];
    const groups = new Map<string, Listing[]>();
    for (const item of listings) {
      const key = `${item.market}|${item.contract}`;
      if (!groups.has(key)) groups.set(key, []);
      if (!groups.get(key)!.some(other => other.tokenId === item.tokenId)) groups.get(key)!.push(item);
    }
    const select = 'id,account.address,balance,token.id,token.contract.address,token.tokenId,token.metadata.decimals,token.metadata.attributes';
    for (const [key, items] of groups) {
      const [market, contract] = key.split('|');
      for (const batch of chunks(items.map(item => item.tokenId), ID_BATCH)) {
        const rows = await this.pages('/tokens/balances', { account: market, 'token.contract': contract, 'token.tokenId.in': batch.join(','), 'balance.gt': '0' }, select, context, MAX_ROWS);
        for (const row of rows) {
          if (row['account.address'] !== market) throw new Error(UNAVAILABLE);
          const token = parseToken(row, 'token.');
          if (token.contract !== contract || !batch.includes(token.tokenId)) throw new Error(UNAVAILABLE);
          const mine = listed.get(`${market}|${tokenKey(contract, token.tokenId)}`) || 0n, held = nat(row.balance);
          result.push({ token, balance: mine < held ? mine : held });
        }
      }
    }
    return result;
  }

  /**
   * All rows for a filter, paged with TzKT's row-ID cursor (`offset.cr`; listing
   * tables ignore `id.gt`). Token lists are compared with TzKT's own count;
   * listing tables have no count, so they are read to an empty page.
   */
  private async pages(path: string, filter: Record<string, string>, select: string | undefined, context: NftCheckContext | undefined, max: number): Promise<any[]> {
    const rows: any[] = [];
    const countable = path === '/tokens' || path === '/tokens/balances';
    let cursor = -1;
    for (;;) {
      const page = await this.get(`${path}?${new URLSearchParams({ ...filter, ...(select ? { select } : {}), 'sort.asc': 'id', ...(cursor >= 0 ? { 'offset.cr': String(cursor) } : {}), limit: String(PAGE) })}`, context);
      if (!Array.isArray(page)) throw new Error(UNAVAILABLE);
      for (const row of page) {
        if (!Number.isSafeInteger(row?.id) || row.id <= cursor) throw new Error(UNAVAILABLE);
        cursor = row.id;
        rows.push(row);
      }
      if (rows.length > max) throw new Error(path === '/tokens' ? `This artist has minted more than ${max} tokens. Use a contract rule instead.` : UNAVAILABLE);
      if (countable ? page.length < PAGE : !page.length) break;
    }
    if (countable && rows.length >= PAGE) {
      const total = await this.get(`${path}/count?${new URLSearchParams(filter)}`, context);
      if (Number(total) !== rows.length) throw new Error(UNAVAILABLE);
    }
    return rows;
  }

  /** One GET, shared within a check run. Requests are spaced to stay inside TzKT's free rate limit. */
  private get(path: string, context?: NftCheckContext, missing = false): Promise<any> {
    const cache = context ? (context.tezosRequests ||= new Map()) : undefined;
    const cached = cache?.get(path);
    if (cached) return cached;
    const request = this.request(path, missing);
    cache?.set(path, request);
    return request;
  }

  private request(path: string, missing: boolean): Promise<any> {
    if (this.pending >= 200) return Promise.reject(new Error(UNAVAILABLE));
    this.pending++;
    const queued = Date.now();
    const run = this.tail.catch(() => undefined).then(async () => {
      if (Date.now() - queued > 45_000) throw new Error(UNAVAILABLE);
      let url: URL;
      try { url = new URL(EnvironmentConfig.TZKT_API_URL + path); if (url.protocol !== 'https:') throw new Error(); }
      catch { throw new Error('Configure an HTTPS TzKT API URL on the backend.'); }
      const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 15_000);
      try {
        const response = await fetch(url, { signal: controller.signal, redirect: 'error', headers: { Accept: 'application/json' } });
        // TzKT answers 204 for a contract it doesn't know.
        if (missing && (response.status === 204 || response.status === 404)) return null;
        if (response.status !== 200) throw new Error(UNAVAILABLE);
        return await response.json();
      } catch { throw new Error(UNAVAILABLE); }
      finally { clearTimeout(timeout); }
    });
    this.tail = run.then(() => wait(110), () => wait(110));
    return run.finally(() => { this.pending--; });
  }
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

function parseToken(row: any, prefix: string): TezosToken {
  const id = prefix ? row[`${prefix}id`] : row.id;
  const contract = row[`${prefix}contract.address`], tokenId = row[`${prefix}tokenId`];
  if (!Number.isSafeInteger(id) || !isTezosContract(contract) || typeof tokenId !== 'string' || !NAT.test(tokenId)) throw new Error(UNAVAILABLE);
  return { id, contract, tokenId, decimals: row[`${prefix}metadata.decimals`], attributes: row[`${prefix}metadata.attributes`] };
}

/** Fungible tokens declare decimals; NFTs and editions have none or zero. */
function isNft(token: TezosToken): boolean {
  return token.decimals == null || token.decimals === '0' || token.decimals === 0;
}

/** TZIP-21 attributes: [{ name, value }]. Missing or malformed attributes match no trait. */
function attributes(value: unknown): Array<{ key: string; value: string }> {
  if (!Array.isArray(value)) return [];
  return value.filter(item => typeof item?.name === 'string' && ['string', 'number', 'boolean'].includes(typeof item.value))
    .map(item => ({ key: item.name, value: String(item.value) }));
}

import { EnvironmentConfig } from '../src/config/environment.config';
import { TezosOwnershipService } from '../src/services/tezos-ownership.service';
import { AssetOwnershipService } from '../src/services/asset-ownership.service';
import { prepareRuleCriteria } from '../src/services/rule-create.util';
import { tezosCriteria, tezosRuleLabel } from '../src/utils/tezos-rule.util';
import { checkFamily, interactiveWalletFamilies } from '../src/utils/check-priority.util';
import { walletCheckNetwork, walletMatchesRule } from '../src/utils/wallet-check.util';
import { ruleEditFields } from '../src/utils/rule-edit.util';
import { planRuleConsolidation } from '../src/utils/rule-consolidation.util';

// Test-only accounts from the public BIP-39 test mnemonic; the contracts are public mainnet contracts.
const WALLET = 'tz1VQA4RP4fLjEEMW2FR4pE9kAg5abb5h5GL', OTHER = 'tz2V8sWp1WJGnFuWmCpcLVuGknMNWXE95bf4';
const ARTIST = 'tz3Z2ieN3G57rFR8G24pnL2u4FPisJhHxVrt';
const DOS = 'KT1CURMaenpEVhaw4wtzWh39pK1fk9fC3xEA', HEN = 'KT1RJ6PbjHpwc3M5rw5s2Nbmefwbuwbdxton';
const DOMAINS = 'KT1GBZmSxmnKJXGMdMLbugPfLyUPmuLSMwKS', TEIA = 'KT1PHubm9HtyQEJ4BBpMTVomq6mhbfNZ9z5w';

interface Token { id: number; contract: string; tokenId: string; decimals?: string | null; attributes?: unknown; minter: string }
interface Balance { id: number; account: string; token: number; balance: string }

/** A small TzKT: applies the filters Bouncer sends and pages with the row-ID cursor. Like TzKT's listing tables, it ignores id.gt. */
class FakeTzkt {
  head: any = { level: 100, knownLevel: 100, synced: true, timestamp: new Date().toISOString() };
  tokens: Token[] = [];
  balances: Balance[] = [];
  listings: Record<string, any[]> = {};
  contracts: Record<string, any> = { [DOS]: { address: DOS, tzips: ['fa2'], alias: 'DOS Punks Recrunched' }, [HEN]: { address: HEN, tzips: ['fa2'], alias: 'hic et nunc NFTs' } };
  domains: Record<string, string> = { [ARTIST]: 'artist.tez' };
  requests: string[] = [];
  /** Rows TzKT returns regardless of filters, as it does for a filter it doesn't know. */
  stray: Balance[] = [];
  countOffset = 0;

  answer(path: string): any {
    this.requests.push(path);
    const url = new URL('https://tzkt.test' + path), q = url.searchParams, route = url.pathname;
    const list = (key: string) => q.get(key)?.split(',');
    const page = <T extends { id: number }>(rows: T[]) => rows.filter(row => row.id > Number(q.get('offset.cr') ?? -1)).sort((a, b) => a.id - b.id).slice(0, Number(q.get('limit') ?? 100));
    if (route === '/head') return this.head;
    if (route.startsWith('/contracts/') && !route.includes('/bigmaps/')) return this.contracts[route.split('/')[2]] ?? null;
    if (route === '/domains') return this.domains[q.get('address')!] ? [this.domains[q.get('address')!]] : [];
    if (route.includes('/bigmaps/')) {
      const rows = (this.listings[route.split('/')[2]] || []).filter(row => row.active && row.value.issuer === q.get('value.issuer'));
      return page(rows);
    }
    const token = (id: number) => this.tokens.find(t => t.id === id)!;
    if (route.startsWith('/tokens/balances')) {
      const rows = this.balances.filter(b => b.account === q.get('account') && BigInt(b.balance) > 0n
        && (!q.get('token.contract') || token(b.token).contract === q.get('token.contract'))
        && (!list('token.contract.in') || list('token.contract.in')!.includes(token(b.token).contract))
        && (!list('token.id.in') || list('token.id.in')!.includes(String(b.token)))
        && (!list('token.tokenId.in') || list('token.tokenId.in')!.includes(token(b.token).tokenId)));
      if (route.endsWith('/count')) return rows.length + this.countOffset;
      return [...page(rows), ...this.stray].map(b => {
        const t = token(b.token);
        return { id: b.id, 'account.address': b.account, balance: b.balance, 'token.id': t.id, 'token.contract.address': t.contract,
          'token.tokenId': t.tokenId, 'token.metadata.decimals': t.decimals, 'token.metadata.attributes': t.attributes };
      });
    }
    if (route.startsWith('/tokens')) {
      const rows = this.tokens.filter(t => (!q.get('firstMinter') || t.minter === q.get('firstMinter'))
        && (!q.get('contract') || t.contract === q.get('contract')) && (!list('tokenId.in') || list('tokenId.in')!.includes(t.tokenId)));
      if (route.endsWith('/count')) return rows.length + this.countOffset;
      return page(rows).map(t => ({ id: t.id, 'contract.address': t.contract, tokenId: t.tokenId, 'metadata.decimals': t.decimals,
        'metadata.attributes': t.attributes, 'firstMinter.address': t.minter }));
    }
    throw new Error(`Unexpected TzKT request ${path}`);
  }
}

const rule = (criteria: any, extra: any = {}) => ({ id: 1, server_id: 's', channel_id: 'c', role_id: 'r', asset_type: 'tezos_nft', tezos_criteria: criteria, min_items: 1, slug: null, ...extra } as any);
const run = () => ({ checks: new Map() });

describe('Tezos rule scopes', () => {
  it('orders a scope and parses token ID lists and ranges', () => {
    expect(tezosCriteria({ contract: ` ${DOS} `, token_ids: '10, 1-3' })).toEqual({ contract: DOS, token_ids: ['1', '2', '3', '10'] });
    expect(tezosCriteria({ creator: ARTIST, contract: HEN })).toEqual({ contract: HEN, creator: ARTIST });
    expect(tezosCriteria({ contract: DOS, token_ids: ['5', '2'] })).toEqual({ contract: DOS, token_ids: ['2', '5'] });
  });
  it('refuses unclear or invalid scopes', () => {
    for (const bad of [{}, { contract: '' }, { contract: ARTIST }, { creator: DOS }, { creator: 'tz5' + 'a'.repeat(33) },
      { contract: DOS.slice(0, -1) + 'B' }, { creator: ARTIST, token_ids: '1' }, { contract: DOS, creator: ARTIST, token_ids: '1' },
      { contract: DOS, token_ids: 'one' }, { contract: DOS, other: 1 }, null, [DOS]])
      expect(() => tezosCriteria(bad)).toThrow();
  });
  it('labels contracts, token IDs, artists and traits', () => {
    expect(tezosRuleLabel({ tezos_criteria: { contract: DOS }, collection_name: 'DOS Punks Recrunched' })).toBe('Tezos: DOS Punks Recrunched');
    expect(tezosRuleLabel({ tezos_criteria: { contract: DOS, token_ids: ['1', '2', '3'] } })).toBe('Tezos: KT1CURM…3xEA · IDs 1–3');
    expect(tezosRuleLabel({ tezos_criteria: { creator: ARTIST }, collection_name: 'artist.tez' })).toBe('Tezos: work by artist.tez');
    expect(tezosRuleLabel({ tezos_criteria: { contract: DOS }, trait_filter: { operator: 'AND', conditions: [{ key: 'Hat', value: 'Cap' }] } }))
      .toContain('Hat');
  });
  it('belongs to the Tezos wallet family everywhere', () => {
    const r = rule({ contract: DOS });
    expect(checkFamily(r)).toBe('tezos');
    expect(interactiveWalletFamilies('tezos').has(checkFamily(r))).toBe(true);
    expect(walletCheckNetwork(r)).toBe('tezos');
    expect(walletMatchesRule(r, WALLET)).toBe(true);
    expect(walletMatchesRule(r, DOS)).toBe(false);
    expect(walletMatchesRule(r, '0x' + 'ab'.repeat(20))).toBe(false);
    expect(ruleEditFields(r).map(f => f.key)).toEqual(['attribute_key', 'attribute_value', 'min_items']);
  });
  it('never merges different Tezos or Solana scopes for the same role', () => {
    const plans = planRuleConsolidation([
      rule({ contract: DOS }, { id: 1, trait_filter: { operator: 'AND', conditions: [{ key: 'Hat', value: 'Cap' }] } }),
      rule({ contract: HEN }, { id: 2, trait_filter: { operator: 'AND', conditions: [{ key: 'Hat', value: 'Top' }] } }),
      rule(null, { id: 3, asset_type: 'solana_nft', tezos_criteria: null, solana_criteria: { kind: 'collection', addresses: ['A'], formats: ['metadata'] }, trait_filter: { operator: 'AND', conditions: [{ key: 'Hat', value: 'Cap' }] } }),
      rule(null, { id: 4, asset_type: 'solana_nft', tezos_criteria: null, solana_criteria: { kind: 'collection', addresses: ['B'], formats: ['metadata'] }, trait_filter: { operator: 'AND', conditions: [{ key: 'Hat', value: 'Top' }] } }),
    ]);
    expect(plans).toEqual([]);
  });
});

describe('Tezos ownership', () => {
  let tzkt: FakeTzkt, service: TezosOwnershipService;
  beforeEach(() => {
    tzkt = new FakeTzkt();
    service = new TezosOwnershipService();
    jest.spyOn(service as any, 'request').mockImplementation(async (path: any) => tzkt.answer(path));
    tzkt.tokens = [
      { id: 1, contract: DOS, tokenId: '1', decimals: '0', attributes: [{ name: 'Hat', value: 'Cap' }], minter: ARTIST },
      { id: 2, contract: DOS, tokenId: '2', attributes: [{ name: 'Hat', value: 'Top' }], minter: ARTIST },
      { id: 3, contract: HEN, tokenId: '855486', decimals: '0', attributes: [], minter: ARTIST },
      { id: 4, contract: HEN, tokenId: '900000', decimals: '0', minter: OTHER },
      { id: 5, contract: DOMAINS, tokenId: '7', minter: ARTIST },
      { id: 6, contract: HEN, tokenId: '1', decimals: '6', minter: ARTIST },
    ];
    tzkt.balances = [
      { id: 10, account: WALLET, token: 1, balance: '1' }, { id: 11, account: WALLET, token: 2, balance: '5' },
      { id: 12, account: WALLET, token: 3, balance: '2' }, { id: 13, account: WALLET, token: 4, balance: '9' },
      { id: 14, account: WALLET, token: 5, balance: '1' }, { id: 15, account: WALLET, token: 6, balance: '1000000' },
      { id: 16, account: OTHER, token: 1, balance: '0' }, { id: 17, account: OTHER, token: 2, balance: '3' },
    ];
  });
  afterEach(() => jest.restoreAllMocks());

  it('counts every copy in a contract, across wallets', async () => {
    expect(await service.count(rule({ contract: DOS }), [WALLET, OTHER, WALLET])).toBe(9n);
    expect(await service.matchingAssets(rule({ contract: DOS }), [WALLET], run())).toEqual(new Map([[`${DOS}:1`, 1n], [`${DOS}:2`, 5n]]));
  });
  it('narrows to token IDs and traits', async () => {
    expect(await service.count(rule({ contract: DOS, token_ids: ['1'] }), [WALLET])).toBe(1n);
    expect(await service.count(rule({ contract: DOS }, { trait_filter: { operator: 'AND', conditions: [{ key: 'hat', value: 'top' }] } }), [WALLET, OTHER])).toBe(8n);
    // A token with no attributes matches no trait.
    expect(await service.count(rule({ contract: HEN }, { trait_filter: { operator: 'AND', conditions: [{ key: 'Hat', value: 'Cap' }] } }), [WALLET])).toBe(0n);
  });
  it('counts what an artist minted, but not their .tez name, fungible tokens or other artists in a shared contract', async () => {
    expect(await service.matchingAssets(rule({ creator: ARTIST }), [WALLET], run()))
      .toEqual(new Map([[`${DOS}:1`, 1n], [`${DOS}:2`, 5n], [`${HEN}:855486`, 2n]]));
    expect(await service.count(rule({ creator: ARTIST, contract: HEN }), [WALLET])).toBe(2n);
    expect(await service.count(rule({ creator: OTHER }), [WALLET])).toBe(9n);
  });
  it('looks up a large artist catalog by contract and still matches only their tokens', async () => {
    for (let i = 0; i < 400; i++) tzkt.tokens.push({ id: 1000 + i, contract: HEN, tokenId: String(5000 + i), decimals: '0', minter: ARTIST });
    tzkt.balances.push({ id: 900, account: WALLET, token: 1001, balance: '4' });
    expect(await service.count(rule({ creator: ARTIST }), [WALLET])).toBe(1n + 5n + 2n + 4n);
    expect(tzkt.requests.some(path => path.includes('token.contract.in'))).toBe(true);
  });
  it('credits escrow listings to the seller, capped at what the marketplace holds', async () => {
    tzkt.listings[TEIA] = [
      { id: 1, active: true, value: { issuer: WALLET, fa2: HEN, objkt_id: '855486', objkt_amount: '3' } },
      { id: 2, active: true, value: { issuer: WALLET, fa2: HEN, objkt_id: '900000', objkt_amount: '0' } },
      { id: 3, active: true, value: { issuer: OTHER, fa2: HEN, objkt_id: '855486', objkt_amount: '7' } },
    ];
    tzkt.balances.push({ id: 50, account: TEIA, token: 3, balance: '2' });
    expect(await service.count(rule({ contract: HEN, token_ids: ['855486'] }), [WALLET])).toBe(2n + 2n);
    expect(await service.count(rule({ contract: DOS }), [WALLET])).toBe(6n);
  });
  it('reports unavailable, never zero, when TzKT is behind or returns rows it was not asked for', async () => {
    tzkt.head.synced = false;
    await expect(service.count(rule({ contract: DOS }), [WALLET])).rejects.toThrow('temporarily unavailable');
    tzkt.head = { ...tzkt.head, synced: true, timestamp: new Date(Date.now() - 60 * 60_000).toISOString() };
    await expect(service.count(rule({ contract: DOS }), [WALLET])).rejects.toThrow('temporarily unavailable');
    tzkt.head.timestamp = new Date().toISOString();
    tzkt.stray = [{ id: 99, account: OTHER, token: 1, balance: '1' }];
    await expect(service.count(rule({ contract: DOS }), [WALLET])).rejects.toThrow('temporarily unavailable');
  });
  it('checks page counts when holdings span pages', async () => {
    for (let i = 0; i < 1200; i++) {
      tzkt.tokens.push({ id: 10_000 + i, contract: DOS, tokenId: String(100 + i), minter: OTHER });
      tzkt.balances.push({ id: 20_000 + i, account: WALLET, token: 10_000 + i, balance: '1' });
    }
    expect(await service.count(rule({ contract: DOS }), [WALLET])).toBe(1206n);
    tzkt.countOffset = 1;
    await expect(service.count(rule({ contract: DOS }), [WALLET])).rejects.toThrow('temporarily unavailable');
  });
  it('makes no requests without a Tezos wallet', async () => {
    expect(await service.count(rule({ contract: DOS }), ['0x' + 'ab'.repeat(20)])).toBe(0n);
    expect(tzkt.requests).toEqual([]);
  });
  it('shares TzKT reads between rules in one run', async () => {
    const context = run();
    await service.count(rule({ contract: DOS }), [WALLET], context);
    const first = tzkt.requests.length;
    await service.count(rule({ contract: DOS }, { min_items: 3 }), [WALLET], context);
    expect(tzkt.requests.length).toBe(first);
  });

  describe('preparing rules', () => {
    it('names contracts and artists from TzKT', async () => {
      expect(await service.prepareRule({ contract: DOS })).toEqual({ asset_type: 'tezos_nft', chain_id: null, tezos_criteria: { contract: DOS }, collection_name: 'DOS Punks Recrunched' });
      expect((await service.prepareRule({ creator: ARTIST })).collection_name).toBe('artist.tez');
      expect((await service.prepareRule({ creator: ARTIST, contract: HEN })).collection_name).toBe('artist.tez in hic et nunc NFTs');
      expect((await service.prepareRule({ contract: DOS, token_ids: '1-2' }, 'My pick')).collection_name).toBe('My pick');
    });
    it('refuses missing contracts, non-token contracts, unknown token IDs and artists with no NFTs', async () => {
      await expect(service.prepareRule({ contract: 'KT1PWx2mnDueood7fEmfbBDKx1D9BAnnXitn' })).rejects.toThrow('was not found');
      tzkt.contracts.KT1PWx2mnDueood7fEmfbBDKx1D9BAnnXitn = { address: 'KT1PWx2mnDueood7fEmfbBDKx1D9BAnnXitn', tzips: ['fa1.2'] };
      await expect(service.prepareRule({ contract: 'KT1PWx2mnDueood7fEmfbBDKx1D9BAnnXitn' })).rejects.toThrow('FA2');
      await expect(service.prepareRule({ contract: DOS, token_ids: '500' })).rejects.toThrow('None of those token IDs');
      await expect(service.prepareRule({ creator: WALLET })).rejects.toThrow('hasn’t minted');
    });
  });

  it('is routed through asset ownership for Tezos wallets only', async () => {
    const ownership = new AssetOwnershipService(null as any, null as any, undefined, undefined, undefined, undefined, undefined, undefined, undefined, service);
    expect(await ownership.count(rule({ contract: DOS }), [WALLET, '0x' + 'ab'.repeat(20)])).toBe(6n);
  });
});

describe('Creating Tezos rules', () => {
  const services = (tezos?: any) => ({ data: {} as any, nfts: {} as any, tezos });
  afterEach(() => jest.restoreAllMocks());
  it('needs Tezos switched on', async () => {
    jest.replaceProperty(EnvironmentConfig, 'TEZOS_ENABLED', false);
    await expect(prepareRuleCriteria({ asset_type: 'tezos_nft', tezos_criteria: { contract: DOS } }, services({ prepareRule: jest.fn() }))).rejects.toThrow('Tezos is not enabled');
  });
  it('keeps traits and the minimum, and refuses EVM and other chains’ fields', async () => {
    jest.replaceProperty(EnvironmentConfig, 'TEZOS_ENABLED', true);
    const tezos = { prepareRule: jest.fn(async () => ({ asset_type: 'tezos_nft', chain_id: null, tezos_criteria: { contract: DOS }, collection_name: 'DOS' })) };
    const prepared = await prepareRuleCriteria({ asset_type: 'tezos_nft', tezos_criteria: { contract: DOS }, min_items: 3,
      trait_filter: { operator: 'AND', conditions: [{ key: 'Hat', value: 'Cap' }] } }, services(tezos));
    expect(prepared).toMatchObject({ slug: null, minItems: 3, assetFields: { asset_type: 'tezos_nft', tezos_criteria: { contract: DOS }, trait_filter: { operator: 'AND' } } });
    for (const extra of [{ contract_address: DOS }, { token_ids: '1' }, { network: 'tezos' }, { slug: 'dos' }, { min_balance: '1' }, { inscription_ids: 'x' }])
      await expect(prepareRuleCriteria({ asset_type: 'tezos_nft', tezos_criteria: { contract: DOS }, ...extra }, services(tezos))).rejects.toThrow();
    await expect(prepareRuleCriteria({ asset_type: 'nft', tezos_criteria: { contract: DOS }, contract_address: '0x' + 'ab'.repeat(20) }, services(tezos))).rejects.toThrow('Only Tezos rules');
  });
});

import { OrdinalWalletInventoryService } from '../src/services/ordinal-wallet-inventory.service';
import { OrdinalsOwnershipService } from '../src/services/ordinals-ownership.service';
import { EnvironmentConfig } from '../src/config/environment.config';
import { AssetOwnershipService } from '../src/services/asset-ownership.service';
import { VerificationEngine } from '../src/services/verification-engine.service';
import vectors from './fixtures/bip322-taproot.json';

const wallet = vectors.valid[0].address;
const other = vectors.valid[1].address;
const id = (n: number) => 'b'.repeat(64) + 'i' + n;
const run = (): any => ({ checks: new Map() });
const response = (data: unknown, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers });

describe('ordered Ordinals wallet ownership providers', () => {
  let service: OrdinalWalletInventoryService;
  let fetchMock: jest.SpiedFunction<typeof fetch>;
  let db: any;
  let requests: any;
  let xverse: jest.Mock;
  beforeEach(() => {
    jest.replaceProperty(EnvironmentConfig, 'ORDISCAN_API_KEY', 'ordiscan-mock');
    jest.replaceProperty(EnvironmentConfig, 'XVERSE_API_KEY', 'xverse-mock');
    jest.replaceProperty(EnvironmentConfig, 'ORDINALS_OWNERSHIP_PROVIDERS', 'ordiscan,subfrost,xverse');
    db = { reserveOrdinalProviderRequest: jest.fn().mockResolvedValue(true) };
    requests = { enqueue: jest.fn((provider, work, execute) => execute(0)), promote: jest.fn() };
    xverse = jest.fn().mockResolvedValue(new Map([[id(1), 113558765]]));
    fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
      if (String(url).includes('ordiscan')) return response({ data: [id(1), id(2)] });
      const method = JSON.parse(options!.body as string).method;
      return response({ jsonrpc: method === 'btc_getblockcount' ? '1.0' : '2.0', id: 1, result: method === 'ord_address' ? { inscriptions: [id(1)] } : 900000 });
    });
    service = new OrdinalWalletInventoryService(requests, db);
  });
  it('lets interactive verification bypass occupied background inventory slots',async()=>{
    jest.replaceProperty(EnvironmentConfig,'ORDINALS_OWNERSHIP_PROVIDERS','xverse');
    const releases:Array<()=>void>=[];
    xverse.mockImplementation(async(_wallet,work)=>{if(work.priority==='background')await new Promise<void>(done=>releases.push(done));return new Map([[id(1),123]]);});
    const jobs=Array.from({length:4},()=>service.inventory(wallet,{...run(),ordinalMode:'scheduled'},true,xverse));
    await new Promise(done=>setImmediate(done));expect(releases).toHaveLength(3);
    expect((await service.inventory(wallet,run(),true,xverse)).provider).toBe('xverse');
    expect(releases).toHaveLength(3); // Interactive work did not wait for any bulk slot.
    for(let i=0;i<4;i++){releases[i]();await new Promise(done=>setImmediate(done));}await Promise.all(jobs);
  });

  afterEach(() => jest.restoreAllMocks());

  it('resolves an inscription number through Ordiscan and rejects mismatched answers', async () => {
    fetchMock.mockResolvedValueOnce(response({ data: { inscription_id: id(1000), inscription_number: 1000 } }));
    expect(await service.inscriptionIdByNumber(1000, { priority: 'background' })).toBe(id(1000));
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://api.ordiscan.com/v1/inscription/1000');
    expect(db.reserveOrdinalProviderRequest).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValueOnce(response({ data: { inscription_id: id(1001), inscription_number: 1001 } }));
    await expect(service.inscriptionIdByNumber(1000, { priority: 'background' })).rejects.toThrow('unavailable');
    fetchMock.mockResolvedValueOnce(response({ data: { inscription_id: 'not-an-id', inscription_number: 1000 } }));
    await expect(service.inscriptionIdByNumber(1000, { priority: 'background' })).rejects.toThrow('unavailable');
    jest.replaceProperty(EnvironmentConfig, 'ORDISCAN_API_KEY', undefined);
    await expect(service.inscriptionIdByNumber(1000, { priority: 'background' })).rejects.toThrow('unavailable');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('reports whether a listing other than Xverse can answer now', async () => {
    expect(service.hasPublicListing(true)).toBe(true);
    jest.replaceProperty(EnvironmentConfig, 'ORDINALS_OWNERSHIP_PROVIDERS', 'subfrost,xverse');
    expect(service.hasPublicListing(false)).toBe(true);
    expect(service.hasPublicListing(true)).toBe(false); // Subfrost has no numbers.
    jest.replaceProperty(EnvironmentConfig, 'ORDINALS_OWNERSHIP_PROVIDERS', 'ordiscan,xverse');
    db.reserveOrdinalProviderRequest.mockResolvedValueOnce(false); // Monthly allowance used up.
    await expect(service.inscriptionIdByNumber(1000, { priority: 'background' })).rejects.toThrow('unavailable');
    expect(service.ordiscanReady()).toBe(false);
    expect(service.hasPublicListing(false)).toBe(false);
  });

  it('confirms an Ordiscan collection and lists only a wallet\'s IDs in it', async () => {
    fetchMock.mockResolvedValueOnce(response({ data: { slug: 'pizza-comrades', name: 'Pizza Comrades', item_count: 2222 } }));
    expect(await service.hasCollection('pizza-comrades', { priority: 'interactive' })).toBe(true);
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://api.ordiscan.com/v1/collection/pizza-comrades');
    fetchMock.mockResolvedValueOnce(response({ error: 'not found' }, 404));
    expect(await service.hasCollection('unknown', { priority: 'interactive' })).toBe(false);
    expect(service.ordiscanReady()).toBe(true);
    const item = (n: number, collection_slug: string | null) => ({ inscription_id: id(n), inscription_number: n, owner_address: wallet, collection_slug });
    fetchMock.mockResolvedValueOnce(response({ data: [item(1, 'pizza-comrades'), item(2, null), item(3, 'other')] }));
    expect([...await service.collectionIds(wallet, 'pizza-comrades', { priority: 'interactive' })]).toEqual([id(1)]);
    expect(String(fetchMock.mock.calls[2][0])).toBe(`https://api.ordiscan.com/v1/address/${wallet}/inscriptions?page=1`);
  });

  it('checks an inscription ID on Ordiscan, treating 404 as not found without a cooldown', async () => {
    fetchMock.mockResolvedValueOnce(response({ data: { inscription_id: id(7), inscription_number: 7 } }));
    expect(await service.inscriptionExists(id(7), { priority: 'interactive' })).toBe(true);
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://api.ordiscan.com/v1/inscription/${id(7)}`);
    fetchMock.mockResolvedValueOnce(response({ error: 'not found' }, 404));
    expect(await service.inscriptionExists(id(8), { priority: 'interactive' })).toBe(false);
    expect(service.ordiscanReady()).toBe(true);
    fetchMock.mockResolvedValueOnce(response({ data: { inscription_id: id(9) } }));
    await expect(service.inscriptionExists(id(8), { priority: 'interactive' })).rejects.toThrow('unavailable');
  });

  it('bounds background wallet inventories to three while allowing a larger member cohort',async()=>{
    jest.replaceProperty(EnvironmentConfig,'ORDINALS_OWNERSHIP_PROVIDERS','xverse');
    let active=0,max=0;const releases:Array<()=>void>=[];
    xverse.mockImplementation(async()=>{active++;max=Math.max(max,active);await new Promise<void>(done=>releases.push(()=>{active--;done();}));return new Map([[id(1),123]]);});
    const jobs=Array.from({length:12},()=>service.inventory(wallet,{...run(),ordinalMode:'scheduled'},true,xverse));
    await new Promise(done=>setImmediate(done));expect(releases).toHaveLength(3);
    for(let i=0;i<12;i++){releases[i]();await new Promise(done=>setImmediate(done));}
    expect(await Promise.all(jobs)).toHaveLength(12);expect(max).toBe(3);
  });


  it('uses Ordiscan first and shares one complete wallet inventory across rules', async () => {
    const context = run();
    const [first, second] = await Promise.all([service.inventory(wallet, context, false, xverse), service.inventory(wallet, context, false, xverse)]);
    expect(first).toBe(second);
    expect(first.ids.size).toBe(2);
    expect(first.provider).toBe('ordiscan');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db.reserveOrdinalProviderRequest).toHaveBeenCalledTimes(1);
    expect(xverse).not.toHaveBeenCalled();
  });

  it('accepts a validated empty wallet without calling more providers', async () => {
    fetchMock.mockResolvedValue(response({ data: [] }));
    expect((await service.inventory(wallet, run(), false, xverse)).ids.size).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(xverse).not.toHaveBeenCalled();
  });

  it('falls back on a 429 and honors the cooldown across independent verifications', async () => {
    fetchMock.mockResolvedValueOnce(response({}, 429, { 'retry-after': '300' }));
    expect((await service.inventory(wallet, run(), false, xverse)).provider).toBe('subfrost');
    expect((await service.inventory(wallet, run(), false, xverse)).provider).toBe('subfrost');
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('ordiscan'))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([, options]) => options?.body && JSON.parse(options.body as string).method === 'ord_blockheight')).toHaveLength(1);
  });

  it('does not send Ordiscan HTTP requests after the persistent allowance is exhausted', async () => {
    db.reserveOrdinalProviderRequest.mockResolvedValue(false);
    expect((await service.inventory(wallet, run(), false, xverse)).provider).toBe('subfrost');
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('ordiscan'))).toBe(false);
    await service.inventory(wallet, run(), false, xverse);
    expect(db.reserveOrdinalProviderRequest).toHaveBeenCalledTimes(1);
  });

  it.each(['malformed', 'duplicate', 'invalid ID', 'RPC error', 'redirect'])('falls back rather than treating %s as zero', async problem => {
    if (problem === 'malformed') fetchMock.mockResolvedValueOnce(response({ data: null }));
    if (problem === 'duplicate') fetchMock.mockResolvedValueOnce(response({ data: [id(1), id(1)] }));
    if (problem === 'invalid ID') fetchMock.mockResolvedValueOnce(response({ data: ['garbage'] }));
    if (problem === 'RPC error') fetchMock.mockResolvedValueOnce(response({ error: { code: -32000 } }));
    if (problem === 'redirect') fetchMock.mockRejectedValueOnce(new TypeError('redirect blocked'));
    expect((await service.inventory(wallet, run(), false, xverse)).provider).toBe('subfrost');
  });

  it('never contacts the retired Sandshrew domain, even when an old configuration lists it', async () => {
    jest.replaceProperty(EnvironmentConfig, 'ORDINALS_OWNERSHIP_PROVIDERS', 'ordiscan,subfrost,sandshrew,xverse');
    db.reserveOrdinalProviderRequest.mockResolvedValue(false);
    fetchMock.mockImplementation(async url => {
      if (String(url).includes('subfrost')) return response({}, 503);
      throw new Error(`unexpected request to ${url}`);
    });
    expect((await service.inventory(wallet, run(), false, xverse)).provider).toBe('xverse');
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('sandshrew'))).toBe(false);
    jest.replaceProperty(EnvironmentConfig, 'ORDINALS_OWNERSHIP_PROVIDERS', 'sandshrew');
    await expect(service.inventory(wallet, run(), false, xverse)).rejects.toThrow('Invalid ORDINALS_OWNERSHIP_PROVIDERS');
  });

  it.each(['behind', 'invalid height', 'invalid wallet result'])('skips an ord node with %s', async problem => {
    jest.replaceProperty(EnvironmentConfig, 'ORDINALS_OWNERSHIP_PROVIDERS', 'subfrost,xverse');
    fetchMock.mockImplementation(async (url, options) => {
      const method = JSON.parse(options!.body as string).method;
      const result = method === 'btc_getblockcount' ? 900000 : method === 'ord_blockheight'
        ? problem === 'behind' ? 899990 : problem === 'invalid height' ? '900000' : 900000
        : { inscriptions: null };
      return response({ jsonrpc: '2.0', id: 1, result });
    });
    expect((await service.inventory(wallet, run(), false, xverse)).provider).toBe('xverse');
  });

  it('uses Xverse after all earlier providers fail and never fabricates an empty inventory', async () => {
    fetchMock.mockResolvedValue(response({}, 503));
    expect((await service.inventory(wallet, run(), false, xverse)).provider).toBe('xverse');
    xverse.mockRejectedValue(new Error('unavailable'));
    await expect(service.inventory(wallet, run(), false, xverse)).rejects.toThrow('unavailable');
  });

  it('skips providers with missing keys', async () => {
    jest.replaceProperty(EnvironmentConfig, 'ORDISCAN_API_KEY', undefined);
    expect((await service.inventory(wallet, run(), false, xverse)).provider).toBe('subfrost');
    expect(db.reserveOrdinalProviderRequest).not.toHaveBeenCalled();
  });

  it('reads every numbered wallet page, checking the owner and sharing results with ID rules', async () => {
    const context = { ...run(), ordinalNeedsNumbers: true };
    fetchMock.mockImplementation(async url => response({ data: String(url).endsWith('page=1')
      ? Array.from({ length: 100 }, (_, i) => ({ inscription_id: id(i), inscription_number: i, owner_address: wallet }))
      : [{ inscription_id: id(100), inscription_number: -1, owner_address: wallet }] }));
    const inventory = await service.inventory(wallet, context, false, xverse);
    expect(inventory.numbers!.size).toBe(101);
    expect(inventory.numbers!.get(id(100))).toBe(-1);
    expect(await service.inventory(wallet, context, true, xverse)).toBe(inventory);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shares a successful numbered lookup across concurrent ID and number checks without extra requests', async () => {
    const context = { ...run(), ordinalNeedsNumbers: true };
    fetchMock.mockResolvedValue(response({ data: [{ inscription_id: id(1), inscription_number: 1, owner_address: wallet }] }));
    const inventories = await Promise.all([
      service.inventory(wallet, context, false, xverse),
      service.inventory(wallet, context, true, xverse),
      service.inventory(wallet, context, false, xverse),
    ]);
    expect(inventories.every(inventory => inventory === inventories[0])).toBe(true);
    expect(inventories[0].numbers!.get(id(1))).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(xverse).not.toHaveBeenCalled();
  });

  it.each(['subfrost'])('rescues ID checks through %s after numbered providers fail', async provider => {
    db.reserveOrdinalProviderRequest.mockResolvedValue(false);
    xverse.mockRejectedValue(new Error('numbered lookup unavailable'));
    const context = { ...run(), ordinalNeedsNumbers: true };
    const checks = await Promise.allSettled([
      service.inventory(wallet, context, false, xverse),
      service.inventory(wallet, context, true, xverse),
      service.inventory(wallet, context, false, xverse),
    ]);
    expect(checks[1].status).toBe('rejected');
    expect(checks[0].status).toBe('fulfilled');
    expect(checks[2]).toEqual(checks[0]);
    const inventory = await service.inventory(wallet, context, false, xverse);
    expect(inventory.provider).toBe(provider);
    expect([...inventory.ids]).toEqual([id(1)]);
    expect(inventory.numbers).toBeUndefined();
    const requestsBefore = fetchMock.mock.calls.length;
    await expect(service.inventory(wallet, context, true, xverse)).rejects.toThrow('unavailable');
    expect(fetchMock).toHaveBeenCalledTimes(requestsBefore);
    expect(xverse).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.filter(([, options]) => options?.body
      && JSON.parse(options.body as string).method === 'ord_address')).toHaveLength(1);
  });

  it('rescues an ID check after a previously failed numbered check in a scheduled run', async () => {
    db.reserveOrdinalProviderRequest.mockResolvedValue(false);
    xverse.mockRejectedValue(new Error('numbered lookup unavailable'));
    const context = { ...run(), ordinalMode: 'scheduled' };
    await expect(service.inventory(wallet, context, true, xverse)).rejects.toThrow('unavailable');
    expect((await service.inventory(wallet, context, false, xverse)).provider).toBe('subfrost');
    expect(xverse).toHaveBeenCalledTimes(1);
  });

  it('keeps both capabilities unavailable when every provider fails and shares the failed ID rescue', async () => {
    fetchMock.mockResolvedValue(response({}, 503));
    xverse.mockRejectedValue(new Error('numbered lookup unavailable'));
    const context = { ...run(), ordinalNeedsNumbers: true };
    const checks = await Promise.allSettled([
      service.inventory(wallet, context, false, xverse),
      service.inventory(wallet, context, true, xverse),
    ]);
    expect(checks.map(check => check.status)).toEqual(['rejected', 'rejected']);
    const requestsBefore = fetchMock.mock.calls.length;
    await expect(service.inventory(wallet, context, false, xverse)).rejects.toThrow('unavailable');
    expect(fetchMock).toHaveBeenCalledTimes(requestsBefore);
    expect(xverse).toHaveBeenCalledTimes(1);
  });

  it('discards partial numbered pages before accepting a complete empty ID inventory', async () => {
    xverse.mockRejectedValue(new Error('numbered lookup unavailable'));
    const healthy = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((url, options) => {
      if (String(url).includes('ordiscan')) return Promise.resolve(String(url).endsWith('page=1')
        ? response({ data: Array.from({ length: 100 }, (_, i) => ({ inscription_id: id(i), inscription_number: i, owner_address: wallet })) })
        : response({}, 503));
      if (JSON.parse(options!.body as string).method === 'ord_address') {
        return Promise.resolve(response({ jsonrpc: '2.0', id: 1, result: { inscriptions: [] } }));
      }
      return healthy!(url, options);
    });
    const context = { ...run(), ordinalNeedsNumbers: true };
    const inventory = await service.inventory(wallet, context, false, xverse);
    expect(inventory.provider).toBe('subfrost');
    expect(inventory.ids.size).toBe(0);
    expect(inventory.numbers).toBeUndefined();
    await expect(service.inventory(wallet, context, true, xverse)).rejects.toThrow('unavailable');
  });

  it.each(['interactive', 'scheduled'])('verifies collection, trait, and exact-ID rules while number rules stay unavailable (%s)', async mode => {
    jest.replaceProperty(EnvironmentConfig, 'ORDINALS_PROVIDER', 'ordnet');
    db.reserveOrdinalProviderRequest.mockResolvedValue(false);
    xverse.mockRejectedValue(new Error('numbered lookup unavailable'));
    const catalog = { snapshot: jest.fn().mockResolvedValue({
      slug: 'test', fetched_at: new Date().toISOString(),
      items: new Map([[id(1), { owner: null, traits: [{ type: 'Crown', value: 'Gold' }] }]]),
    }) };
    const ordinal = new OrdinalsOwnershipService({} as any, db, requests, catalog as any, service);
    jest.spyOn(ordinal as any, 'readInventory').mockImplementation(xverse);
    const rule = (ruleId: number, roleId: string, extra = {}) => ({
      id: ruleId, server_id: 'server', channel_id: 'channel', role_id: roleId,
      asset_type: 'ordinal', slug: 'test', min_items: 1, attribute_key: 'ALL', attribute_value: 'ALL', ...extra,
    } as any);
    const rules = [
      rule(4, 'numbers', { slug: null, inscription_criteria: { kind: 'numbers', ranges: [[1, 10]] } }),
      rule(1, 'collection'),
      rule(2, 'trait', { attribute_key: 'Crown', attribute_value: 'Gold' }),
      rule(3, 'ids', { slug: null, inscription_criteria: { kind: 'ids', ids: [id(1)] } }),
    ];
    const ownership = new AssetOwnershipService(undefined as any, undefined as any, ordinal);
    const engine = new VerificationEngine({} as any, ownership,
      { getUserAddresses: async () => [wallet] } as any,
      { allowedAddresses: async (_server, addresses) => addresses } as any);
    const context = { ...run(), ...(mode === 'scheduled' ? { ordinalMode: 'scheduled' } : {}) };
    const result = await engine.verifyUserBulk('member', rules.map(rule => rule.id), wallet, rules, context);
    expect(result.validRules.map(rule => rule.role_id)).toEqual(['collection', 'trait', 'ids']);
    expect(result.results.find(check => check.ruleId === 4)).toEqual(expect.objectContaining({
      isValid: false, status: 'unavailable',
    }));
    for (const eligible of rules.slice(1)) {
      expect(result.matchingAssetCounts.get(String(eligible.id))).toBe(1);
      expect([...await ordinal.matchingAssets(eligible, [wallet], context)]).toEqual([[id(1), 1n]]);
    }
    await expect(ordinal.matchingAssets(rules[0], [wallet], context)).rejects.toThrow('unavailable');
    expect(xverse).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.filter(([, options]) => options?.body
      && JSON.parse(options.body as string).method === 'ord_address')).toHaveLength(1);
  });

  it.each(['wrong owner', 'missing number', 'duplicate number', 'duplicate ID', 'partial failure'])('rejects %s in a numbered inventory and goes to Xverse', async problem => {
    const items = [{ inscription_id: id(1), inscription_number: 1, owner_address: wallet },
      { inscription_id: id(2), inscription_number: 2, owner_address: wallet }];
    if (problem === 'wrong owner') items[0].owner_address = other;
    if (problem === 'missing number') delete (items[0] as any).inscription_number;
    if (problem === 'duplicate number') items[1].inscription_number = 1;
    if (problem === 'duplicate ID') items[1].inscription_id = id(1);
    if (problem === 'partial failure') {
      fetchMock.mockResolvedValueOnce(response({ data: Array.from({ length: 100 }, (_, i) => ({ inscription_id: id(i), inscription_number: i, owner_address: wallet })) }))
        .mockResolvedValueOnce(response({}, 500));
    } else fetchMock.mockResolvedValue(response({ data: items }));
    const inventory = await service.inventory(wallet, run(), true, xverse);
    expect(inventory.provider).toBe('xverse');
    expect(fetchMock.mock.calls.every(([url]) => String(url).includes('ordiscan'))).toBe(true);
  });

  it('routes number ranges to Xverse when earlier providers cannot return numbers', async () => {
    jest.replaceProperty(EnvironmentConfig, 'ORDINALS_OWNERSHIP_PROVIDERS', 'subfrost,xverse');
    const context = run();
    const ordinal = new OrdinalsOwnershipService(undefined, undefined, requests, undefined, service);
    jest.spyOn(ordinal as any, 'readInventory').mockResolvedValue(new Map([[id(1), 97305462], [id(2), 97308505]]));
    const rule: any = { id: 1, asset_type: 'ordinal', slug: null, attribute_key: 'ALL', attribute_value: 'ALL',
      inscription_criteria: { kind: 'numbers', ranges: [[97305462, 97305462], [97308505, 97308527]] } };
    expect(await ordinal.count(rule, [wallet], context)).toBe(2n);
    expect(await ordinal.count({ ...rule, id: 2, min_items: 2 }, [wallet], context)).toBe(2n);
    expect((ordinal as any).readInventory).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not force another scheduled wallet onto numbered inventory after checking a numeric rule', async () => {
    jest.replaceProperty(EnvironmentConfig, 'ORDINALS_OWNERSHIP_PROVIDERS', 'subfrost,xverse');
    const context = { ...run(), ordinalMode: 'scheduled' };
    expect((await service.inventory(wallet, context, true, xverse)).provider).toBe('xverse');
    expect((await service.inventory(other, context, false, xverse)).provider).toBe('subfrost');
    expect(xverse).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid provider order instead of silently choosing a paid default', async () => {
    jest.replaceProperty(EnvironmentConfig, 'ORDINALS_OWNERSHIP_PROVIDERS', 'invalid,xverse');
    await expect(service.inventory(wallet, run(), false, xverse)).rejects.toThrow('configuration');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(xverse).not.toHaveBeenCalled();
  });
});

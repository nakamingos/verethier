import { EnvironmentConfig } from '../src/config/environment.config';
import { OrdinalNumberIndexService } from '../src/services/ordinal-number-index.service';
import { OrdinalsOwnershipService } from '../src/services/ordinals-ownership.service';
import { ordiscanCallKind } from '../src/services/utils/provider-usage.util';
import vectors from './fixtures/bip322-taproot.json';

const wallet = vectors.valid[0].address;
const other = vectors.valid[1].address;
const id = (n: number) => 'c'.repeat(64) + 'i' + n;
const numbers = (ranges: Array<[number, number]>, extra = {}) => ({ kind: 'numbers' as const, ranges, ...extra });

const flush = () => new Promise(resolve => setImmediate(resolve));

function database(initial: Array<[number, string]> = []) {
  const rows = new Map(initial);
  return {
    rows,
    getOrdinalInscriptionIds: jest.fn(async (wanted: number[]) => new Map(wanted.filter(n => rows.has(n)).map(n => [n, rows.get(n)!] as [number, string]))),
    saveOrdinalInscriptionIds: jest.fn(async (pairs: Map<number, string>) => { for (const [n, value] of pairs) rows.set(n, value); }),
    getOrdinalCatalogRules: jest.fn(async () => [] as any[]),
  };
}

describe('Ordinals inscription number index', () => {
  afterEach(() => jest.restoreAllMocks());

  it('applies only to small selections without an ord.net collection', () => {
    const index = new OrdinalNumberIndexService();
    expect(index.numbers(numbers([[5, 7], [10, 10]]))).toEqual([5, 6, 7, 10]);
    expect(index.numbers(numbers([[1, 101]]))).toBeNull();
    expect(index.numbers(numbers([[1, 2]], { collection_slug: 'pizza' }))).toBeNull();
    expect(index.numbers({ kind: 'ids', ids: [id(1)] })).toBeNull();
    expect(index.numbers(null)).toBeNull();
  });

  it('returns sorted IDs only once every number is known, and does not re-read misses at once', async () => {
    const db = database([[1, id(1)], [3, id(3)]]);
    const index = new OrdinalNumberIndexService(db as any);
    expect(await index.ids(numbers([[1, 3]]))).toBeNull();
    expect(await index.ids(numbers([[1, 3]]))).toBeNull();
    // Number 2 missed and was cached; the known numbers stayed in memory.
    expect(db.getOrdinalInscriptionIds).toHaveBeenCalledTimes(1);
    expect(await index.ids(numbers([[1, 1], [3, 3]]))).toEqual([id(1), id(3)]);
    expect(db.getOrdinalInscriptionIds).toHaveBeenCalledTimes(1);
  });

  it('falls back when the table cannot be read or pairs are inconsistent', async () => {
    const db = database();
    db.getOrdinalInscriptionIds.mockRejectedValueOnce(new Error('down'));
    const index = new OrdinalNumberIndexService(db as any);
    expect(await index.ids(numbers([[1, 1]]))).toBeNull();
    db.rows.set(1, id(9)).set(2, id(9));
    expect(await index.ids(numbers([[1, 2]]))).toBeNull();
  });

  it('learns only unknown pairs inside the selection from a numbered listing', async () => {
    const db = database();
    const index = new OrdinalNumberIndexService(db as any);
    index.learn(numbers([[10, 12]]), new Map([[id(10), 10], [id(11), 11], [id(50), 50]]));
    await flush();
    expect([...db.rows]).toEqual([[10, id(10)], [11, id(11)]]);
    index.learn(numbers([[1, 500]]), new Map([[id(10), 10]]));
    index.learn(numbers([[10, 12]], { collection_slug: 'pizza' }), new Map([[id(12), 12]]));
    await flush();
    expect(db.saveOrdinalInscriptionIds).toHaveBeenCalledTimes(1);
  });

  it('resolves unknown numbers through Ordiscan and keeps what it found before a failure', async () => {
    const db = database([[1, id(1)]]);
    const lookup = jest.fn(async (n: number) => {
      if (n === 4) throw new Error('allowance used');
      return id(n);
    });
    const index = new OrdinalNumberIndexService(db as any, { inscriptionIdByNumber: lookup } as any);
    expect(await index.resolve(numbers([[1, 5]]), { priority: 'background' })).toBe(2);
    expect(lookup.mock.calls.map(([n]) => n)).toEqual([2, 3, 4]);
    expect([...db.rows.keys()].sort()).toEqual([1, 2, 3]);
  });

  it('backfills saved rules within its hourly limit and stops when Ordiscan is unavailable', async () => {
    const db = database();
    db.getOrdinalCatalogRules.mockResolvedValue([
      { slug: null, inscription_criteria: numbers([[1, 40]]) },
      { slug: null, inscription_criteria: numbers([[100, 100]], { collection_slug: 'pizza' }) },
      { slug: 'pizza', inscription_criteria: null },
      { slug: null, inscription_criteria: numbers([[200, 239]]) },
      { slug: null, inscription_criteria: numbers([[300, 310]]) },
    ]);
    const lookup = jest.fn(async (n: number) => id(n));
    const index = new OrdinalNumberIndexService(db as any, { inscriptionIdByNumber: lookup } as any);
    await index.backfill();
    expect(lookup).toHaveBeenCalledTimes(60);
    expect(db.rows.has(100)).toBe(false);
    await index.backfill();
    expect(lookup).toHaveBeenCalledTimes(91);
    expect(await index.ids(numbers([[300, 310]]))).toHaveLength(11);

    lookup.mockClear();
    lookup.mockRejectedValue(new Error('allowance used'));
    db.getOrdinalCatalogRules.mockResolvedValue([
      { slug: null, inscription_criteria: numbers([[400, 401]]) },
      { slug: null, inscription_criteria: numbers([[500, 501]]) },
    ]);
    await index.backfill();
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('labels Ordiscan number lookups in the usage log', () => {
    expect(ordiscanCallKind('https://api.ordiscan.com/v1/inscription/1000')).toBe('number-lookup');
    expect(ordiscanCallKind('https://api.ordiscan.com/v1/inscription/' + id(1))).toBe('id-lookup');
    expect(ordiscanCallKind('https://api.ordiscan.com/v1/collection/pizza-comrades')).toBe('collection-lookup');
    expect(ordiscanCallKind('https://api.ordiscan.com/v1/address/bc1x/inscription-ids')).toBe('wallet-ids');
  });
});

describe('Ordinals checks with indexed numbers', () => {
  const rule = (criteria: any, ruleId = 1) => ({ id: ruleId, server_id: 'guild', channel_id: 'channel', role_id: 'role',
    asset_type: 'ordinal', slug: null, chain_id: null, min_items: 1, attribute_key: 'ALL', attribute_value: 'ALL',
    inscription_criteria: criteria } as any);

  function setup(known: Array<[number, string]>, listing = false) {
    jest.replaceProperty(EnvironmentConfig, 'XVERSE_API_KEY', 'test-key');
    const db = database(known);
    const index = new OrdinalNumberIndexService(db as any);
    const inventories = {
      // Ordiscan (or Subfrost) listings answer first; false models Ordiscan being unavailable.
      hasPublicListing: jest.fn(() => listing),
      ordiscanReady: jest.fn(() => true),
      inscriptionExists: jest.fn(async () => true),
      inventory: jest.fn(async () => ({ ids: new Set([id(1), id(2)]), numbers: new Map([[id(1), 1], [id(2), 2]]), provider: 'xverse' })),
    };
    const service = new OrdinalsOwnershipService(undefined, undefined, undefined, undefined, inventories as any, index);
    const request = jest.spyOn(service as any, 'request').mockImplementation(async (path: string) => {
      const ids = new URLSearchParams(path.split('?')[1]).get('inscriptionIds')!.split(',');
      return ids.map(value => ({ id: value, currentAddress: value === id(3) ? other : wallet }));
    });
    return { db, service, inventories, request };
  }

  afterEach(() => jest.restoreAllMocks());

  it('checks an indexed number rule with one shared batch instead of listing wallets', async () => {
    const { service, inventories, request } = setup([[1, id(1)], [2, id(2)], [3, id(3)]]);
    const context: any = { checks: new Map() };
    const indexed = rule(numbers([[1, 3]]));
    expect(await service.count(indexed, [wallet], context)).toBe(2n);
    expect(service.checkDetails(indexed, [wallet], context)).toEqual({ provider: 'xverse', source: 'id-batch' });
    expect([...await service.matchingAssets(indexed, [wallet], context)]).toEqual([[id(1), 1n], [id(2), 1n]]);
    // A second rule over the same inscriptions reuses the batch from this check.
    expect(await service.count(rule(numbers([[2, 3]]), 2), [wallet], context)).toBe(1n);
    expect(request).toHaveBeenCalledTimes(1);
    expect(inventories.inventory).not.toHaveBeenCalled();
  });

  it('lists wallets when the batch fails and pauses the batch for a while', async () => {
    const { service, inventories, request } = setup([[1, id(1)], [2, id(2)], [3, id(3)]]);
    request.mockRejectedValue(new Error('Xverse is out of credits'));
    const indexed = rule(numbers([[1, 3]]));
    expect(await service.count(indexed, [wallet], { checks: new Map() } as any)).toBe(2n);
    expect([...await service.matchingAssets(indexed, [wallet], { checks: new Map() } as any)]).toEqual([[id(1), 1n], [id(2), 1n]]);
    expect(await service.count(rule({ kind: 'ids', ids: [id(1), id(3)] }), [wallet], { checks: new Map() } as any)).toBe(1n);
    expect(request).toHaveBeenCalledTimes(1);
    expect(inventories.inventory).toHaveBeenCalledTimes(3);
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 15 * 60 * 1000 + 1);
    request.mockClear();
    await service.count(indexed, [wallet], { checks: new Map() } as any);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('validates saved ID rules on Ordiscan first and falls back to the Xverse batch', async () => {
    const { service, inventories, request } = setup([]);
    await service.prepareInscriptionRule(`${id(1)},${id(3)}`, null, 1);
    expect(inventories.inscriptionExists).toHaveBeenCalledTimes(2);
    expect(request).not.toHaveBeenCalled();
    inventories.inscriptionExists.mockResolvedValueOnce(false);
    await expect(service.prepareInscriptionRule(id(4), null, 1)).rejects.toThrow(`Inscription ${id(4)} was not found.`);
    inventories.inscriptionExists.mockRejectedValueOnce(new Error('Ordiscan is down'));
    await service.prepareInscriptionRule(id(5), null, 1);
    expect(request).toHaveBeenCalledTimes(1);
    // Unscoped ID rules stop at 125 IDs so one save cannot drain the Ordiscan allowance.
    inventories.inscriptionExists.mockClear();
    await service.prepareInscriptionRule(Array.from({ length: 125 }, (_, n) => id(100 + n)).join(','), null, 1);
    expect(inventories.inscriptionExists).toHaveBeenCalledTimes(125);
    inventories.inscriptionExists.mockClear();
    await expect(service.prepareInscriptionRule(Array.from({ length: 126 }, (_, n) => id(300 + n)).join(','), null, 1))
      .rejects.toThrow('Enter at most 125 inscription IDs, or add an ord.net collection for a longer list.');
    expect(inventories.inscriptionExists).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('finds collection holdings on Ordiscan before Xverse when ord.net and the catalog are down', async () => {
    jest.replaceProperty(EnvironmentConfig, 'XVERSE_API_KEY', 'test-key');
    const inventories = {
      ordiscanReady: jest.fn(() => true),
      hasCollection: jest.fn(async () => true),
      collectionIds: jest.fn(async () => new Set([id(1)])),
    };
    const ordnet = { snapshot: jest.fn().mockRejectedValue(new Error('ord.net down')) };
    const catalog = { snapshot: jest.fn().mockRejectedValue(new Error('catalog down')) };
    const service = new OrdinalsOwnershipService(ordnet as any, undefined, undefined, catalog as any, inventories as any);
    jest.spyOn(service as any, 'readRule').mockResolvedValue(1n);
    const request = jest.spyOn(service as any, 'request').mockResolvedValue({});
    const collection = { asset_type: 'ordinal', slug: 'pizza-comrades', min_items: 1 } as any;
    expect([...await service.matchingAssets(collection, [wallet], { checks: new Map() } as any)]).toEqual([[id(1), 1n]]);
    expect(inventories.collectionIds).toHaveBeenCalledWith(wallet, 'pizza-comrades', expect.anything());
    expect(request).not.toHaveBeenCalled();
    // Ordiscan does not know the slug: Xverse confirms the collection and lists the wallet.
    inventories.hasCollection.mockResolvedValueOnce(false);
    const xverse = jest.spyOn(service as any, 'walletIds').mockResolvedValue(new Set([id(2)]));
    request.mockResolvedValue({ id: 'pizza-comrades', name: 'Pizza Comrades' });
    expect([...await service.matchingAssets(collection, [wallet], { checks: new Map() } as any)]).toEqual([[id(2), 1n]]);
    expect(xverse).toHaveBeenCalledTimes(1);
  });

  it('lists wallets while numbers are unknown and learns the pairs it sees', async () => {
    const { db, service, inventories, request } = setup([[1, id(1)]]);
    expect(await service.count(rule(numbers([[1, 2]])), [wallet], { checks: new Map() } as any)).toBe(2n);
    expect(inventories.inventory).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
    await flush();
    expect(db.rows.get(2)).toBe(id(2));
    expect(await service.count(rule(numbers([[1, 2]])), [wallet], { checks: new Map() } as any)).toBe(2n);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('checks small explicit ID rules by batch only while Ordiscan listings are unavailable', async () => {
    const ids = rule({ kind: 'ids', ids: [id(1), id(3)] });
    const batch = setup([]);
    expect(await batch.service.count(ids, [wallet], { checks: new Map() } as any)).toBe(1n);
    expect(batch.inventories.inventory).not.toHaveBeenCalled();
    jest.restoreAllMocks();
    const listing = setup([], true);
    expect(await listing.service.count(ids, [wallet], { checks: new Map() } as any)).toBe(1n);
    expect(listing.request).not.toHaveBeenCalled();
  });

  it('starts learning a new number rule in the background when it is saved', async () => {
    jest.replaceProperty(EnvironmentConfig, 'XVERSE_API_KEY', 'test-key');
    const resolve = jest.fn().mockResolvedValue(0);
    const service = new OrdinalsOwnershipService(undefined, undefined, undefined, undefined, undefined, { resolve } as any);
    await service.prepareInscriptionRule(null, '5-7', 1);
    expect(resolve).toHaveBeenCalledWith({ kind: 'numbers', ranges: [[5, 7]] }, { priority: 'background' });
  });
});

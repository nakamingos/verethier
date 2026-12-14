import { FlooredEthscriptionsClient } from '../src/services/floored-ethscriptions.client';
import { IncompleteEthscriptionInventoryError } from '../src/utils/ethscription-traits.util';
import { Logger } from '@nestjs/common';
import { EthscriptionDataUnavailableError } from '../src/utils/ethscription-data-error.util';
import { IncompleteEthscriptionTraitsError } from '../src/utils/ethscription-traits.util';
const mockSupabase = {
  from: jest.fn(),
};

jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => mockSupabase),
}));

import { DataService } from '../src/services/data.service';
import { SEED_MARKET_CONTRACTS } from '../src/services/ethscription-markets';

type QueryRecorder = {
  table?: string;
  select?: string;
  or?: string;
  eq?: Array<[string, unknown]>;
  in?: [string, unknown[]];
  range?: [number, number];
};

type QueuedQuery = {
  builder: any;
  recorder: QueryRecorder;
};

describe('DataService', () => {
  let service: DataService;
  let queuedQueries: QueuedQuery[];

  const queueQuery = (result: { data: any; error: any }): QueryRecorder => {
    const recorder: QueryRecorder = {};
    const builder: any = {
      select: jest.fn((value: string) => {
        recorder.select = value;
        return builder;
      }),
      or: jest.fn((value: string) => {
        recorder.or = value;
        return builder;
      }),
      eq: jest.fn((field: string, value: unknown) => {
        recorder.eq ||= [];
        recorder.eq.push([field, value]);
        return builder;
      }),
      in: jest.fn((field: string, value: unknown[]) => {
        recorder.in = [field, value];
        return builder;
      }),
      range: jest.fn((start: number, end: number) => {
        recorder.range = [start, end];
        return builder;
      }),
      order: jest.fn(() => builder),
      limit: jest.fn(() => builder),
      then: (onFulfilled: (value: { data: any; error: any }) => unknown, onRejected?: (reason: any) => unknown) =>
        Promise.resolve(result).then(onFulfilled, onRejected),
      catch: (onRejected: (reason: any) => unknown) =>
        Promise.resolve(result).catch(onRejected),
      finally: (onFinally: () => void) =>
        Promise.resolve(result).finally(onFinally),
    };

    queuedQueries.push({ builder, recorder });
    return recorder;
  };

  const queueInventory = (result: { data: any[]; error: any }, traits = true): QueryRecorder => {
    const direct = queueQuery({ data: result.data.map(({attributes_new, ...row}) => row), error: result.error });
    queueQuery({ data: [], error: null });
    return traits ? queueQuery(result) : direct;
  };

  it('does not execute an ownership query for a multi-collection rule', async () => {
    await expect(service.matchingAssetIdsWithCriteria('0x123', 'one,two')).rejects.toThrow('one collection per rule');
    expect(mockSupabase.from).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    queuedQueries = [];
    mockSupabase.from.mockImplementation((table: string) => {
      const next = queuedQueries.shift();
      if (!next) {
        throw new Error(`Unexpected query for table ${table}`);
      }

      next.recorder.table = table;
      return next.builder;
    });

    service = new DataService();
  });

  const listedOnFloored = () =>
    jest.spyOn(DataService.prototype as any, 'flooredListsCollection').mockResolvedValue(true);

  afterEach(() => {
    expect(queuedQueries).toHaveLength(0);
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('counts all matching items even when their trait key capitalization differs', async () => {
    queueInventory({data: [
      {hashId: '1', slug: 'pizza-comrades', attributes_new: {values: {EyeColor: 'Gold Crown'}}},
      {hashId: '2', slug: 'pizza-comrades', attributes_new: {values: {EYECOLOR: 'GOLD CROWN'}}},
      {hashId: '3', slug: 'pizza-comrades', attributes_new: {values: {eyecolor: 'Silver Crown'}}},
    ], error: null});
    expect(await service.checkAssetOwnershipWithCriteria('0x123', 'pizza-comrades', 'eyecolor', 'gold crown', 1)).toBe(2);
  });
  it('evaluates AND/OR per asset, deduplicates OR and shares inventory across predicates', async () => {
    queueInventory({data:[
      {hashId:'A',slug:'comrades',attributes_new:{values:{Background:'Blue',Hat:'Crown'}}},
      {hashId:'B',slug:'comrades',attributes_new:{values:{Background:'Blue'}}},
      {hashId:'C',slug:'comrades',attributes_new:{values:{Hat:'Crown'}}},
    ],error:null});
    const context={checks:new Map()};
    const conditions=[{key:'Background',value:'Blue'},{key:'Hat',value:'Crown'}];
    expect(await service.matchingAssetIdsWithCriteria('wallet','comrades','ALL','ALL',1,context,{operator:'AND',conditions})).toEqual(['a']);
    expect(await service.matchingAssetIdsWithCriteria('wallet','comrades','ALL','ALL',1,context,{operator:'OR',conditions})).toEqual(['a','b','c']);
    expect(mockSupabase.from).toHaveBeenCalledTimes(3);
  });
  it('accepts real collection list shapes without aborting unrelated trait checks or double counting an OR match', async () => {
    queueInventory({data:[
      {hashId:'A',slug:'call-data-comrades',attributes_new:{values:{Type:'Purr People',Affiliation:['Gold Bearer','Pirate']}}},
      {hashId:'B',slug:'call-data-comrades',attributes_new:{values:{Type:'Pork People',Mouth:['Pipe','Smile']}}},
    ],error:null});
    const context={checks:new Map()};
    expect(await service.matchingAssetIdsWithCriteria('wallet','call-data-comrades','ALL','ALL',1,context,{operator:'OR',conditions:[{key:'Type',value:'Purr People'},{key:'Type',value:'Pork People'}]})).toEqual(['a','b']);
    expect(await service.matchingAssetIdsWithCriteria('wallet','call-data-comrades','ALL','ALL',1,context,{operator:'OR',conditions:[{key:'Affiliation',value:'Gold Bearer'},{key:'Affiliation',value:'Pirate'}]})).toEqual(['a']);
    expect(mockSupabase.from).toHaveBeenCalledTimes(3);
  });
  it('keeps distinct proven matches as a lower bound when other metadata is missing', async () => {
    queueInventory({data:[
      {hashId:'A',slug:'comrades',attributes_new:{values:{Type:'Purr People'}}},
      {hashId:'A',slug:'comrades',attributes_new:{values:{Type:'Purr People'}}},
      {hashId:'B',slug:'comrades',attributes_new:null},
    ],error:null});
    try {
      await service.matchingAssetIdsWithCriteria('wallet','comrades','ALL','ALL',1,undefined,{operator:'AND',conditions:[{key:'Type',value:'Purr People'}]});
      throw new Error('Expected incomplete evidence');
    } catch(error) {
      expect(error).toBeInstanceOf(IncompleteEthscriptionTraitsError);
      expect(error.matchingAssets).toEqual(new Map([['a',1n]]));expect(error.unknownItems).toBe(1);
    }
  });
  it('preserves uncertainty when multi-trait metadata is missing', async () => {
    queueInventory({data:[{hashId:'A',slug:'comrades',attributes_new:null}],error:null});
    await expect(service.matchingAssetIdsWithCriteria('wallet','comrades','ALL','ALL',1,undefined,{operator:'AND',conditions:[{key:'Hat',value:'Crown'},{key:'Background',value:'Blue'}]})).rejects.toThrow('unavailable');
  });
  it('offers values from arbitrary mixed-case keys without changing their spelling', async () => {
    queueQuery({data: [{values: {EyeColor: 'Gold Crown'}}, {values: {eYeCoLoR: 'Silver Crown'}}], error: null});
    expect(await service.getAllAttributeValues('eyecolor', 'pizza-comrades')).toEqual(['Gold Crown', 'Silver Crown']);
  });

  it('filters by attribute key when the rule is category-only', async () => {
    const query = queueInventory({
      data: [
        {
          hashId: '1',
          slug: 'test-collection',
          attributes_new: { values: { Head: 'Halo' } },
        },
        {
          hashId: '2',
          slug: 'test-collection',
          attributes_new: { values: { Type: 'Alien' } },
        },
      ],
      error: null,
    });

    const result = await service.checkAssetOwnershipWithCriteria(
      '0xabc123',
      'test-collection',
      'Head',
      'ALL',
      1
    );

    expect(result).toBe(1);
    expect(query.table).toBe('ethscriptions');
    expect(query.select).toContain('attributes_new:attributes(values)');
  });

  it('shares one fresh inventory across parallel rules, stacked wallets, and later recommendations', async () => {
    const context = { checks: new Map() };
    const query = queueInventory({ data: [
      { hashId: '0xA', slug: 'one', attributes_new: { values: { Crown: 'Gold' } } },
      { hashId: '0xB', slug: 'one', attributes_new: null },
      { hashId: '0xC', slug: 'two', attributes_new: { values: { Crown: 'Silver' } } },
    ], error: null });
    expect(await Promise.all([
      service.checkAssetOwnershipWithCriteria(['0xABC', '0xDEF'], 'one', 'ALL', 'ALL', 1, context),
      service.checkAssetOwnershipWithCriteria(['0xdef', '0xabc', '0xABC'], 'one', 'crown', 'gold', 1, context),
      service.checkAssetOwnershipWithCriteria(['0xabc', '0xdef'], 'two', 'ALL', 'ALL', 2, context),
    ])).toEqual([2, 1, 0]);
    expect(await service.matchingAssetIdsWithCriteria(['0xdef', '0xabc'], 'ALL', 'ALL', 'ALL', 1, context))
      .toEqual(['0xa', '0xb', '0xc']);
    expect(mockSupabase.from).toHaveBeenCalledTimes(3);
    const direct = mockSupabase.from.mock.results[0].value;
    expect(direct.in).toHaveBeenCalledWith('owner', ['0xabc','0xdef']);
    const escrow = mockSupabase.from.mock.results[1].value;
    expect(escrow.in).toHaveBeenCalledWith('owner', [...SEED_MARKET_CONTRACTS].sort());
    expect(escrow.in).toHaveBeenCalledWith('prevOwner', ['0xabc','0xdef']);
    expect(query.in).toEqual(['hashId', ['0xA','0xB']]);

    queueInventory({ data: [], error: null }, false);
    expect(await service.checkAssetOwnershipWithCriteria(['0xabc', '0xdef'], 'one', 'ALL', 'ALL', 1, { checks: new Map() })).toBe(0);
    expect(mockSupabase.from).toHaveBeenCalledTimes(5);
  });

  it('reads beyond the Supabase row limit before evaluating counts', async () => {
    const rows = Array.from({ length: 1001 }, (_, index) => ({ hashId: String(index), slug: 'one', attributes_new: null }));
    const pages = [queueQuery({ data: rows.slice(0,500), error: null })];
    queueQuery({ data: [], error: null });
    pages.push(...[500,1000].map(offset => queueQuery({ data: rows.slice(offset, offset + 500), error: null })));
    expect(await service.checkAssetOwnershipWithCriteria('0xabc', 'one', 'ALL', 'ALL', 1001)).toBe(1001);
    expect(pages.map(page => page.range)).toEqual([[0, 499], [500, 999], [1000, 1499]]);
  });

  it('rejects a partial inventory for every rule when a later page fails', async () => {
    queueQuery({ data: Array.from({ length: 500 }, (_, index) => ({ hashId: String(index), slug: 'one', attributes_new: null })), error: null });
    queueQuery({ data: [], error: null });
    queueQuery({ data: null, error: { message: 'unavailable' } });
    const context = { checks: new Map() };
    const results = await Promise.allSettled([
      service.checkAssetOwnershipWithCriteria('0xabc', 'one', 'ALL', 'ALL', 1, context),
      service.checkAssetOwnershipWithCriteria('0xabc', 'one', 'Crown', 'Gold', 1, context),
    ]);
    expect(results.every(result => result.status === 'rejected')).toBe(true);
    await expect(service.checkAssetOwnershipWithCriteria('0xabc', 'one', 'ALL', 'ALL', 1, context)).rejects.toThrow('unavailable');
    expect(mockSupabase.from).toHaveBeenCalledTimes(3);
  });

  it('keeps inventories separate when server wallet restrictions allow different wallets', async () => {
    queueInventory({ data: [{ hashId: 'a', slug: 'one', attributes_new: null }], error: null }, false);
    queueInventory({ data: [], error: null }, false);
    const context = { checks: new Map() };
    expect(await service.checkAssetOwnershipWithCriteria(['0xabc', '0xdef'], 'one', 'ALL', 'ALL', 1, context)).toBe(1);
    expect(await service.checkAssetOwnershipWithCriteria(['0xdef'], 'one', 'ALL', 'ALL', 1, context)).toBe(0);
    expect(mockSupabase.from).toHaveBeenCalledTimes(4);
  });
  it('requires complete direct and escrow reads and never reports a failed query as zero holdings', async () => {
    const warning = jest.spyOn(Logger.prototype,'warn').mockImplementation(() => {});
    const log = jest.spyOn(Logger.prototype,'log').mockImplementation(() => {});
    queueQuery({data: [], error: null});
    queueQuery({data: null, error: {code:'57014',message:'canceling statement due to statement timeout: private wallet'}});
    queueQuery({data: null, error: {code:'57014',message:'canceling statement due to statement timeout: private wallet'}});
    const context = {checks:new Map()};
    await expect(service.matchingAssetIdsWithCriteria('wallet','one','ALL','ALL',1,context)).rejects.toBeInstanceOf(EthscriptionDataUnavailableError);
    await expect(service.matchingAssetIdsWithCriteria('wallet','two','ALL','ALL',1,context)).rejects.toBeInstanceOf(EthscriptionDataUnavailableError);
    expect(mockSupabase.from).toHaveBeenCalledTimes(3); // one retry, then unavailable
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0][0]).toContain('reason=statement_timeout');
    expect(warning.mock.calls[0][0]).not.toContain('private wallet');
    expect(log).not.toHaveBeenCalled();
  });

  it('retries a statement timeout once and uses the successful second read', async () => {
    const log = jest.spyOn(Logger.prototype,'log').mockImplementation(() => {});
    queueQuery({data: [{hashId:'a',slug:'one'}], error: null});
    queueQuery({data: null, error: {code:'57014'}});
    queueQuery({data: [{hashId:'b',slug:'one'}], error: null});
    expect(await service.matchingAssetIdsWithCriteria('wallet','one')).toEqual(['a','b']);
    expect(mockSupabase.from).toHaveBeenCalledTimes(3);
    expect(log.mock.calls[0][0]).toContain('status=complete');
  });

  it('reads traits from the attributes table under the catalog name for renamed slugs', async () => {
    const query = queueQuery({data: [{values: {Hat: 'Gold'}}], error: null});
    expect(await service.getAttributeKeys('comrades-otd')).toEqual(['Hat']);
    expect(query.table).toBe('attributes');
    expect(query.eq).toEqual([['slug', 'comrades-of-the-dead']]);
  });

  it('counts marketplace rows stored under the catalog name for a renamed rule slug', async () => {
    queueInventory({data: [
      {hashId: '1', slug: 'comrades-of-the-dead'},
      {hashId: '2', slug: 'call-data-comrades'},
    ], error: null}, false);
    expect(await service.checkAssetOwnershipWithCriteria('0x123', 'comrades-otd', 'ALL', 'ALL', 1)).toBe(1);
  });

  it('retries a timed-out rule editor trait lookup once', async () => {
    queueQuery({data: null, error: {code:'57014'}});
    queueQuery({data: [{values: {Hat: 'Gold', Eyes: 'Blue'}}], error: null});
    expect(await service.getAttributeKeys('one')).toEqual(['Eyes','Hat']);
    expect(mockSupabase.from).toHaveBeenCalledTimes(2);
  });

  it('counts listings on every known market contract, including saved additions', async () => {
    const added = '0x' + '5'.repeat(40);
    const db: any = { from: jest.fn(() => ({ select: async () => ({ data: [{ address: added }], error: null }) })) };
    const withSaved = new DataService(db);
    queueQuery({data: [], error: null});
    const escrow = queueQuery({data: [{hashId:'listed',slug:'one'}], error: null});
    expect(await withSaved.matchingAssetIdsWithCriteria('wallet','one')).toEqual(['listed']);
    const owners = (mockSupabase.from.mock.results[1].value.in as jest.Mock).mock.calls.find(call => call[0] === 'owner')[1];
    expect(owners).toEqual([...SEED_MARKET_CONTRACTS, added].sort());
    expect(escrow.in).toEqual(['prevOwner', ['wallet']]);
  });

  it('keeps collection counts available when scoped metadata times out and shares the failed trait read', async () => {
    const direct = queueInventory({data:[{hashId:'a',slug:'one'},{hashId:'b',slug:'two'}],error:null},false);
    const metadata = queueQuery({data:null,error:{code:'57014'}});
    queueQuery({data:null,error:{code:'57014'}});
    const context = {checks:new Map()};
    expect(await service.checkAssetOwnershipWithCriteria('wallet','one','ALL','ALL',1,context)).toBe(1);
    await expect(service.matchingAssetIdsWithCriteria('wallet','one','ALL','ALL',1,context,{operator:'AND',conditions:[{key:'Hat',value:'Gold'}]})).rejects.toBeInstanceOf(EthscriptionDataUnavailableError);
    await expect(service.matchingAssetIdsWithCriteria('wallet','one','ALL','ALL',1,context,{operator:'AND',conditions:[{key:'Hat',value:'Silver'}]})).rejects.toBeInstanceOf(EthscriptionDataUnavailableError);
    expect(await service.checkAssetOwnershipWithCriteria('wallet','two','ALL','ALL',1,context)).toBe(1);
    expect(direct.select).toBe('hashId, slug');
    expect(direct.or).toBeUndefined();
    expect(metadata.in).toEqual(['hashId',['a']]);
    expect(mockSupabase.from).toHaveBeenCalledTimes(4);
  });

  it('deduplicates direct and escrow holdings before thresholds or metadata matching', async () => {
    queueQuery({data:[{hashId:'A',slug:'one'}],error:null});
    queueQuery({data:[{hashId:'a',slug:'one'},{hashId:'B',slug:'one'}],error:null});
    expect(await service.checkAssetOwnershipWithCriteria('wallet','one','ALL','ALL',3)).toBe(0);
  });

  it('bounds metadata batches and treats missing rows as unknown traits, never absence of ownership', async () => {
    const rows = Array.from({length:55},(_,i)=>({hashId:String(i),slug:'one'}));
    queueInventory({data:rows,error:null},false);
    const first = queueQuery({data:rows.slice(0,50).map(row=>({...row,attributes_new:{values:{Hat:'Gold'}}})),error:null});
    const second = queueQuery({data:[],error:null});
    const context={checks:new Map()};
    try {
      await service.matchingAssetIdsWithCriteria('wallet','one','ALL','ALL',1,context,{operator:'AND',conditions:[{key:'Hat',value:'Gold'}]});
      throw new Error('Expected incomplete metadata');
    } catch(error) {
      expect(error).toBeInstanceOf(IncompleteEthscriptionTraitsError);
      expect(error.unknownItems).toBe(5);
      expect(error.matchingAssets.size).toBe(50);
    }
    expect(first.in![1]).toHaveLength(50);
    expect(second.in![1]).toHaveLength(5);
    expect(await service.checkAssetOwnershipWithCriteria('wallet','one','ALL','ALL',55,context)).toBe(55);
  });

  it('reads every page of collection slugs instead of stopping at the API row limit', async () => {
    const first = Array.from({ length: 1000 }, (_, i) => ({ slug: `collection-${i}` }));
    const page1 = queueQuery({ data: first, error: null });
    const page2 = queueQuery({ data: [{ slug: 'collection-1000' }, { slug: null }], error: null });
    const slugs = await service.getAllSlugs();
    expect(page1.range).toEqual([0, 999]);
    expect(page2.range).toEqual([1000, 1999]);
    expect(slugs).toHaveLength(1002);
    expect(slugs[0]).toBe('all-collections');
    expect(slugs).toContain('collection-1000');
  });

  it('fails rather than returning a partial collection list', async () => {
    queueQuery({ data: Array.from({ length: 1000 }, (_, i) => ({ slug: `c-${i}` })), error: null });
    queueQuery({ data: null, error: { message: 'timeout' } });
    await expect(service.getAllSlugs()).rejects.toThrow('timeout');
  });


  describe('ALL rules and the collection catalog', () => {
    const configured = () => jest.spyOn(FlooredEthscriptionsClient.prototype, 'configured', 'get').mockReturnValue(true);

    it('counts every Ethscription through Floored for an ALL rule', async () => {
      configured();
      const read = jest.spyOn(FlooredEthscriptionsClient.prototype, 'inventory').mockResolvedValue([
        { hashId: 'A', slug: 'ALL', attributes_new: null }, { hashId: 'b', slug: 'ALL', attributes_new: null },
      ]);
      expect(await service.matchingAssetIdsWithCriteria('0xWallet')).toEqual(['a', 'b']);
      expect(read).toHaveBeenCalledWith(['0xwallet'], null);
      expect(mockSupabase.from).not.toHaveBeenCalled();
    });

    it('reports the marketplace count as partial when Floored fails for an ALL rule', async () => {
      configured();
      jest.spyOn(FlooredEthscriptionsClient.prototype, 'inventory').mockRejectedValue(new Error('provider unavailable'));
      queueInventory({ data: [{ hashId: 'a', slug: 'nakamingos' }], error: null }, false);
      const error = await service.matchingAssetIdsWithCriteria('wallet').catch(e => e);
      expect(error).toBeInstanceOf(IncompleteEthscriptionInventoryError);
      expect([...error.matchingAssets.keys()]).toEqual(['a']);
    });

    it('keeps ALL rules with traits on the marketplace database', async () => {
      configured();
      const read = jest.spyOn(FlooredEthscriptionsClient.prototype, 'inventory');
      queueInventory({ data: [{ hashId: 'a', slug: 'nakamingos', attributes_new: { values: { Type: 'Gold' } } }], error: null });
      expect(await service.checkAssetOwnershipWithCriteria('wallet', 'ALL', 'Type', 'Gold', 1)).toBe(1);
      expect(read).not.toHaveBeenCalled();
    });

    function loadCatalog() {
      configured();
      jest.spyOn(FlooredEthscriptionsClient.prototype, 'collections').mockResolvedValue([
        { slug: 'comrades-of-the-dead', name: 'Comrades of the Dead' }, { slug: 'dysto-phunks', name: 'Dysto Phunks' },
      ]);
      queueQuery({ data: [{ slug: 'comrades-of-the-dead', name: 'Comrades of the Dead' }, { slug: 'letterpunks', name: 'Letterpunks' }], error: null });
    }

    it('merges Floored and marketplace collections under one slug each, Mingo Mart first', async () => {
      loadCatalog();
      expect(await service.ethscriptionCatalog()).toEqual([
        { slug: 'comrades-of-the-dead', name: 'Comrades of the Dead', marketplace: true },
        { slug: 'letterpunks', name: 'Letterpunks', marketplace: true },
        { slug: 'dysto-phunks', name: 'Dysto Phunks' },
      ]);
      expect(await service.getCatalogSlugs()).toEqual(['all-collections', 'comrades-of-the-dead', 'letterpunks', 'dysto-phunks']);
      expect(mockSupabase.from).toHaveBeenCalledTimes(1);
    });

    it('lists collections in use first, then Mingo Mart, then the rest of Floored', async () => {
      loadCatalog();
      const range = jest.fn(async () => ({ data: [{ slug: 'comrades-otd' }, { slug: 'dysto-phunks' }, { slug: null }], error: null }));
      const eq = jest.fn(() => ({ order: () => ({ range }) }));
      const db: any = { from: jest.fn(() => ({ select: () => ({ eq }) })) };
      const withRules = new DataService(db);
      expect(await withRules.ethscriptionCatalog()).toEqual([
        { slug: 'comrades-of-the-dead', name: 'Comrades of the Dead', marketplace: true, inUse: true },
        { slug: 'dysto-phunks', name: 'Dysto Phunks', inUse: true },
        { slug: 'letterpunks', name: 'Letterpunks', marketplace: true },
      ]);
      expect(eq).toHaveBeenCalledWith('asset_type', 'ethscription');
      await withRules.ethscriptionCatalog();
      expect(range).toHaveBeenCalledTimes(1); // Kept for five minutes.
    });

    it('keeps the catalog when rule collections cannot be read', async () => {
      loadCatalog();
      const db: any = { from: jest.fn(() => { throw new Error('down'); }) };
      expect((await new DataService(db).ethscriptionCatalog()).map(entry => entry.slug))
        .toEqual(['comrades-of-the-dead', 'letterpunks', 'dysto-phunks']);
    });

    it('reads collections Floored does not list from the marketplace', async () => {
      loadCatalog();
      jest.spyOn(FlooredEthscriptionsClient.prototype, 'supportsCollection').mockReturnValue(true);
      const read = jest.spyOn(FlooredEthscriptionsClient.prototype, 'inventory').mockResolvedValue([]);
      await service.ethscriptionCatalog();
      queueInventory({ data: [{ hashId: 'a', slug: 'letterpunks' }], error: null }, false);
      expect(await service.matchingAssetIdsWithCriteria('0xWallet', 'letterpunks')).toEqual(['a']);
      expect(read).not.toHaveBeenCalled();
      expect(await service.matchingAssetIdsWithCriteria('0xWallet', 'dysto-phunks')).toEqual([]);
      expect(read).toHaveBeenCalledWith(['0xwallet'], 'dysto-phunks');
    });

    it('uses the marketplace list to route collections while Floored\'s list is unavailable', async () => {
      configured();
      jest.spyOn(FlooredEthscriptionsClient.prototype, 'collections').mockRejectedValue(new Error('down'));
      queueQuery({ data: [{ slug: 'letterpunks', name: 'Letterpunks' }], error: null });
      jest.spyOn(FlooredEthscriptionsClient.prototype, 'supportsCollection').mockReturnValue(true);
      const read = jest.spyOn(FlooredEthscriptionsClient.prototype, 'inventory').mockResolvedValue([]);
      await service.ethscriptionCatalog();
      queueInventory({ data: [{ hashId: 'a', slug: 'letterpunks' }], error: null }, false);
      expect(await service.matchingAssetIdsWithCriteria('0xWallet', 'letterpunks')).toEqual(['a']);
      expect(read).not.toHaveBeenCalled();
      expect(await service.matchingAssetIdsWithCriteria('0xWallet', 'ethereum-phunks')).toEqual([]);
      expect(read).toHaveBeenCalledWith(['0xwallet'], 'ethereum-phunks');
    });

    it('names rules saved under the older comrades-otd spelling', async () => {
      queueQuery({ data: [{ slug: 'comrades-of-the-dead', name: 'Comrades of the Dead', singleName: 'Comrade' }], error: null });
      expect(await service.getCollectionNames(['comrades-otd', 'comrades-of-the-dead'])).toEqual({
        'comrades-otd': { name: 'Comrades of the Dead', singleName: 'Comrade' },
        'comrades-of-the-dead': { name: 'Comrades of the Dead', singleName: 'Comrade' },
      });
    });

    it('uses the marketplace list alone while Floored is unavailable', async () => {
      configured();
      jest.spyOn(FlooredEthscriptionsClient.prototype, 'collections').mockRejectedValue(new Error('down'));
      queueQuery({ data: [{ slug: 'letterpunks', name: 'Letterpunks' }], error: null });
      expect(await service.getCatalogSlugs()).toEqual(['all-collections', 'letterpunks']);
    });

    it('suggests traits from Floored only for collections the marketplace lacks', async () => {
      loadCatalog();
      const traits = jest.spyOn(FlooredEthscriptionsClient.prototype, 'traits').mockResolvedValue([
        { key: 'Type', values: [{ value: 'Common', count: 90 }, { value: 'Rare', count: 2 }] }, { key: 'Eyes', values: [] },
      ]);
      expect(await service.getAttributeKeys('dysto-phunks')).toEqual(['Eyes', 'Type']);
      expect(await service.getAttributeValues('type', 'dysto-phunks')).toEqual(['Rare (2×)', 'Common (90×)']);
      expect(await service.getAllAttributeValues('Type', 'dysto-phunks')).toEqual(['Common', 'Rare']);
      expect(traits).toHaveBeenCalledTimes(1);
      queueQuery({ data: [{ values: { Hat: 'Gold' } }], error: null });
      expect(await service.getAttributeKeys('letterpunks')).toEqual(['Hat']);
      expect(traits).toHaveBeenCalledTimes(1);
    });
  });

  it('uses collection-scoped Floored traits without reading marketplace metadata', async () => {
    jest.spyOn(FlooredEthscriptionsClient.prototype, 'supportsCollection').mockReturnValue(true);
    listedOnFloored();
    const read = jest.spyOn(FlooredEthscriptionsClient.prototype, 'inventory').mockResolvedValue([
      { hashId: 'a', slug: 'comrades', attributes_new: { values: { Type: ['Blue', 'Gold'] } } },
    ]);
    const context = { checks: new Map() };
    const filter = { operator: 'OR' as const, conditions: [{ key: 'Type', value: 'Blue' }] };
    expect(await service.matchingAssetIdsWithCriteria('wallet','comrades','ALL','ALL',1,context,filter)).toEqual(['a']);
    expect(await service.matchingAssetIdsWithCriteria('wallet','comrades','ALL','ALL',1,context,filter)).toEqual(['a']);
    expect(read).toHaveBeenCalledTimes(1);
    expect(mockSupabase.from).not.toHaveBeenCalled();
    expect((context as any).ethscriptionTraits?.has('a')).not.toBe(true);
  });
  it('falls back to a complete legacy inventory when Floored fails', async () => {
    jest.spyOn(FlooredEthscriptionsClient.prototype, 'supportsCollection').mockReturnValue(true);
    listedOnFloored();
    jest.spyOn(FlooredEthscriptionsClient.prototype, 'inventory').mockRejectedValue(new Error('provider unavailable'));
    queueInventory({ data: [{ hashId: 'a', slug: 'comrades' }], error: null }, false);
    expect(await service.matchingAssetIdsWithCriteria('wallet','comrades')).toEqual(['a']);
    expect(mockSupabase.from).toHaveBeenCalledTimes(2);
  });
  it('keeps ownership unavailable when both providers fail', async () => {
    jest.spyOn(FlooredEthscriptionsClient.prototype, 'supportsCollection').mockReturnValue(true);
    listedOnFloored();
    jest.spyOn(FlooredEthscriptionsClient.prototype, 'inventory').mockRejectedValue(new Error('provider unavailable'));
    queueQuery({ data: [], error: { code: '57014' } });
    queueQuery({ data: [], error: null });
    queueQuery({ data: [], error: { code: '57014' } });
    await expect(service.matchingAssetIdsWithCriteria('wallet','comrades')).rejects.toThrow(EthscriptionDataUnavailableError);
  });

  it('does not substitute another collection metadata cached under the same hash', async () => {
    jest.spyOn(FlooredEthscriptionsClient.prototype, 'supportsCollection').mockReturnValue(true);
    listedOnFloored();
    jest.spyOn(FlooredEthscriptionsClient.prototype, 'inventory').mockResolvedValue([
      { hashId: 'a', slug: 'comrades', attributes_new: { values: { Type: 'Gold' } } },
    ]);
    const context = { checks: new Map(), ethscriptionTraits: new Map([
      ['a', Promise.resolve({ values: { Type: 'Blue' } })],
    ]) };
    const filter = { operator: 'AND' as const, conditions: [{ key: 'Type', value: 'Gold' }] };
    expect(await service.matchingAssetIdsWithCriteria('wallet','comrades','ALL','ALL',1,context,filter)).toEqual(['a']);
    expect(await context.ethscriptionTraits.get('a')).toEqual({ values: { Type: 'Blue' } });
    expect(mockSupabase.from).not.toHaveBeenCalled();
  });

  it.each(['comrades-otd', 'misprint-mingos'])('keeps the original %s definition on fallback', async slug => {
    jest.spyOn(FlooredEthscriptionsClient.prototype, 'supportsCollection').mockReturnValue(true);
    listedOnFloored();
    jest.spyOn(FlooredEthscriptionsClient.prototype, 'inventory').mockRejectedValue(new Error('unavailable'));
    queueInventory({ data: [{ hashId: 'a', slug }], error: null }, false);
    expect(await service.matchingAssetIdsWithCriteria('wallet', slug)).toEqual(['a']);
  });
});

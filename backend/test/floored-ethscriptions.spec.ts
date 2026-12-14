import { FlooredEthscriptionsClient } from '../src/services/floored-ethscriptions.client';
const wallet = '0x' + '1'.repeat(40);
const market = '0x' + '2'.repeat(40);
const slug = 'call-data-comrades';
const item = (i = 1) => ({ transactionHash: '0x' + i.toString(16).padStart(64, '0'), currentOwner: wallet,
  previousOwner: wallet, isEscrowed: false, collectionItem: { collectionSlug: slug, attributes: { Type: ['Blue', 'Gold'] } } });
const page = (data: any[], more = false, offset = 0, total = data.length) => ({ data,
  pagination: { limit: 100, offset, hasMore: more, total } });
const response = (body: any, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
describe('Floored Ethscriptions collection reads', () => {
  let client: FlooredEthscriptionsClient;
  let fetchMock: jest.SpyInstance;
  let known: string[];
  beforeEach(() => { known = [market]; client = new FlooredEthscriptionsClient('synthetic-key', async () => known); fetchMock = jest.spyOn(global, 'fetch'); });
  afterEach(() => jest.restoreAllMocks());
  it('requires a backend key and supports both legacy collection names', () => {
    expect(new FlooredEthscriptionsClient().supportsCollection(slug)).toBe(false);
    for (const s of ['ALL', 'all-collections']) expect(client.supportsCollection(s)).toBe(false);
    for (const s of [slug, 'comrades-otd', 'misprint-mingos']) expect(client.supportsCollection(s)).toBe(true);
  });
  it.each([
    ['comrades-otd', 'comrades-of-the-dead'],
    ['misprint-mingos', 'misprint-mingos'],
  ])('maps %s only for the outgoing provider request', async (ruleSlug, providerSlug) => {
    fetchMock.mockResolvedValue(response(page([{ ...item(), collectionItem: {
      collectionSlug: providerSlug, attributes: { Type: 'Gold' },
    } }])));
    const result = await client.inventory([wallet], ruleSlug);
    expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get('collection')).toBe(providerSlug);
    expect(result[0].slug).toBe(ruleSlug);
  });
  it('reads every page, deduplicates input wallets, and retains array traits', async () => {
    fetchMock.mockResolvedValueOnce(response(page(Array.from({ length: 100 }, (_, i) => item(i + 1)), true, 0, 101)))
      .mockResolvedValueOnce(response(page([item(101)], false, 100, 101)));
    const result = await client.inventory([wallet, wallet.toUpperCase().replace('0X','0x')], slug);
    expect(result).toHaveLength(101);
    expect(result[0].attributes_new?.values.Type).toEqual(['Blue', 'Gold']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain('collection=call-data-comrades');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ headers: { 'X-API-Key': 'synthetic-key' }, redirect: 'error' });
  });
  it('accepts a complete empty inventory', async () => {
    fetchMock.mockResolvedValue(response(page([])));
    expect(await client.inventory([wallet], slug)).toEqual([]);
  });
  it('counts escrow only with a recognized market and matching previous owner', async () => {
    fetchMock.mockResolvedValueOnce(response(page([{ ...item(), currentOwner: market, isEscrowed: true }])));
    expect(await client.inventory([wallet], slug)).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the saved list, not a marketplace request
  });
  it.each([
    ['duplicate IDs', page([item(), item()])],
    ['truncated page', page([item()], true, 0, 200)],
    ['incorrect total', page([item()], false, 0, 2)],
    ['wrong collection', page([{ ...item(), collectionItem: { collectionSlug: 'other', attributes: {} } }])],
    ['missing metadata', page([{ ...item(), collectionItem: { collectionSlug: slug } }])],
    ['arbitrary previous owner', page([{ ...item(), currentOwner: market, previousOwner: '0x' + '3'.repeat(40) }])],
    ['wrong offset', page([item()], false, 100)],
  ])('rejects %s instead of producing a negative ownership result', async (_, body) => {
    fetchMock.mockResolvedValue(response(body));
    await expect(client.inventory([wallet], slug)).rejects.toThrow();
  });
  it('reads the marketplace list for the scheduled refresh and rejects an invalid list', async () => {
    fetchMock.mockResolvedValueOnce(response({ data: [{ address: market.toUpperCase().replace('0X', '0x') }] }))
      .mockResolvedValueOnce(response({ data: [{ address: 'not-an-address' }] }));
    expect(await client.marketplaces()).toEqual([market]);
    await expect(client.marketplaces()).rejects.toThrow('invalid_marketplaces');
  });
  it('counts a listing on a recognized market even when its escrow flag is false', async () => {
    fetchMock.mockResolvedValueOnce(response(page([{ ...item(), currentOwner: market, isEscrowed: false }])));
    expect(await client.inventory([wallet], slug)).toHaveLength(1);
  });
  it('rejects an item held by another owner without a matching previous owner', async () => {
    fetchMock.mockResolvedValueOnce(response(page([{ ...item(), currentOwner: market, previousOwner: '0x' + '3'.repeat(40) }])));
    await expect(client.inventory([wallet], slug)).rejects.toThrow('ownership_mismatch');
  });
  it('rejects an unrecognized escrow contract', async () => {
    known = ['0x' + '4'.repeat(40)];
    fetchMock.mockResolvedValueOnce(response(page([{ ...item(), currentOwner: market, isEscrowed: true }])));
    await expect(client.inventory([wallet], slug)).rejects.toThrow('ownership_mismatch');
  });
  it('rejects changing inventory totals', async () => {
    fetchMock.mockResolvedValueOnce(response(page(Array.from({ length: 100 }, (_, i) => item(i + 1)), true, 0, 101)))
      .mockResolvedValueOnce(response(page([item(101)], false, 100, 102)));
    await expect(client.inventory([wallet], slug)).rejects.toThrow('inventory_changed');
  });
  it('respects rate limiting without exposing an upstream error body', async () => {
    fetchMock.mockResolvedValue(response({ error: { message: 'sensitive upstream body' } }, 429, { 'retry-after': '60' }));
    await expect(client.inventory([wallet], slug)).rejects.toThrow('http_429');
    await expect(client.inventory([wallet], slug)).rejects.toThrow('provider_cooldown');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('does not hide a failed wallet behind another successful wallet', async () => {
    fetchMock.mockResolvedValueOnce(response(page([item()])))
      .mockResolvedValueOnce(response({}, 503));
    await expect(client.inventory([wallet, market], slug)).rejects.toThrow('http_503');
  });
});

describe('Floored unfiltered inventory, catalog and traits', () => {
  let client: FlooredEthscriptionsClient;
  let fetchMock: jest.SpyInstance;
  beforeEach(() => { client = new FlooredEthscriptionsClient('synthetic-key', async () => [market]); fetchMock = jest.spyOn(global, 'fetch'); });
  afterEach(() => jest.restoreAllMocks());
  const bare = (i: number, extra = {}) => ({ transactionHash: '0x' + i.toString(16).padStart(64, '0'), currentOwner: wallet,
    previousOwner: wallet, isEscrowed: false, ...extra });

  it('lists every Ethscription without a collection filter, including market listings', async () => {
    fetchMock.mockResolvedValue(response(page([bare(1), bare(2, { currentOwner: market, isEscrowed: true })])));
    const result = await client.inventory([wallet], null);
    expect(new URL(fetchMock.mock.calls[0][0]).searchParams.has('collection')).toBe(false);
    expect(result).toEqual([
      { hashId: bare(1).transactionHash, slug: 'ALL', attributes_new: null },
      { hashId: bare(2).transactionHash, slug: 'ALL', attributes_new: null },
    ]);
  });

  it('refuses an unfiltered listing held by an unknown contract and needs a key', async () => {
    fetchMock.mockResolvedValue(response(page([bare(1, { currentOwner: '0x' + '9'.repeat(40) })])));
    await expect(client.inventory([wallet], null)).rejects.toThrow('ownership_mismatch');
    await expect(new FlooredEthscriptionsClient().inventory([wallet], null)).rejects.toThrow('unsupported_collection');
  });

  it('reads every catalog page and uses the slug when a name is missing', async () => {
    fetchMock
      .mockResolvedValueOnce(response({ data: [{ slug: 'nakamingos', name: 'Nakamingos' }], pagination: { limit: 50, offset: 0, hasMore: true, total: 2 } }))
      .mockResolvedValueOnce(response({ data: [{ slug: 'dysto-phunks', name: '' }], pagination: { limit: 50, offset: 50, hasMore: false, total: 2 } }));
    expect(await client.collections()).toEqual([{ slug: 'nakamingos', name: 'Nakamingos' }, { slug: 'dysto-phunks', name: 'dysto-phunks' }]);
    expect(fetchMock.mock.calls[1][0]).toContain('offset=50');
  });

  it('keeps capitals and punctuation, skips unusable slugs and rejects malformed rows', async () => {
    fetchMock.mockResolvedValueOnce(response({ data: [{ slug: 'ETHSid', name: 'ETHid' }, { slug: "someone's-not-nfts.", name: 'Not NFTs' },
      { slug: '../x' }, { slug: '..' }, { slug: 'a b' }, { slug: 7 }], pagination: { limit: 50, offset: 0, hasMore: false } }));
    expect(await client.collections()).toEqual([{ slug: 'ETHSid', name: 'ETHid' }, { slug: "someone's-not-nfts.", name: 'Not NFTs' }]);
    fetchMock.mockResolvedValueOnce(response({ data: ['x'], pagination: { limit: 50, offset: 0, hasMore: false } }));
    await expect(client.collections()).rejects.toThrow('invalid_collection');
  });

  it('reads traits under the catalog name and validates them', async () => {
    fetchMock.mockResolvedValueOnce(response({ data: [{ category: 'Type', itemCount: 3, values: [{ value: 'Gold', itemCount: 2 }, { value: 7, itemCount: 1 }] }] }));
    expect(await client.traits('comrades-otd')).toEqual([{ key: 'Type', values: [{ value: 'Gold', count: 2 }, { value: '7', count: 1 }] }]);
    expect(fetchMock.mock.calls[0][0]).toContain('/collections/comrades-of-the-dead/traits');
    fetchMock.mockResolvedValueOnce(response({ data: [{ category: 'Type', values: [{ value: {}, itemCount: 1 }] }] }));
    await expect(client.traits('nakamingos')).rejects.toThrow('invalid_traits');
  });
});

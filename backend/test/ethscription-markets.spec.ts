import { EthscriptionMarkets, SEED_MARKET_CONTRACTS } from '../src/services/ethscription-markets';

const added = '0x' + '6'.repeat(40);
const flush = () => new Promise(resolve => setImmediate(resolve));
const db = (saved: any, upserts: any[]) => ({
  from: jest.fn(() => ({
    select: async () => saved,
    upsert: jest.fn(async (rows: any) => upserts.shift() ?? { error: null, rows }),
  })),
});

describe('Known Ethscriptions market contracts', () => {
  it('uses the seed list when there is no saved copy or it cannot be read', async () => {
    expect(await new EthscriptionMarkets().addresses()).toEqual([...SEED_MARKET_CONTRACTS].sort());
    const missingTable: any = db({ data: null, error: { code: '42P01' } }, []);
    const markets = new EthscriptionMarkets(missingTable);
    expect(await markets.addresses()).toEqual([...SEED_MARKET_CONTRACTS].sort());
    await markets.addresses();
    expect(missingTable.from).toHaveBeenCalledTimes(1); // retried later, not on every check
  });

  it('adds saved and refreshed contracts, ignoring invalid addresses and never dropping one', async () => {
    const markets = new EthscriptionMarkets(db({ data: [{ address: added }, { address: 'bad' }], error: null }, []) as any);
    expect(await markets.addresses()).toContain(added);
    markets.remember(['0x' + '7'.repeat(40).toUpperCase(), 'not-an-address']);
    expect(await markets.addresses()).toEqual([...SEED_MARKET_CONTRACTS, added, '0x' + '7'.repeat(40)].sort());
  });

  it('saves only new contracts and retries a failed save on the next refresh', async () => {
    const client: any = db({ data: [], error: null }, [{ error: { code: 'unavailable' } }]);
    const markets = new EthscriptionMarkets(client);
    markets.remember([...SEED_MARKET_CONTRACTS]);
    expect(client.from).not.toHaveBeenCalled();
    markets.remember([added]);
    await flush();
    const first = client.from.mock.results[0].value.upsert;
    expect(first).toHaveBeenCalledWith([{ address: added }], { onConflict: 'address', ignoreDuplicates: true });
    markets.remember([...SEED_MARKET_CONTRACTS]);
    await flush();
    expect(client.from.mock.results[1].value.upsert).toHaveBeenCalledWith([{ address: added }], expect.any(Object));
    markets.remember([...SEED_MARKET_CONTRACTS]);
    await flush();
    expect(client.from).toHaveBeenCalledTimes(2);
  });
});

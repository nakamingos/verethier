import { VerificationEngine } from '../src/services/verification-engine.service';
import { interactiveWalletFamilies } from '../src/utils/check-priority.util';
import { crossFamilyCombinedOutputs, outputInVerificationScope, ruleInVerificationScope } from '../src/utils/combined-scope.util';

const rule = (id: number, asset_type: string, role_id: string, min_items: number, extra = {}) =>
  ({ id, server_id: 'server', channel_id: 'channel', role_id, role_name: role_id, asset_type, min_items, slug: 'c' + id, ...extra } as any);

// Gefreiter-style setup: five comrades across Ethscriptions and Ordinals.
const rules = [
  rule(150, 'ethscription', 'gefreiter', 5),
  rule(177, 'ordinal', 'gefreiter', 5),
  rule(210, 'ordinal', 'gefreiter', 1),            // Different minimum: its own path.
  rule(134, 'ethscription', 'gold', 1),            // Same-role alternatives with a minimum of one.
  rule(181, 'ordinal', 'gold', 1),
  rule(300, 'ordinal', 'ordinals-only', 5),
  rule(301, 'ordinal', 'ordinals-only', 5),
  rule(400, 'ethscription', 'pass', 3, { additional_roles: [{ id: 'gefreiter-3', name: 'G3' }] }),
  rule(401, 'ordinal', 'gefreiter-3', 3),
];

describe('cross-network combined minimums in family-scoped checks', () => {
  it('adds only the other-family outputs of combined groups that span families', () => {
    expect([...crossFamilyCombinedOutputs(rules, interactiveWalletFamilies('bitcoin'))].sort()).toEqual(['150:gefreiter', '400:gefreiter-3']);
    expect([...crossFamilyCombinedOutputs(rules, interactiveWalletFamilies('evm'))].sort()).toEqual(['177:gefreiter', '401:gefreiter-3']);
    expect(crossFamilyCombinedOutputs(rules, undefined).size).toBe(0);
    expect(crossFamilyCombinedOutputs(rules, interactiveWalletFamilies('solana')).size).toBe(0);
  });

  it('keeps every other output of a widened rule out of scope', () => {
    const context: any = { checks: new Map(), verificationCheckFamilies: interactiveWalletFamilies('bitcoin'),
      verificationCombinedOutputs: crossFamilyCombinedOutputs(rules, interactiveWalletFamilies('bitcoin')) };
    expect(ruleInVerificationScope(rules[7], context)).toBe(true);
    expect(outputInVerificationScope({ ...rules[7], role_id: 'pass', additional_roles: [] }, context)).toBe(false);
    expect(outputInVerificationScope({ ...rules[7], role_id: 'gefreiter-3', additional_roles: [] }, context)).toBe(true);
    expect(ruleInVerificationScope(rules[3], context)).toBe(false);
  });

  it('grants a five-item minimum from four Ethscriptions and four Ordinals during a Bitcoin proof', async () => {
    const scoped = rules.slice(0, 4);
    const ownership: any = {
      count: jest.fn(async (r: any) => r.id === 150 || r.id === 177 ? 4n : 0n),
      matchingAssets: jest.fn(async (r: any) => new Map((r.id === 150 ? ['e1', 'e2', 'e3', 'e4'] : ['o1', 'o2', 'o3', 'o4']).map(id => [id, 1n]))),
    };
    const engine = new VerificationEngine({ getRoleMappings: async () => scoped } as any, ownership,
      { getUserAddresses: async (_user: string, _family?: string, chain?: number) => chain === 0 ? ['bc1ptest'] : ['0x' + '11'.repeat(20)] } as any,
      { allowedAddresses: async (_server: string, addresses: string[]) => addresses } as any);
    const families = interactiveWalletFamilies('bitcoin');
    const context: any = { checks: new Map(), verificationCheckFamilies: families, verificationCombinedOutputs: crossFamilyCombinedOutputs(scoped, families) };
    const result = await engine.verifyUserBulk('member', scoped.map(r => r.id), 'bc1ptest', scoped, context);
    const gefreiter = result.results.filter(r => r.rule?.role_id === 'gefreiter' && (r.rule?.min_items || 1) === 5);
    expect(gefreiter.map(r => r.ruleId).sort()).toEqual([150, 177]);
    expect(gefreiter.every(r => r.isValid && r.combinedAssetCount === 8)).toBe(true);
    // The Gold Bearer Ethscription alternative stays outside a Bitcoin proof.
    expect(ownership.count.mock.calls.map((call: any[]) => call[0].id)).not.toContain(134);
  });
});

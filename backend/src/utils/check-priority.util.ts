import { VerifierRole } from '@/models/verifier-role.interface';

export const CHECK_PRIORITY = ['ethereum','robinhood','base','solana','ethscriptions','stamps','ordinals'] as const;
export function checkPriority(rule: Partial<VerifierRole>): number {
  if (rule.asset_type === 'ordinal') return 6;
  // Counterparty shares the Stamps inventory read.
  if (rule.asset_type === 'stamp' || rule.asset_type === 'counterparty') return 5;
  if (!rule.asset_type || rule.asset_type === 'ethscription') return 4;
  if (rule.asset_type === 'solana_nft' || rule.asset_type === 'solana_token') return 3;
  return rule.chain_id === 4663 ? 1 : rule.chain_id === 8453 ? 2 : 0;
}

export function checkFamily(rule: Partial<VerifierRole>): string {
  return CHECK_PRIORITY[checkPriority(rule)];
}

/** Interactive tabs select a wallet family, not every saved wallet in the account. */
export function interactiveWalletFamilies(walletType: 'evm' | 'bitcoin' | 'solana' | 'tezos'): ReadonlySet<string> {
  // Tezos has no check family until Tezos rules ship, so a Tezos proof checks nothing else.
  return new Set(walletType === 'bitcoin' ? ['stamps','ordinals']
    : walletType === 'solana' ? ['solana'] : walletType === 'tezos' ? ['tezos'] : ['ethereum','robinhood','base','ethscriptions']);
}
export function ruleMatchesWalletScope(rule: Partial<VerifierRole>, families?: ReadonlySet<string>): boolean {
  return !families || families.has(checkFamily(rule));
}

import { VerifierRole } from '@/models/verifier-role.interface';
import type { NftCheckContext } from '@/services/nft-ownership.service';
import { checkFamily, ruleMatchesWalletScope } from './check-priority.util';
import { isTokenAmountRule } from './counterparty-rule.util';
import { expandRuleRoles } from './rule-roles.util';

const outputKey = (rule: Pick<VerifierRole, 'id' | 'role_id'>) => `${rule.id}:${rule.role_id}`;

/**
 * Rule outputs outside the verified wallet families whose combined-count group
 * (same server, role and minimum, as the verification engine groups them) also
 * has a rule inside those families. Only these join a family-scoped check, so a
 * combined minimum can add holdings across networks. Everything else stays scoped.
 */
export function crossFamilyCombinedOutputs(rules: VerifierRole[], families?: ReadonlySet<string>): Set<string> {
  const widened = new Set<string>();
  if (!families) return widened;
  const groups = new Map<string, VerifierRole[]>();
  for (const rule of expandRuleRoles(rules)) {
    // A minimum of one is met by any single rule, so those same-role rules are alternatives, not a combined count.
    if (isTokenAmountRule(rule) || (rule.min_items || 1) <= 1) continue;
    const key = JSON.stringify([rule.server_id, rule.role_id, rule.min_items || 1]);
    groups.set(key, [...(groups.get(key) || []), rule]);
  }
  for (const group of groups.values()) {
    if (!group.some(rule => families.has(checkFamily(rule)))) continue;
    for (const rule of group) if (!families.has(checkFamily(rule))) widened.add(outputKey(rule));
  }
  return widened;
}

/** Whether this rule output (one role) is evaluated in the current verification scope. */
export function outputInVerificationScope(rule: VerifierRole, context?: NftCheckContext): boolean {
  return ruleMatchesWalletScope(rule, context?.verificationCheckFamilies)
    || !!context?.verificationCombinedOutputs?.has(outputKey(rule));
}

/** Whether any output of this rule is evaluated in the current verification scope. */
export function ruleInVerificationScope(rule: Partial<VerifierRole>, context?: NftCheckContext): boolean {
  if (ruleMatchesWalletScope(rule, context?.verificationCheckFamilies)) return true;
  const prefix = `${rule.id}:`;
  return [...(context?.verificationCombinedOutputs ?? [])].some(key => key.startsWith(prefix));
}

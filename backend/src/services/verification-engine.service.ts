import { EthscriptionDataUnavailableError } from '@/utils/ethscription-data-error.util';
import { checkPriority } from '@/utils/check-priority.util';
import { outputInVerificationScope } from '@/utils/combined-scope.util';
import { expandRuleRoles } from '@/utils/rule-roles.util';
import { stampRuleLabel } from '@/utils/stamp-rule.util';
import { isSolanaRule } from '@/utils/solana-rule.util';
import { IncompleteEthscriptionTraitsError } from '@/utils/ethscription-traits.util';
import { ruleTraits, singleTrait } from '@/utils/trait-filter.util';
import { tokenMinimum, tokenAmount, tokenRuleScope } from '@/utils/erc20-rule.util';
import { counterpartyRuleLabel, isTokenAmountRule } from '@/utils/counterparty-rule.util';
import { isTezosRule, tezosRuleLabel } from '@/utils/tezos-rule.util';
import { Injectable, Logger } from '@nestjs/common';
import { DbService } from './db.service';
import { AssetOwnershipService, collectibleDomain } from './asset-ownership.service';
import { NftCheckContext } from './nft-ownership.service';
import { nftRuleLabel, serializeAssetCount } from '@/utils/nft-rule.util';
import { ordinalRuleScope } from '@/utils/ordinal-rule.util';
import { inscriptionRuleScope } from '@/utils/inscription-rule.util';
import { UserAddressService } from './user-address.service';
import { AssetCount, VerifierRole } from '@/models/verifier-role.interface';
import { OrdinalCheckDetails } from '@/models/ordinal-collection.interface';
import { WalletBlockService } from './wallet-block.service';

/**
 * VerificationEngine - Verification logic processor
 * 
 * This class handles all verification logic for checking user asset ownership
 * against verification rules.
 * 
 * Key Features:
 * - **Single Entry Point**: `verifyUser()` handles all verification
 * - **Unified Results**: Consistent result format for all verifications
 * - **Performance Optimized**: Efficient database queries
 * - **Comprehensive Logging**: Detailed verification flow tracking
 * - **Error Resilience**: Graceful handling of failure scenarios
 * 
 * @example
 * ```typescript
 * const result = await verificationEngine.verifyUser(
 *   'discord_user_123',
 *   'rule_456', 
 *   '0x742d35cc6634c0532925a3b8d3aa3e3cf9fbc4f4'
 * );
 * 
 * if (result.isValid) {
 *   console.log(`User verified with ${result.matchingAssetCount} matching assets`);
 * }
 * ```
 */
@Injectable()
export class VerificationEngine {
  constructor(
    private readonly dbSvc: DbService,
    private readonly ownershipSvc: AssetOwnershipService,
    private readonly userAddressService: UserAddressService,
    private readonly walletBlocks: WalletBlockService,
  ) {}

  /**
   * Main verification method - entry point for all verification
   * 
   * Verifies a user's asset ownership against a verification rule.
   * Now supports wallet stacking - aggregates holdings across ALL user's verified wallets.
   * 
   * Process Flow:
   * 1. Fetch and validate the rule exists
   * 2. Get ALL user's verified wallet addresses
   * 3. Query asset holdings across all wallets from marketplace
   * 4. Sum holdings and match against rule criteria
   * 5. Return detailed verification result
   * 
   * @param userId - Discord user ID requesting verification
   * @param ruleId - Rule ID to verify against (supports both string and number)
   * @param address - Ethereum wallet address to verify asset ownership for (also retrieves other user wallets)
   * @returns Promise<VerificationResult> - Comprehensive verification outcome
   */
  async finishWalletChecks(context:NftCheckContext):Promise<void> {await this.ownershipSvc.finishWalletChecks?.(context);}

  async verifyUser(
    userId: string, 
    ruleId: string | number, 
    address: string,
    context?: NftCheckContext,
    loadedRule?: VerifierRole
  ): Promise<VerificationResult> {
    const run: NftCheckContext = context || { checks: new Map() };
    let checkedRule: VerifierRole | undefined;
    let checkedAddresses: string[] = [];
    try {
      Logger.debug(`VerificationEngine: Starting verification for user ${userId} with rule ${ruleId}`);
      
      // Fetch the rule details
      const rule = loadedRule || await this.getRuleById(ruleId);
      if (!rule) {
        return {
          isValid: false,
          error: `Rule ${ruleId} not found`,
          userId,
          ruleId,
          address
        };
      }
      checkedRule = rule;

      const addressesToCheck = await this.addressesForRun(userId, run, rule);
      const allowedAddresses = await this.walletBlocks.allowedAddresses(rule.server_id, addressesToCheck, run);
      checkedAddresses = allowedAddresses;
      const blockedWallets = addressesToCheck.filter(address => !allowedAddresses.includes((/^0x/i.test(address) || (address.length === 62 && /^bc1p/i.test(address))) ? address.toLowerCase() : address));
      
      const count = allowedAddresses.length ? await this.ownershipSvc.count(rule, allowedAddresses, run) : 0n;
      const amountRule = isTokenAmountRule(rule);
      const assetCount = amountRule ? tokenAmount(rule, count) : serializeAssetCount(count);

      const requiredCount = amountRule ? tokenMinimum(rule) : BigInt(rule.min_items || 1);
      const isValid = count >= requiredCount;
      const requiredDisplay = amountRule ? tokenAmount(rule, requiredCount) : Number(requiredCount);
      
      Logger.debug(`VerificationEngine: Verification ${isValid ? 'PASSED' : 'FAILED'} - found ${assetCount} assets across ${addressesToCheck.length} wallet(s), needed ${requiredDisplay}`);
      
      // Rule snapshots and selections belong on verifier_rules, not member check JSON.
      const { ordinal_trait_snapshot, inscription_criteria, ...resultRule } = rule;
      return {
        isValid,
        status: isValid ? 'passed' : 'failed',
        userId,
        ruleId,
        address,
        rule: resultRule,
        ownershipDetails: this.ownershipSvc.checkDetails?.(rule, allowedAddresses, run),
        matchingAssetCount: assetCount,
        verificationDetails: {
          collection: rule.asset_type === 'tezos_nft' ? tezosRuleLabel(rule) : rule.asset_type === 'stamp' ? stampRuleLabel(rule) : rule.asset_type === 'counterparty' ? counterpartyRuleLabel(rule) : ['erc20','solana_token'].includes(rule.asset_type ?? '') ? tokenRuleScope(rule) : rule.inscription_criteria ? inscriptionRuleScope(rule) : rule.asset_type === 'ordinal' ? ordinalRuleScope(rule) : rule.asset_type === 'nft' ? nftRuleLabel(rule) : rule.slug || 'ALL',
          attributeKey: singleTrait(rule).key,
          attributeValue: singleTrait(rule).value,
          ...((ruleTraits(rule)?.conditions.length || 0) > 1 ? {traitFilter: ruleTraits(rule)} : {}),
          minItems: requiredDisplay,
          foundAssets: assetCount,
          ...(blockedWallets.length ? { blockedWallets } : {}),
        }
      };

    } catch (error) {
      if (!(error instanceof EthscriptionDataUnavailableError))
        Logger.error(`VerificationEngine: Error verifying user ${userId} with rule ${ruleId}:`, error.message);
      let ownershipDetails: OrdinalCheckDetails | undefined;
      try {
        if (checkedRule) ownershipDetails = this.ownershipSvc.checkDetails?.(checkedRule, checkedAddresses, run);
      } catch { /* Invalid configuration must still return an unavailable check. */ }
      return {
        isValid: false,
        status: 'unavailable',
        ...(error instanceof IncompleteEthscriptionTraitsError ? { matchingAssetCount: error.matchingAssets.size, matchingAssetsIncomplete: true } : {}),
        rule: checkedRule ? (({ ordinal_trait_snapshot, inscription_criteria, ...rule }) => rule)(checkedRule) : undefined,
        ownershipDetails,
        error: error.message || 'Unknown verification error',
        userId,
        ruleId,
        address
      };
    }
  }

  /**
   * Verify multiple rules for a user (bulk verification)
   * Optimized with parallel processing for better performance
   * 
   * @param userId - Discord user ID
   * @param ruleIds - Array of rule IDs to verify against
   * @param address - Ethereum address to verify
   * @returns Promise<BulkVerificationResult> with results for all rules
   */
  async verifyUserBulk(
    userId: string,
    ruleIds: (string | number)[],
    address: string,
    loadedRules?: VerifierRole[],
    sharedContext?: NftCheckContext
  ): Promise<BulkVerificationResult> {
    Logger.debug(`VerificationEngine: Starting bulk verification for user ${userId} with ${ruleIds.length} rules`);
    
    // Process all verifications in parallel for better performance
    const context: NftCheckContext = sharedContext || { checks: new Map() };
    const ruleEntries = await Promise.all([...new Set(ruleIds)].map(async id => [id, loadedRules
      ? loadedRules.find(rule => rule.id.toString() === id.toString())
      : await this.getRuleById(id)] as const));
    const allEntries = loadedRules
      ? expandRuleRoles(loadedRules.filter(r => ruleIds.some(id => String(id) === String(r.id)))).map(r => [r.id, r] as const)
      : ruleEntries.flatMap<readonly [string | number, VerifierRole | undefined]>(([id, rule]) => rule ? expandRuleRoles([rule]).map(r => [id, r] as const) : [[id, rule ?? undefined] as const]);
    const entries = allEntries.filter(([,rule]) => !rule || outputInVerificationScope(rule, context));
    const rules = entries.map(([, rule]) => rule).filter((rule): rule is VerifierRole => !!rule);
    // Scheduled contexts span many members. A numeric role for one member must
    // not force every later member onto a numbered (potentially paid) lookup.
    if (context.ordinalMode !== 'scheduled'
      && rules.some(rule => rule.asset_type === 'ordinal' && rule.inscription_criteria?.kind === 'numbers' && !rule.inscription_criteria.collection_slug)) context.ordinalNeedsNumbers = true;
    const timings = new Map<string, { startedAt: number; endedAt: number; rules: number }>();
    const ownershipChecks = new Map<string, Promise<VerificationResult>>();
    const verificationPromises = entries.map(([ruleId, rule]) => {
      const type = rule?.asset_type || 'ethscription';
      if (!timings.has(type)) timings.set(type, { startedAt: Date.now(), endedAt: 0, rules: 0 });
      const timing = timings.get(type)!;
      timing.rules++;
      const key = String(ruleId);
      if (!ownershipChecks.has(key)) ownershipChecks.set(key, this.verifyUser(userId, ruleId, address, context, rule));
      return ownershipChecks.get(key)!.then(result => ({
        ...result,
        // Independent results prevent combined-count qualification for one output
        // from changing another output that shares this ownership proof.
        ...(result.rule && rule ? {rule:{...result.rule,role_id:rule.role_id,role_name:rule.role_name}} : {}),
      })).finally(() => { timing.endedAt = Date.now(); });
    });
    
    const results = await Promise.all(verificationPromises);
    if (context.ordinalMode !== 'scheduled') {
      for (const [type, timing] of timings) {
        Logger.log(`Verification ownership: user=${userId}; asset=${type}; ${timing.endedAt - timing.startedAt}ms; rules=${timing.rules}`);
      }
    }
    await this.combineCounts(userId, address, results, context, rules);
    
    const validRules: VerifierRole[] = [];
    const invalidRules: VerifierRole[] = [];
    const matchingAssetCounts = new Map<string, AssetCount>();

    results.forEach(result => {
      if (result.isValid && result.rule) {
        validRules.push(result.rule);
        if (result.combinedAssetCount || result.matchingAssetCount) {
          matchingAssetCounts.set(result.ruleId.toString(), (result.combinedAssetCount ?? result.matchingAssetCount)!);
        }
      } else if (result.rule && result.status !== 'unavailable') {
        invalidRules.push(result.rule);
      }
    });

    return {
      userId,
      address,
      totalRules: ruleIds.length,
      validRules,
      invalidRules,
      matchingAssetCounts,
      results
    };
  }

  private async combineCounts(userId: string, address: string, results: VerificationResult[], context: NftCheckContext, rules: VerifierRole[]): Promise<void> {
    const groups = new Map<string, VerificationResult[]>();
    for (const result of results) {
      const rule = result.rule;
      if (!rule || isTokenAmountRule(rule)) continue;
      const key = JSON.stringify([rule.server_id, rule.role_id, rule.min_items || 1]);
      groups.set(key, [...(groups.get(key) || []), result]);
    }
    for (const group of groups.values()) {
      if (group.length < 2 || group.some(result => result.isValid)) continue;
      const domains = new Map<string, VerificationResult[]>();
      for (const result of group) {
        // Groups only hold results that have a rule (see the loop above).
        const domain = collectibleDomain(result.rule!);
        domains.set(domain, [...(domains.get(domain) || []), result]);
      }
      let total = 0n;
      let unavailable = false;
      for (const checks of domains.values()) {
        if (checks.length === 1) {
          const check = checks[0];
          if (check.status === 'unavailable' || check.error || check.ownershipDetails?.source === 'collection-upper-bound') {
            unavailable = true;
            if (check.matchingAssetsIncomplete && !context.freshExport) total += BigInt(check.matchingAssetCount || 0);
          }
          else total += BigInt(check.matchingAssetCount || 0);
          continue;
        }
        const owned = new Map<string, bigint>();
        for (const check of checks) {
          try {
            const addresses = await this.addressesForRun(userId, context, check.rule);
            const allowed = await this.walletBlocks.allowedAddresses(check.rule!.server_id, addresses, context);
            const assets = await this.ownershipSvc.matchingAssets(rules.find(rule => rule.id.toString() === check.ruleId.toString()) || check.rule!, allowed, context);
            for (const [id, copies] of assets) {
              // ERC-1155 copies count, but overlapping rules must not add the same copies twice.
              if (copies > (owned.get(id) || 0n)) owned.set(id, copies);
            }
          } catch (error) {
            unavailable = true;
            if (error instanceof IncompleteEthscriptionTraitsError && !context.freshExport) {
              for (const [id, copies] of error.matchingAssets) {
                if (copies > (owned.get(id) || 0n)) owned.set(id, copies);
              }
            }
          }
        }
        for (const count of owned.values()) total += count;
      }
      const passed = total >= BigInt(group[0].rule!.min_items || 1);
      for (const result of group) {
        result.isValid = passed;
        result.status = passed ? 'passed' : unavailable ? 'unavailable' : 'failed';
        result.combinedAssetCount = serializeAssetCount(total);
        result.combinedRuleIds = group.map(check => check.ruleId);
        if (passed) delete result.error;
        else if (unavailable) result.error = 'Combined ownership check is temporarily unavailable.';
      }
    }
  }

  private addressesForRun(userId: string, context: NftCheckContext, rule?: VerifierRole): Promise<string[]> {
    const reads = context.userAddresses ||= new Map();
    if (rule && (isSolanaRule(rule) || isTezosRule(rule))) {
      const type = isSolanaRule(rule) ? 'solana' : 'tezos';
      const key = `${userId}:${type}`;
      if (!reads.has(key)) reads.set(key, this.userAddressService.getUserAddresses(userId, type));
      return reads.get(key);
    }
    const chainId = rule ? (['ordinal','stamp','counterparty'].includes(rule.asset_type ?? '') ? 0 : rule.chain_id || 1) : undefined;
    const key = chainId === undefined ? userId : `${userId}:${chainId}`;
    if (!reads.has(key)) reads.set(key, this.userAddressService.getUserAddresses(userId, undefined, chainId));
    return reads.get(key);
  }

  /**
   * Fetch rule by ID from database
   * 
   * @param ruleId - Rule ID (string or number)
   * @returns Promise<VerifierRole | null>
   */
  async evaluateRole(userId: string, serverId: string, roleId: string, context?: NftCheckContext, loadedRules?: VerifierRole[]): Promise<{ status: 'passed' | 'failed' | 'unavailable'; results: VerificationResult[] }> {
    const rules = expandRuleRoles(loadedRules || await this.dbSvc.getRoleMappings(serverId)).filter(rule => rule.server_id === serverId && rule.role_id === roleId);
    return this.evaluateRoleRules(userId, rules, context);
  }

  /** Role moves grant through the changed channel/count group, not unrelated paths. */
  async evaluateRuleGroup(userId: string, rule: VerifierRole, context?: NftCheckContext): Promise<{ status: 'passed' | 'failed' | 'unavailable'; results: VerificationResult[] }> {
    const rules = ['erc20','solana_token'].includes(rule.asset_type ?? '') ? [rule] : expandRuleRoles(await this.dbSvc.getRoleMappings(rule.server_id)).filter(candidate =>
      candidate.role_id === rule.role_id && candidate.channel_id === rule.channel_id && !['erc20','solana_token'].includes(candidate.asset_type)
      && (candidate.min_items || 1) === (rule.min_items || 1));
    return this.evaluateRoleRules(userId, rules, context);
  }

  private async evaluateRoleRules(userId: string, rules: VerifierRole[], context?: NftCheckContext): Promise<{ status: 'passed' | 'failed' | 'unavailable'; results: VerificationResult[] }> {
    const allRules = rules;
    rules = rules.filter(rule => outputInVerificationScope(rule, context));
    const partial = rules.length < allRules.length;
    if (!rules.length) return { status: partial ? 'unavailable' : 'failed', results: [] };
    const addresses = context ? await this.addressesForRun(userId, context) : await this.userAddressService.getUserAddresses(userId);
    const proven = context?.provenAddresses?.get(userId);
    if (!addresses.length && !proven) return { status: partial ? 'unavailable' : 'failed', results: [] };
    // Both branches assign it: the tier loop always runs at least once for non-empty rules.
    let checked!: BulkVerificationResult;
    if (context?.bulkGrantOnly) {
      const tiers = [...new Set(rules.map(checkPriority))].sort((a,b) => a-b);
      for (const tier of tiers) {
        const included = rules.filter(rule => checkPriority(rule) <= tier);
        // Keep prior contributions for cross-network combined thresholds. Reads
        // within a tier remain parallel and earlier provider results are reused.
        checked = await this.verifyUserBulk(userId, included.map(rule => rule.id), proven || addresses[0], included, context);
        if (checked.validRules.length) return { status: 'passed', results: checked.results };
      }
    } else {
      checked = await this.verifyUserBulk(userId, rules.map(rule => rule.id), proven || addresses[0], rules, context);
    }
    return {
      status: checked.results.some(result => result.isValid) ? 'passed'
        : partial || checked.results.some(result => result.status === 'unavailable' || result.error) ? 'unavailable' : 'failed',
      results: checked.results,
    };
  }

  private async getRuleById(ruleId: string | number): Promise<VerifierRole | null> {
    try {
      const ruleIdStr = typeof ruleId === 'number' ? ruleId.toString() : ruleId;
      return await this.dbSvc.getRuleById(ruleIdStr);
    } catch (error) {
      Logger.error(`VerificationEngine: Error fetching rule ${ruleId}:`, error);
      return null;
    }
  }
}

/**
 * VerificationResult - Comprehensive verification outcome
 * 
 * Unified result interface that provides consistent data structure
 * for all verification results.
 * 
 * @interface VerificationResult
 * @property isValid - Whether the verification passed or failed
 * @property userId - Discord user ID that was verified
 * @property ruleId - Rule ID that was applied (string or number)
 * @property address - Ethereum address that was verified
 * @property rule - Full rule object that was applied (optional)
 * @property matchingAssetCount - Number of assets that matched the rule criteria (optional)
 * @property error - Error message if verification failed (optional)
 * @property verificationDetails - Detailed breakdown of verification criteria and results (optional)
 */
export interface VerificationResult {
  ownershipDetails?: OrdinalCheckDetails;
  isValid: boolean;
  status?: 'passed' | 'failed' | 'unavailable';
  userId: string;
  ruleId: string | number;
  address: string;
  rule?: VerifierRole;
  matchingAssetCount?: AssetCount;
  /** Matching count is a proven lower bound while some metadata is unavailable. */
  matchingAssetsIncomplete?: boolean;
  combinedAssetCount?: AssetCount;
  combinedRuleIds?: (string | number)[];
  error?: string;
  verificationDetails?: {
    collection: string;
    attributeKey: string;
    attributeValue: string;
    traitFilter?: ReturnType<typeof ruleTraits>;
    minItems: AssetCount;
    foundAssets: AssetCount;
    blockedWallets?: string[];
  };
  // Multi-wallet specific properties
  verifiedAddress?: string; // The specific address that passed verification
  totalAddressesChecked?: number; // Total number of addresses checked
}

/**
 * BulkVerificationResult - Results for verifying multiple rules at once
 * 
 * Provides comprehensive results when verifying a user against multiple
 * verification rules simultaneously. Useful for bulk operations and
 * determining all roles a user should have.
 * 
 * @interface BulkVerificationResult
 * @property userId - Discord user ID that was verified
 * @property address - Ethereum address that was verified
 * @property totalRules - Total number of rules that were checked
 * @property validRules - Array of rules that the user passed verification for
 * @property invalidRules - Array of rules that the user failed verification for
 * @property matchingAssetCounts - Map of rule IDs to number of matching assets
 * @property results - Array of individual VerificationResult objects for each rule
 */
export interface BulkVerificationResult {
  userId: string;
  address: string;
  totalRules: number;
  validRules: VerifierRole[];
  invalidRules: VerifierRole[];
  matchingAssetCounts: Map<string, AssetCount>;
  results: VerificationResult[];
}

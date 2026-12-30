import { checkFamily } from '@/utils/check-priority.util';
import { ruleInVerificationScope } from '@/utils/combined-scope.util';
import { WalletCheckService } from './wallet-check.service';
import { StampsOwnershipService } from './stamps-ownership.service';
import { CounterpartyOwnershipService } from './counterparty-ownership.service';
import { isBitcoinAddress } from '@/utils/wallet-address.util';
import { SolanaOwnershipService } from './solana-ownership.service';
import { isSolanaRule } from '@/utils/solana-rule.util';
import { isTezosRule } from '@/utils/tezos-rule.util';
import { isTezosAddress } from '@/utils/tezos.util';
import { TezosOwnershipService } from './tezos-ownership.service';
import { IncompleteEthscriptionTraitsError } from '@/utils/ethscription-traits.util';
import { Erc20OwnershipService } from './erc20-ownership.service';
import { Injectable } from '@nestjs/common';
import { VerifierRole } from '@/models/verifier-role.interface';
import { DataService } from './data.service';
import { NftCheckContext, NftOwnershipService } from './nft-ownership.service';
import { OrdinalsOwnershipService } from './ordinals-ownership.service';
import { inscriptionCriteria } from '@/utils/inscription-rule.util';
import { EthscriptionsOwnershipService } from './ethscriptions-ownership.service';

@Injectable()
export class AssetOwnershipService {
  constructor(private readonly dataSvc: DataService, private readonly nftSvc: NftOwnershipService,
    private readonly ordinalsSvc?: OrdinalsOwnershipService,
    private readonly ethscriptionsSvc?: EthscriptionsOwnershipService,
    private readonly tokensSvc?: Erc20OwnershipService,
    private readonly solanaSvc?: SolanaOwnershipService,
    private readonly stampsSvc?: StampsOwnershipService,
    private readonly walletChecks?: WalletCheckService,
    private readonly counterpartySvc?: CounterpartyOwnershipService,
    private readonly tezosSvc?: TezosOwnershipService) {}

  checkDetails(rule: VerifierRole, addresses: string[], context: NftCheckContext) {
    if (rule.asset_type === 'ordinal') return this.ordinalsSvc?.checkDetails(rule, addresses.filter(address => address.length === 62 && /^bc1p/i.test(address)), context);
  }

  async matchingAssets(rule: VerifierRole, addresses: string[], context: NftCheckContext): Promise<Map<string, bigint>> {
    if (!ruleInVerificationScope(rule, context)) throw new Error('Rule is outside the selected wallet family.');
    if(context.bulkCheckFamilies && !context.bulkCheckFamilies.has(checkFamily(rule))) throw new Error('Rule is outside the selected networks.');
    if(this.walletChecks)addresses=await this.walletChecks.allowed(rule,addresses,context);
    if (rule.asset_type === 'stamp') {
      if (!this.stampsSvc) throw new Error('Bitcoin Stamps verification is not configured.');
      return this.stampsSvc.matchingAssets(rule, addresses.filter(isBitcoinAddress), context);
    }
    if (rule.asset_type === 'counterparty') {
      if (!this.counterpartySvc) throw new Error('Counterparty verification is not configured.');
      return this.counterpartySvc.matchingAssets(rule, addresses.filter(isBitcoinAddress), context);
    }
    if (isSolanaRule(rule)) {
      if (!this.solanaSvc) throw new Error('Solana verification is not configured.');
      return this.solanaSvc.matchingAssets(rule, addresses.filter(address => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)), context);
    }
    if (isTezosRule(rule)) {
      if (!this.tezosSvc) throw new Error('Tezos verification is not configured.');
      return this.tezosSvc.matchingAssets(rule, addresses.filter(isTezosAddress), context);
    }
    if (rule.asset_type === 'ordinal') {
      if (!this.ordinalsSvc) throw new Error('Ordinals verification is not configured.');
      return this.ordinalsSvc.matchingAssets(rule, addresses.filter(address => address.length === 62 && /^bc1p/i.test(address)), context);
    }
    const evm = addresses.filter(address => /^0x[0-9a-f]{40}$/i.test(address));
    if (!evm.length) return new Map();
    if (rule.asset_type === 'nft') return this.nftSvc.matchingAssets(rule, evm, context);
    const criteria = inscriptionCriteria(rule);
    if (criteria && !this.ethscriptionsSvc) throw new Error('Ethscriptions verification is not configured.');
    const ids = criteria ? await this.ethscriptionsSvc!.matchingIds(evm, criteria, context)
      : rule.trait_filter !== undefined
        ? await this.dataSvc.matchingAssetIdsWithCriteria(evm, rule.slug || 'ALL', 'ALL', 'ALL', 1, context, rule.trait_filter)
        : await this.dataSvc.matchingAssetIdsWithCriteria(evm, rule.slug || 'ALL', rule.attribute_key || 'ALL', rule.attribute_value || 'ALL', 1, context);
    return new Map(ids.map(id => [id.toLowerCase(), 1n]));
  }

  async finishWalletChecks(context:NftCheckContext):Promise<void> {await this.walletChecks?.finish(context);}

  async count(rule: VerifierRole, addresses: string[], context?: NftCheckContext): Promise<bigint> {
    const run:NftCheckContext=context||{checks:new Map()};
    if (!ruleInVerificationScope(rule, run)) throw new Error('Rule is outside the selected wallet family.');
    if(run.bulkCheckFamilies && !run.bulkCheckFamilies.has(checkFamily(rule))) throw new Error('Rule is outside the selected networks.');
    const active=this.walletChecks?await this.walletChecks.allowed(rule,addresses,run):addresses;
    const count=await this.countInternal(rule,active,run);
    if(this.walletChecks)try{await this.walletChecks.observe(rule,active,count,run,(candidate,address)=>this.countInternal(candidate,[address],run));}
    catch { /* Unavailable checking metadata never becomes evidence of empty holdings. */ }
    return count;
  }

  private async countInternal(rule: VerifierRole, addresses: string[], context?: NftCheckContext): Promise<bigint> {
    if (rule.asset_type === 'stamp') {
      if (!this.stampsSvc) throw new Error('Bitcoin Stamps verification is not configured.');
      return this.stampsSvc.count(rule, addresses.filter(isBitcoinAddress), context);
    }
    if (rule.asset_type === 'counterparty') {
      if (!this.counterpartySvc) throw new Error('Counterparty verification is not configured.');
      return this.counterpartySvc.count(rule, addresses.filter(isBitcoinAddress), context);
    }
    if (isSolanaRule(rule)) {
      if (!this.solanaSvc) throw new Error('Solana verification is not configured.');
      return this.solanaSvc.count(rule, addresses.filter(address => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)), context);
    }
    if (isTezosRule(rule)) {
      if (!this.tezosSvc) throw new Error('Tezos verification is not configured.');
      return this.tezosSvc.count(rule, addresses.filter(isTezosAddress), context);
    }
    if (rule.asset_type === 'ordinal') {
      if (!this.ordinalsSvc) throw new Error('Ordinals verification is not configured.');
      return this.ordinalsSvc.count(rule, addresses.filter(address => address.length === 62 && /^bc1p/i.test(address)), context);
    }
    const evmAddresses = addresses.filter(address => /^0x[0-9a-f]{40}$/i.test(address));
    if (!evmAddresses.length) return BigInt(0);
    if (rule.asset_type === 'erc20') {
      if (!this.tokensSvc) throw new Error('Token verification is not configured.');
      return this.tokensSvc.count(rule, evmAddresses, context);
    }
    if (rule.asset_type === 'nft') return this.nftSvc.count(rule, evmAddresses, context);
    const criteria = inscriptionCriteria(rule);
    if (criteria) {
      if (!this.ethscriptionsSvc) throw new Error('Specific Ethscription verification is not configured.');
      const wallets = [...new Set(evmAddresses.map(address => address.toLowerCase()))].sort();
      const run = context || { checks: new Map() };
      const key = JSON.stringify(['ethscription', criteria, wallets]);
      if (!run.checks.has(key)) run.checks.set(key, this.ethscriptionsSvc.countSelection(wallets, criteria, run));
      return run.checks.get(key);
    }
    if (rule.trait_filter !== undefined) {
      try {
        return BigInt((await this.matchingAssets(rule, evmAddresses, context || { checks: new Map() })).size);
      } catch (error) {
        if (error instanceof IncompleteEthscriptionTraitsError && !context?.freshExport) {
          const known = BigInt(error.matchingAssets.size);
          if (known >= BigInt(rule.min_items || 1)) return known;
        }
        throw error;
      }
    }
    try {
      const count = await this.dataSvc.checkAssetOwnershipWithCriteria(
        [...new Set(evmAddresses.map(address => address.toLowerCase()))],
        rule.slug || 'ALL', rule.attribute_key || 'ALL', rule.attribute_value || 'ALL', 1,
        context,
      );
      return BigInt(count);
    } catch (error) {
      // A partial count (an ALL rule after a Floored failure) can still prove a pass.
      if (error instanceof IncompleteEthscriptionTraitsError && !context?.freshExport) {
        const known = BigInt(error.matchingAssets.size);
        if (known >= BigInt(rule.min_items || 1)) return known;
      }
      throw error;
    }
  }
}

/** Assets from separate protocols/chains/contracts cannot overlap. */
export function collectibleDomain(rule: VerifierRole): string {
  if (rule.asset_type === 'solana_nft') return 'solana:mainnet';
  // Tezos holdings are keyed "contract:tokenId", so overlapping contract and artist rules count a token once.
  if (rule.asset_type === 'tezos_nft') return 'tezos:mainnet';
  // Stamps are Counterparty assets; both key holdings by asset, so overlaps count once.
  if (rule.asset_type === 'stamp' || rule.asset_type === 'counterparty') return 'counterparty';
  if (rule.asset_type === 'nft') return `nft:${rule.chain_id}:${rule.contract_address?.toLowerCase()}`;
  return rule.asset_type || 'ethscription';
}

import { validateContractAddress, ValidationResult } from '@taquito/utils';
import { NftRuleFields } from '@/models/verifier-role.interface';
import { parseTokenIds } from './nft-rule.util';
import { normalizeTezosAddress } from './tezos.util';
import { ruleTraits, traitFilterLabel } from './trait-filter.util';

/** Rule types checked against Tezos wallets. Only `tezos_nft` can be created so far. */
export const TEZOS_ASSET_TYPES: string[] = ['tezos_nft', 'tezos_token'];
const CONTRACT = /^KT1[1-9A-HJ-NP-Za-km-z]{33}$/;

/**
 * A Tezos NFT scope: a contract (optionally narrowed to token IDs), or an
 * artist (the account that minted the tokens), optionally within one contract.
 * Token IDs are sorted numeric strings, stored like EVM NFT token IDs.
 */
export interface TezosCriteria { contract?: string; creator?: string; token_ids?: string[] }

/** What the Control Room and Discord send: token IDs may still be a list or range text. */
export interface TezosRuleInput { contract?: string; creator?: string; token_ids?: string | string[] }

export function isTezosContract(value: unknown): value is string {
  return typeof value === 'string' && CONTRACT.test(value) && validateContractAddress(value) === ValidationResult.VALID;
}

export function isTezosRule(rule: { asset_type?: string | null }): boolean {
  return TEZOS_ASSET_TYPES.includes(rule.asset_type ?? '');
}

/** Validates and orders a scope. Throws a message an admin can act on. */
export function tezosCriteria(input: unknown): TezosCriteria {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Choose a Tezos contract or artist address.');
  const raw = input as Record<string, unknown>;
  if (Object.keys(raw).some(key => !['contract', 'creator', 'token_ids'].includes(key))) throw new Error('Tezos rules use a contract, token IDs and an artist address only.');
  const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const contract = text(raw.contract), creator = text(raw.creator);
  if (raw.contract !== undefined && !contract) throw new Error('Enter the Tezos contract address (KT1…).');
  if (raw.creator !== undefined && !creator) throw new Error('Enter the artist’s Tezos address (tz…).');
  if (!contract && !creator) throw new Error('Choose a Tezos contract or artist address.');
  if (contract && !isTezosContract(contract)) throw new Error('Use a Tezos contract address (KT1…).');
  const criteria: TezosCriteria = {};
  if (contract) criteria.contract = contract;
  if (creator) {
    try { criteria.creator = normalizeTezosAddress(creator); }
    catch { throw new Error('Use the artist’s Tezos account address (tz1, tz2, tz3 or tz4).'); }
  }
  const ids = raw.token_ids;
  const listed = Array.isArray(ids) ? ids.join(',') : typeof ids === 'string' ? ids.trim() : ids == null ? '' : undefined;
  if (listed === undefined) throw new Error('Token IDs must be numbers, a comma-separated list, or a range such as 0-99.');
  if (listed) {
    if (!contract) throw new Error('Token IDs need the contract they belong to.');
    if (creator) throw new Error('Use token IDs or an artist address, not both.');
    criteria.token_ids = parseTokenIds(listed);
  }
  return criteria;
}

const short = (value: string) => `${value.slice(0, 7)}…${value.slice(-4)}`;

function idsLabel(ids: string[]): string {
  const sequential = ids.length > 1 && ids.every((id, index) => BigInt(id) === BigInt(ids[0]) + BigInt(index));
  if (sequential) return `IDs ${ids[0]}–${ids[ids.length - 1]}`;
  return ids.length <= 8 ? `ID${ids.length > 1 ? 's' : ''} ${ids.join(', ')}` : `${ids.slice(0, 5).join(', ')}, … (${ids.length} IDs)`;
}

/** For example "Tezos: DOS Punks · IDs 1–50" or "Tezos: work by artist.tez". */
export function tezosRuleLabel(rule: Pick<NftRuleFields, 'tezos_criteria' | 'collection_name' | 'trait_filter' | 'attribute_key' | 'attribute_value'>): string {
  const c = tezosCriteria(rule.tezos_criteria);
  const name = rule.collection_name || undefined;
  const parts = [c.creator
    ? `Tezos: work by ${name || short(c.creator)}${c.contract ? ` in ${short(c.contract)}` : ''}`
    : `Tezos: ${name || short(c.contract!)}`];
  if (c.token_ids) parts.push(idsLabel(c.token_ids));
  if (ruleTraits(rule)) parts.push(traitFilterLabel(rule));
  return parts.join(' · ');
}

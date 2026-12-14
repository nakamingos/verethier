import { normalizeCollectionSlug, normalizeCriteriaOption, matchCaseInsensitive, ethscriptionCatalogSlug } from '@/utils/collection-input.util';
import { Logger } from '@nestjs/common';
import type { DataService } from '../../data.service';

/**
 * Rule Validation Utilities
 *
 * Common validation functions for rule creation and management
 */

/**
 * Formats attribute key/value pairs for display
 */
export function formatAttribute(key: string, value: string): string {
  if (key !== 'ALL' && value !== 'ALL') return `${key}=${value}`;
  if (key !== 'ALL' && value === 'ALL') return `${key} (any value)`;
  if (key === 'ALL' && value !== 'ALL') return `ALL=${value}`;
  return 'ALL';
}

export async function resolveEthscriptionSlug(dataSvc: DataService, input: string): Promise<string | undefined> {
  const normalized = normalizeCollectionSlug(input);
  if (!normalized || normalized === 'all') return 'ALL';
  return matchCaseInsensitive(await dataSvc.getCatalogSlugs(), ethscriptionCatalogSlug(normalized));
}

export interface EthscriptionCriteriaValidation {
  isValid: boolean;
  message: string;
  criteria?: { slug: string; attributeKey: string; attributeValue: string };
}

export async function validateEthscriptionCriteria(dataSvc: DataService, slug: string, attributeKey: string, attributeValue: string): Promise<EthscriptionCriteriaValidation> {
  slug = normalizeCollectionSlug(slug) || 'all';
  attributeKey = normalizeCriteriaOption(attributeKey);
  attributeValue = normalizeCriteriaOption(attributeValue);
  if (slug.includes(',')) return {
    isValid: false,
    message: 'Use one collection per rule. Add another rule with the same role and minimum to combine holdings.'
  };
  try {
    const canonicalSlug = await resolveEthscriptionSlug(dataSvc, slug);
    if (!canonicalSlug) return { isValid: false, message: `Collection "${slug}" isn't a known Ethscriptions collection.` };
    slug = canonicalSlug;
    if (attributeKey !== 'ALL') {
      const keys = await dataSvc.getAttributeKeys(slug);
      const canonicalKey = matchCaseInsensitive(keys, attributeKey);
      if (!canonicalKey) return { isValid: false, message: `Attribute key "${attributeKey}" does not exist for collection "${slug}".` };
      attributeKey = canonicalKey;
    }
    if (attributeValue !== 'ALL') {
      if (attributeKey === 'ALL') return {
        isValid: false, message: 'Cannot specify an attribute value without specifying an attribute key first.'
      };
      const values = await dataSvc.getAllAttributeValues(attributeKey, slug);
      const canonicalValue = matchCaseInsensitive(values, attributeValue);
      if (!canonicalValue) return { isValid: false, message: `Attribute value "${attributeValue}" does not exist for attribute key "${attributeKey}" in collection "${slug}".` };
      attributeValue = canonicalValue;
    }
    return { isValid: true, message: '', criteria: { slug, attributeKey, attributeValue } };
  } catch (error) {
    Logger.error('Error validating input combinations:', error);
    return { isValid: false, message: 'Error validating options against database. Please try again.' };
  }
}

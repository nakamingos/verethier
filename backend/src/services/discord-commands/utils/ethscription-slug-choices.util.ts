/**
 * A collection in the Ethscriptions catalog. `inUse` marks collections Bouncer rules
 * use; `marketplace` marks Mingo Mart's.
 */
export interface EthscriptionCatalogEntry { slug: string; name: string; marketplace?: boolean; inUse?: boolean }

/**
 * Up to 25 slug suggestions. Typed text matches the slug or the collection name;
 * prefix matches come first; within each group, collections in use lead, then
 * Mingo Mart's, then the rest.
 * The saved value is always the slug.
 */
export function ethscriptionSlugChoices(
  catalog: readonly EthscriptionCatalogEntry[],
  query: string,
): { name: string; value: string }[] {
  const text = query.trim().toLowerCase();
  const plain = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const compact = plain(text);
  const score = (entry: { slug: string; name: string }) => {
    if (!text) return 2;
    const slug = entry.slug.toLowerCase(), name = entry.name.toLowerCase();
    if (slug.startsWith(text) || name.startsWith(text)) return 0;
    if (slug.includes(text) || name.includes(text) || (compact && (plain(slug).includes(compact) || plain(name).includes(compact)))) return 1;
    return -1;
  };
  const tier = (entry: EthscriptionCatalogEntry) => (entry.inUse ? 0 : entry.marketplace ? 1 : 2);
  return catalog
    .map(entry => ({ entry, rank: score(entry) }))
    .filter(item => item.rank >= 0)
    .sort((a, b) => a.rank - b.rank || tier(a.entry) - tier(b.entry) || a.entry.name.localeCompare(b.entry.name) || a.entry.slug.localeCompare(b.entry.slug))
    .slice(0, 25)
    .map(({ entry }) => {
      const label = entry.name.toLowerCase() === entry.slug.toLowerCase() ? entry.slug : `${entry.name} · ${entry.slug}`;
      return { name: label.length > 100 ? `${label.slice(0, 99)}…` : label, value: entry.slug };
    });
}

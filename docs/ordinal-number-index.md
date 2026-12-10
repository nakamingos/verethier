# Ordinals inscription number index

Ordinals rules that list inscription **numbers** without an ord.net collection cannot be checked by ord.net. Before this index, each check listed every Bitcoin wallet the member had saved, on Ordiscan or Xverse, because only a full numbered listing shows which numbers a wallet holds. On Xverse that costs one billed request per 25 inscriptions in each wallet.

An inscription number always refers to the same inscription ID. Bouncer now learns each number's ID once and stores it in `ordinal_inscription_numbers`. Ordiscan stays the first choice: while Ordiscan can answer, rules are checked by listing wallets on Ordiscan as before. When Ordiscan cannot answer (no key, a cooldown, or an exhausted monthly allowance) and every number in a rule is known, the rule is checked with the Xverse batch owner lookup (`/v1/inscriptions/batch`) instead of listing each wallet on Xverse. One request covers 25 IDs for any number of wallets, and the result is shared by every rule in the same check.

## Which rules use it

- Number rules without an ord.net collection, with at most 100 inscriptions. Larger selections keep the wallet-listing path.
- Explicit ID rules without a collection, with at most 100 IDs, while neither Ordiscan nor Subfrost (if configured) can list wallets.
- Combined-minimum groups and exports use the same batch, so matching IDs still deduplicate across rules.

Collection rules and collection-scoped selections are unchanged; they use ord.net.

## How numbers are learned

1. **On rule save:** a new or edited number rule looks up its unknown numbers through Ordiscan's `/v1/inscription/{number}` in the background. Saving never waits for it or fails because of it.
2. **Hourly backfill:** at minute 20 (UTC), saved rules that are not fully indexed are resolved through Ordiscan, at most 60 lookups per run. A run stops at the first failure, such as an exhausted monthly allowance, and tries again the next hour.
3. **From wallet listings:** whenever a check still lists a wallet with numbers, the pairs inside that rule's selection are saved.

Ordiscan lookups go through the same paced queue and monthly allowance counter as Ordiscan wallet listings. The usage log reports them as `number-lookup`.

## Saving ID rules

An ID rule without a collection can list at most 125 IDs; longer lists need an ord.net collection. Saving confirms every ID exists on Ordiscan (`/v1/inscription/{id}`, one call each, reported as `id-lookup`), and an ID Ordiscan does not know is rejected by name. Xverse is used only as the fallback when Ordiscan cannot answer. A backend with either `ORDISCAN_API_KEY` or `XVERSE_API_KEY` can save these rules.

## Failure behavior

Until every number in a rule is known, the rule uses the existing wallet-listing path. If the table cannot be read, checks also fall back to listing. If the Xverse batch fails, for example when Xverse is out of credits, the check lists wallets instead (Ordiscan first) and the batch is skipped for 15 minutes. Database misses are rechecked after five minutes. A lookup answer whose number or ID does not match is rejected. Pairs that would map two numbers to one ID are not trusted.

## Migration

`backend/supabase/migrations/20261208010000_ordinal_inscription_numbers.sql` adds the table. The service role is the only role with access. No existing rules change. Applied to production on December 8, 2026 after a backup and local rehearsal. If the code is deployed before the migration, learned IDs are kept in memory only and are learned again after a restart.

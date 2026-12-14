# Verification incident notes — November 2026

A record of reported verification problems, their diagnosis and fixes. All fixes described here are released.

## Mobile browser storage

An iPhone/Safari-style wallet picker reported `Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.` This is browser storage used by the wallet connection SDK, not Bouncer's Supabase database.

The installed `idb-keyval` 6.2.1 cached its database connection indefinitely. The upstream 6.2.2 patch resets the cached connection when the browser reports an unexpected close. The frontend resolution pins 6.2.2 across the wallet dependencies without changing AppKit/WalletConnect versions or clearing saved storage. The wallet error bridge also gives reload/reconnect guidance when this failure is reported.

`npm run test:storage-smoke` uses real Chromium IndexedDB and models the unexpected-close event. The same test reproduced the exact reported error with the cached 6.2.1 source and passes with 6.2.2, retaining the synthetic session and concurrent reads/writes. This tests the recovery path, not an actual iPhone or every possible storage-initialization failure. No signatures are retried automatically.

Upstream: [6.2.2 createStore implementation](https://github.com/jakearchibald/idb-keyval/blob/v6.2.2/src/index.ts).

## Desktop verification and privacy/error overlap

The reported “missing those offers. Normal Bouncer verification and role checks still work.” is existing privacy explanatory text. It is not an application error message. The old desktop step panel had a fixed height and absolutely positioned content; privacy disclosures could grow past it, so the notification overlapped the disclosure text.

The active step now participates in normal flow at all widths. Inactive steps are hidden, error messages use an alert live region and long error text can wrap. Browser regression cases verify an API failure appears after the complete panel at 1280, 768, 393 and 320px, leaves signing available, and does not request another signature automatically.

The repeated desktop verification failure itself is not diagnosed by that screenshot. Await the affected wallet/browser and the actual error once readable. Do not treat the privacy sentence as a backend eligibility or privacy-consent rejection.

## Verification failure displayed as OK

A subsequent screenshot from the affected desktop member shows the error below the complete panel, confirming the overlap is absent in that capture. The member is using Rabby on Chrome; the exact browser/extension versions and whether the notification appeared after signature approval are not yet known.

The verification error handler fell back to the HTTP `statusText` when the response lacked a usable error message. That label can be `OK` even when HttpClient rejects the response. Unit regressions reproduced `OK` for error statuses with missing messages; a real Chromium regression reproduced the exact `OK` notification after a synthetic signature when the mocked endpoint returned HTTP 200 with plain-text `OK` instead of JSON. These are demonstrated ways to trigger the misleading text, not proof of the affected member's actual response.

The error handler now preserves meaningful server messages and rate-limit guidance, explains network failures and unreadable HTTP 2xx responses, and includes the HTTP status for otherwise unexplained failures. Status labels, bare `OK` and HTML error pages are not used as explanations. The same HTTP handling covers Bitcoin/Solana challenge failures. Wallet signing errors retain their existing messages. The change does not retry signatures or change ownership/authentication decisions.

The error-message fix was pushed to `main` in `f7073dc`. A subsequent screenshot shows a generic backend failure rather than the HTTP status label. The database investigation below identifies an explicit restriction affecting this wallet.

## Linked database follow-up: explicit wallet restriction

Read-only inspection of the linked production database on November 7 found an existing block for the wallet shown in the affected member's screenshots, in the same community. No recent proof or privacy-choice event was present for that member. The database migrations, wallet-link function signature and grants, and wallet sequence were present; no database changes were made. The address, identity and private administrative reason are intentionally omitted from these repository notes.

`WalletBlockService.assertAllowed` rejects the blocked address before the EVM nonce is consumed, privacy choices are saved or the wallet proof is updated. Its fixed `WALLET_BLOCKED` explanation was not recognized by the API controller and became the generic HTTP 500 message shown in the new screenshot. A production-mode controller regression reproduced that exact conversion. The existing restriction is a definite obstacle to verification; the database inspection does not reconstruct every detail of the member's individual HTTP request.

The controller now returns HTTP 403 with only the existing fixed public explanation: “This wallet has been blocked from verification in this server. Contact a server administrator.” The exact constant must match; unexpected appended details still receive the generic response. Administrative block notes remain private. Restriction checks, stored blocks and verification decisions are unchanged.

## MetaMask domain warning

The member confirmed the production domain. The operator independently reproduced the warning and reports it during both connecting and signing. The private verification token was not used for reputation checks or included in documentation.

MetaMask's public checker said the domain was not blocked; there was no direct domain/parent match in the public static configuration. The public HTML and two entry scripts matched the expected local production artifacts. MetaMask also uses separate live reputation checks, which returned 403 to this investigation. The reason for the member's warning remains unconfirmed; there is no application-side switch that should suppress wallet security warnings.

The exact screenshot text matches MetaMask's current upstream trust-signal modal. The connection gate displays it when the hostname's URL-scan cache recommends blocking. Signature confirmations also read the same origin trust state, so a hostname classification can explain alerts at both stages. This narrows the investigation; it does not identify the classification's underlying reason or rule out another signature-specific alert. The operator reports Chrome 155.0.8059.39 (Official Build), x86_64, and MetaMask 13.55.0. The same source paths were checked against the v13.55.0 tag. The supplied connection and signing text explicitly labels the site malicious; the typed-data schema matches the expected Ethereum `Verification` message. No provider-specific reason was included. Personal identifiers and nonce values were not retained. Source references and sanitized details are preserved in the review draft.

The original support drafts have been retired. The [domain reputation review](blockaid-domain-review.md) preserves the investigation and appeal context.

Railway's [November 4–5 incident](https://status.railway.com/incident/QBCLHG1V) reports IP-reputation blocks following traffic with forged Railway source addresses. This is a plausible lead for the MetaMask review, not a confirmed cause of its hostname classification. The report now asks MetaMask to check for that connection. An authorized submission attempt could not reach the support messenger because it excludes automated/headless browsers. That automated attempt did not send a review message or receive a case number. The operator subsequently reported creating a MetaMask support ticket. In a later response shared by the operator, Blockaid stated that it reviewed the live connection/signing flow and classified the hostname as benign; propagation to individual wallets was not independently confirmed.

## Deleted Discord roles

Previously earned-role history can remain after a Discord role is deleted. Removal is idempotent: a fresh member without the role, a missing role result, or Discord's explicit Unknown Role response already satisfies removal. These cases retain the history without a Discord write or a fabricated removal event. Permission and transport failures still retain assignments for retry. Add/grant handling continues to require an existing role.

Tests cover absent roles on fresh members, deletion races, explicit Unknown Role responses and transient lookup/removal failures. No historical assignments are deleted.

## Ethscriptions provider failure diagnostics

Global numbered Ethscription rules read complete direct and marketplace-escrow inventories through the protocol API. They use 50-item pages, a 1,000-item inventory safety limit and a serialized request queue. Requests waiting more than 45 seconds are rejected; upstream requests have a ten-second timeout and up to three attempts. Queue expiry, HTTP failures, invalid JSON, malformed records, ownership mismatches and incomplete pagination all remain unavailable results rather than false zero holdings.

Sanitized server warnings now distinguish these failure classes without including wallet addresses, request URLs, raw exceptions or response bodies. The member-facing message stays generic. Earlier generic logs cannot establish which failure class occurred retrospectively; a successful health probe later does not prove the provider was healthy at the earlier failure time. Priority-tier evaluation can log the same cached failed requirement again when trying later alternatives; that does not establish another upstream request.

The diagnostic changes preserve existing request pacing, retries, inventory bounds, role-retention behavior and dormancy safeguards. Replaying a member's wallet against an external provider requires authorization; three affected wallets were replayed with authorization, with the findings below.


## Numbered Ethscription checks for large holders

Authorized read-only replays on November 9 reproduced the same failure for all three affected wallets: the API returned 20 successful 50-item pages with more data remaining, and the verifier reached its inventory safety limit. This establishes the cap as the cause of the reproduced failures; earlier generic messages alone cannot rule out additional historical timeout or queue failures.

Selections covering up to 1,000 individual numbers now query the API's `ethscription_number[]` filter in batches of 50. Matching uses each returned record's current ownership, including the existing marketplace escrow rule. Overlapping number selections share records only within the current check context. Responses must contain valid requested numbers and unique identifiers, with complete pagination. Missing selected numbers fall back to the existing complete-inventory path instead of becoming a false empty result. Larger ranges retain the existing bounded inventory implementation.

The three authorized replays then each completed with one response containing all seven selected records, returning zero matching holdings in approximately 0.07–0.38 seconds. These are isolated checks under different conditions, not production bulk-job latency measurements. No saved wallet, rule, role, or running job was changed by these probes. This removes the need to scan a large wallet for the affected seven-number rule; no API key or database migration is needed.

## Interactive wallet scope

Interactive verification follows the selected and successfully proven wallet family. EVM checks Ethereum, Robinhood and Base NFT/token rules plus Ethscriptions; Bitcoin checks Ordinals and Bitcoin Stamps; Solana checks Solana NFT/token rules. The same scope applies to rule evaluation, earned-role reconciliation, completion recommendations and dormancy bookkeeping. EVM/Solana verification does not reserve the interactive Ordinals scheduler.

Earned roles whose definitions include another wallet family are left for complete scheduled checks rather than revoked from an incomplete negative result. Same-family alternative and combined rules still use saved wallets in that family. One exception: a combined minimum above one whose rules span families (same role and minimum, for example five comrades across Ethscriptions and Ordinals) also checks its rules in the other families against the member's saved wallets there, so the holdings add up. Only those rule outputs are added. Same-role rules with a minimum of one are alternatives and stay scoped, and verification still never removes a cross-family role. Complete scheduled and operator bulk checks retain their existing scope and provider policy. Backend logs record the interactive family scope and time the earned-role reconciliation stage separately. [Saved-wallet checks](saved-wallet-checks.md) use the same family scope for the family the member picks.

## Ordiscan before Xverse

Wherever Ordiscan can answer the same question, it is asked first and Xverse is the fallback: wallet listings, inscription number and ID lookups, and the collection-rule fallback used when ord.net and the stored collection data are both unavailable. That fallback lists the wallet on Ordiscan and keeps inscriptions whose `collection_slug` matches the rule. If Ordiscan does not know the slug, or cannot answer, Xverse confirms the collection and lists the wallet instead. Ordiscan calls count against its monthly allowance of 1,000 requests.

## Ordinals API usage logs

Every outgoing Xverse and Ordiscan HTTP request, retries included, is counted in memory by provider, call type (for example `wallet-inventory`, `wallet-ids`, `batch-owners`, `number-lookup`, `id-lookup` or `collection-lookup`) and priority (interactive or background). The `ProviderUsage` logger writes the past hour's totals at the top of each UTC hour and a daily total at midnight UTC. Hours with no calls are not logged. Counts reset when the backend restarts, and wallet addresses are never logged.

## Floored Ethscriptions provider — implemented locally, not yet released

`FLOORED_API_KEY` enables the read-only v1 API for collection-scoped eligibility checks. The adapter requests only the rule's collection, reads every page, validates direct or recognized-market escrow ownership, and uses returned per-item traits for AND/OR matching. Four concurrent requests are allowed, with a ten-second request timeout and twenty-second inventory budget. Per-check promises share inventories across matching rules. Rate limits and authentication/service failures temporarily suppress further requests; failures fall back to the existing marketplace inventory. A failed or partial inventory never becomes an empty-wallet result.

The existing collection catalog/autocomplete and explicit ID/number/range provider are unchanged. `ALL`/all-collection rules retain their existing marketplace source. Collection rules, including `comrades-otd` and `misprint-mingos`, use Floored first with the existing marketplace source as fallback. The adapter maps outgoing `comrades-otd` requests to `comrades-of-the-dead`, validates the returned canonical slug, and returns assets under the original rule slug. Since December 13, 2026 the marketplace fallback reads Mingo Mart's database, which stores traits in `attributes` (previously `attributes_new`) and also names the collection `comrades-of-the-dead`; fallback holdings and trait reads use the same mapping. That catalog lists 11 collections; the `ethereum-phunks`, `dysto-phunks` and `missing-phunks` rules are checked by Floored only, so a Floored outage leaves them unavailable rather than revoked. No stored rule is renamed. Live comparison found that Floored uses `comrades-of-the-dead` with 666 items versus the legacy collection's 665, and one sampled legacy Misprint is classified as Nakamingos. The operator accepted these small membership/trait differences between primary and fallback; no database cache or migration is introduced. Floored traits remain collection-scoped rather than entering the legacy hash-only metadata cache.

Read-only probes on November 22, 2026 used the local backend key, public assets/wallets and existing rule criteria; no member records, roles, rules or jobs were changed. The key authenticated successfully. Sample requests took approximately 70–300 ms, and complete larger account inventories took approximately 1.2–2.9 seconds. All 100 sampled current-owner values matched the marketplace reference; four previous-owner fields differed, so historical previous-owner values are not asserted equivalent. Five legacy escrow samples matched. A compiled-adapter replay exposed an endpoint inconsistency: collection-scoped account responses returned `isEscrowed=false` for known legacy-market custody, although unfiltered responses marked these rows escrowed. The adapter preserves the existing pinned legacy-contract plus previous-owner ownership rule regardless of that flag. A December 10, 2026 probe found the same inconsistency for every market: all 45 listed items in the affected wallets (including listings on Floored's own market) were `isEscrowed=true` unfiltered but `false` collection-scoped, so wallets with any listing failed as `ownership_mismatch` and fell back to a marketplace read that timed out. Other markets therefore require catalog membership plus the matching previous owner, not the flag; an item held by any other address still fails the check.

Both the Floored check and the marketplace-database fallback use one list of known marketplace contracts. It starts from a built-in list (the twelve contracts Floored listed on December 11, 2026), adds any saved in `ethscription_market_contracts`, and is refreshed from Floored's `/v1/marketplaces` only when scheduled re-verification starts (`DYNAMIC_ROLE_CRON`). New contracts are saved so they survive restarts; none are dropped. A market added between refreshes is recognized at the next scheduled run; until then a wallet with a listing there is unavailable, never revoked. The fallback previously counted only EtherPhunks Market escrow, so while Floored was down, listings on other markets read as a confirmed lower count. Marketplace-database reads that hit a statement timeout (`57014`) are retried once, since those timeouts are often intermittent. A synthetic empty address returned zero from both sources. Traits matched for five initial assets and all 164 overlapping direct holdings in an additional collection-scoped sample; that sample returned one additional escrow holding. These are isolated probes, not production bulk-job benchmarks or a reliability guarantee.

Floored returned 148 collections versus nine in the existing catalog. Additional inventory and collection membership are not assumed equivalent merely because counts match. With `excludeTokens=false`, its newest listed creation matched the protocol API's newest sampled creation at Ethereum block 26469447. The default chronological listing had excluded newer token creations; that alone was not index lag. The health endpoint does not expose indexed head height. Backend/index infrastructure independence, a freshness SLA, owner-level quota details and end-to-end production latency remain unverified. Response headers reported a 1,000-request limit and a 60-second reset value, but the repeated remaining value did not establish the quota's effective scope.

Reference: [Floored API guide](https://docs.floored.app/reference/api) and [OpenAPI specification](https://data.floored.app/gfy/openapi.json). Keep the key backend-only; no new database migration or frontend variable is required.

The final compiled-adapter replay completed without falling back: 165 collection holdings, 12 OR-trait matches sharing the same inventory, zero for the synthetic empty address, and 17 holdings for the legacy escrow sample. That collection read took approximately 3.9 seconds on the final replay; earlier subsecond endpoint timings are not an end-to-end speed guarantee. Validation: 109 backend suites / 2,153 tests passed before the final escrow compatibility adjustment; the two affected suites then passed all 38 tests, and the production build passed again.

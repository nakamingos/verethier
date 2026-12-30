# Plan: Tezos verification

Status: draft, not started. Scope decided December 30, 2026: NFTs first, editions count every copy, tested with Temple (desktop and phone) and Kukai.

Tezos would be a new wallet family, like Solana, so it needs more than a new option in the network menu. This plan builds on the existing assessment ([non-evm-network-assessment.md](non-evm-network-assessment.md)) and follows the order Solana was built in ([solana-verification-plan.md](solana-verification-plan.md)).

## 0. Scope
- **NFTs first.** The first release adds `tezos_nft` rules only. Tezos tokens (`tezos_token`) come later, if a community asks.
- **No tez balance rule.** Bouncer doesn't check native coins on any chain yet, so Tezos won't be the exception. Native coin balance rules for every chain at once are in the [optional backlog](optional-features.md).
- **Shared contracts.** On Tezos, one contract often holds many artists' work: objkt's shared contracts, and the old Hic et Nunc contract that Teia now uses. So "contract = collection" often isn't true. Rules support contract, token IDs, ID ranges and creator address from the start (section 4).
- **Test wallets:** Temple and Kukai, one holder wallet and one empty wallet. Before release, test against a couple of real collections: one with its own contract and one in a shared contract.

## 1. Wallet connection (frontend)
- **One Connect button**, using Beacon. Beacon is the standard Tezos connection kit. It shows its own list of wallets (Temple, Kukai, Umami, AirGap and others) and pairs phones with a QR code. That keeps one connect flow, with no buttons for specific wallets.
- **Load Beacon only when a member picks Tezos.** The library is large.
- **The member signs a readable Bouncer message,** never a transaction, and pays no fees. The message uses the standard "Tezos Signed Message:" format and carries the same details as the Solana proof: Discord member, server, nonce, origin and expiry.

## 2. Proof checking (backend)
- **Check the signature with Taquito,** the standard Tezos library, and confirm the public key belongs to the address.
- **Accept the four Tezos personal-account address types (tz1–tz4)** and reject contract addresses (KT1), since they can't sign. Check each key type with a real wallet before calling it supported.
- **Database migration:** add `tezos` as a wallet type and a check network. Update wallet blocks, the verification flow, and the privacy and deletion paths, as was done for Solana.
- **A `TEZOS_ENABLED` switch** to turn it on and off.

## 3. Holdings data
- **TzKT**, a free public Tezos API that lists every token a wallet holds, page by page, would be the main source.
- **objkt's API** would only be used to look up collection names and membership for the slug list, if needed.
- **Apply the lesson from `nml-death-certificates`:** an empty or unknown answer counts as "unavailable", never as zero. Check that TzKT is up to date with the chain, that every page arrived, and that the item count matches. Use time limits, and never revoke a role because a provider failed.
- **Listed items:** Teia's older marketplace holds an item while it's listed, as the Ethscriptions markets do. Members who list an item could lose their role unless the seller is still counted, so this needs checking per marketplace.

## 4. Rules
- **`tezos_nft`:** a contract, optionally narrowed by token IDs, ID ranges or creator address, plus a minimum. Editions count every copy: a wallet holding 5 copies of one token counts as 5 toward the minimum.
- **Traits:** use the token's attributes with the existing AND/OR trait filter.
- **`tezos_token` (later, not in the first release):** a minimum balance of an FA1.2 or FA2 token (the Tezos fungible-token standards), with decimals handled correctly.
- **Everywhere else:** the Control Room editor, the `/setup` commands and list-rules, bulk checks and their network filter, background checks, member lookup with explorer links, and exports.

## 5. Release gate
Test on real wallets (Temple and Kukai on desktop, plus Temple's phone app):
- a holder who should get the role;
- a holder who transfers the item away;
- a wallet with nothing;
- a TzKT outage.

Mocked tests alone aren't enough. Then write `docs/tezos-verification.md`.

## Size
Similar to Solana's first release, without its compressed-NFT and printed-edition extras. Sections 1–2 and 3–4 can be built and merged separately.

## Decided
- Editions count every copy (5 copies = 5).
- Phone testing uses Temple's mobile app, paired through Beacon.

# Tezos verification

Status: wallet connection, proof checking and Tezos NFT rules are built. Wallets are on in production. Rules need the migration below and, for the Control Room, the frontend editor ([plan](plans/tezos-verification-plan.md)).

## What works

- **Connect:** one Tezos button on the verify page and in the member portal. Beacon shows its own wallet list (Temple, Kukai, Umami, Plenty and others) and pairs phone wallets with a QR code. Beacon loads only when a member picks Tezos, so other visitors don't download it.
- **Sign:** the member signs a readable message, never a transaction. It uses the "Tezos Signed Message: <site> <time> …" format that wallets show for sign-ins, packed as a Michelson string. It carries the purpose, address, nonce, expiry and, when a server has privacy settings, the consent hash. It holds no Discord IDs.
- **Check:** the backend uses Taquito to confirm that the public key the wallet reported belongs to the address, and that the signature is valid. All four personal account types are accepted: tz1 (Ed25519), tz2 (secp256k1), tz3 (P-256) and tz4 (BLS). Contracts (KT1) can't sign and are refused, and so are tz5 accounts, which no wallet supports yet.
- **Save:** a verified Tezos wallet is saved as wallet type `tezos`, with the same block, privacy and activity handling as Solana. Member-portal linking works the same way.
- **Blocks:** admins can block a `tz…` address. Tezos accounts are checked before Solana, since both are Base58.

## NFT rules

A `tezos_nft` rule has one scope and a minimum:

- **A contract** (`KT1…`): any token in it.
- **A contract and token IDs**: a list or range such as `1,5,20-30`, up to 1,000 IDs.
- **An artist** (`tz…`): tokens that account minted, in any contract or in one contract. "Minted" means TzKT's first minter, which can't be faked. The `creators` field in token metadata can be set to anyone, so it isn't used. Collabs and gallery pieces that someone else minted don't count; use a contract and token IDs for those. The artist's own `.tez` name and any fungible tokens they made don't count either. One artist rule covers up to 5,000 tokens.

Every copy counts: 5 editions of one token count as 5 toward the minimum. Traits use the token's `attributes` with the usual AND/OR filter. A token without attributes matches no trait.

Create rules with `/setup add-nft-rule network: Tezos` and `contract_address`, `token_ids` or `creator_address`. The contract's TzKT name, or the artist's `.tez` name, becomes the label unless `collection_name` is given. The scope can't be edited afterwards; the minimum and traits can.

## Holdings

Holdings come from [TzKT](https://api.tzkt.io), a free public Tezos indexer.

- **Unavailable is never zero.** A check is reported unavailable, and no role is removed, if TzKT isn't synced or is more than 10 minutes behind, answers with an error, or returns a page that doesn't add up.
- **Every row is checked.** TzKT silently ignores query filters it doesn't recognise and returns everything instead. Bouncer re-checks each row: the wallet, contract and token must be the ones it asked for.
- **Listed items still count.** Four marketplaces hold a listed item until it sells: hic et nunc (both contracts), Teia, and objkt.com's old marketplace. Bouncer reads their listings and credits the seller, up to what the marketplace actually holds. objkt.com's current marketplace leaves items in the wallet, so nothing extra is needed.
- **Requests are shared and spaced.** Every rule in one check run shares TzKT responses, and requests are spaced to stay inside TzKT's free rate limit.

`TZKT_API_URL` overrides the TzKT address (HTTPS only).

## Turning it on

1. Apply `backend/supabase/migrations/20261230010000_tezos_wallets.sql` (applied in production on December 30, 2026). Rehearse with `python3 backend/test/check-tezos-migration.py BACKUP_DIRECTORY`.
2. Set `TEZOS_ENABLED=1` on the backend (set in production on December 30, 2026).
3. Apply `backend/supabase/migrations/20261230020000_tezos_rules.sql`. It adds the `tezos_criteria` column and its checks, keeps rule duplicates and edits working, and lets Tezos wallets go dormant like the others. Rehearse with `python3 backend/test/check-tezos-rules-migration.py BACKUP_DIRECTORY`, which also confirms the six functions it replaces still match production.

## Browser notes

Beacon expects two Node features browsers don't have. The wallet service sets a `Buffer` global just before Beacon loads. A small stand-in package, `frontend/shims/crypto-browser`, answers Beacon's bare `import "crypto"` with the browser's Web Crypto. `yarn test:tezos-smoke` checks that Beacon loads and opens without errors.

## Release gate (still to do)

Test on real wallets (Temple and Kukai on desktop, and Temple's phone app) before turning it on for communities, including a tz2 or tz3 account if one is available:

- a holder who should get the role;
- a holder who transfers the item away;
- a seller with the item listed on Teia;
- a wallet with nothing;
- a TzKT outage.

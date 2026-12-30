# Tezos verification

Status: wallet connection and proof checking are built, and turned off. Tezos rules and holdings checks come next ([plan](plans/tezos-verification-plan.md)).

## What works

- **Connect:** one Tezos button on the verify page and in the member portal. Beacon shows its own wallet list (Temple, Kukai, Umami, Plenty and others) and pairs phone wallets with a QR code. Beacon loads only when a member picks Tezos, so other visitors don't download it.
- **Sign:** the member signs a readable message, never a transaction. It uses the "Tezos Signed Message: <site> <time> …" format that wallets show for sign-ins, packed as a Michelson string. It carries the purpose, address, nonce, expiry and, when a server has privacy settings, the consent hash. It holds no Discord IDs.
- **Check:** the backend uses Taquito to confirm that the public key the wallet reported belongs to the address, and that the signature is valid. All four personal account types are accepted: tz1 (Ed25519), tz2 (secp256k1), tz3 (P-256) and tz4 (BLS). Contracts (KT1) can't sign and are refused, and so are tz5 accounts, which no wallet supports yet.
- **Save:** a verified Tezos wallet is saved as wallet type `tezos`, with the same block, privacy and activity handling as Solana. Member-portal linking works the same way.
- **Blocks:** admins can block a `tz…` address. Tezos accounts are checked before Solana, since both are Base58.

The verify page only offers Tezos when the channel has Tezos rules, and none exist yet. Until then, member-portal linking is the way to test a real wallet.

## Turning it on

1. Apply `backend/supabase/migrations/20261230010000_tezos_wallets.sql`. It adds `tezos` to the wallet-type and address checks, and makes portal blocks label Tezos addresses correctly. Rehearse first with `python3 backend/test/check-tezos-migration.py BACKUP_DIRECTORY`, which restores a backup into a disposable PostgreSQL.
2. Set `TEZOS_ENABLED=1` on the backend.

## Browser notes

Beacon expects two Node features browsers don't have. The wallet service sets a `Buffer` global just before Beacon loads. A small stand-in package, `frontend/shims/crypto-browser`, answers Beacon's bare `import "crypto"` with the browser's Web Crypto. `yarn test:tezos-smoke` checks that Beacon loads and opens without errors.

## Release gate (still to do)

Test on real wallets (Temple and Kukai on desktop, and Temple's phone app) before turning it on for communities, including a tz2 or tz3 account if one is available.

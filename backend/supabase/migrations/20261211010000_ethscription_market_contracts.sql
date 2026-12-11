BEGIN;
-- Marketplace contracts that hold listed Ethscriptions, refreshed from Floored
-- when scheduled checks start so the marketplace-database fallback still knows
-- them while Floored is unavailable. Additive only; the backend falls back to
-- its built-in list if this table is missing or unreadable.
CREATE TABLE public.ethscription_market_contracts (
  address text PRIMARY KEY CHECK (address ~ '^0x[0-9a-f]{40}$'),
  added_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.ethscription_market_contracts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ethscription_market_contracts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.ethscription_market_contracts TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;

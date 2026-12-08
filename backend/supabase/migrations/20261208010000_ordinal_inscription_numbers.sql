BEGIN;
-- Permanent inscription number -> ID pairs, learned once so small unscoped
-- number rules can use the batch owner lookup. Additive only; no rules change.
CREATE TABLE public.ordinal_inscription_numbers (
  inscription_number bigint PRIMARY KEY CHECK (inscription_number BETWEEN -9007199254740991 AND 9007199254740991),
  inscription_id text NOT NULL UNIQUE CHECK (inscription_id ~ '^[0-9a-f]{64}i(0|[1-9][0-9]*)$'),
  learned_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.ordinal_inscription_numbers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ordinal_inscription_numbers FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.ordinal_inscription_numbers TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;

BEGIN;

-- A manager username is unique within its company (CNPJ), not globally.
-- The login flow resolves the manager using username + CNPJ.
ALTER TABLE public.companies
  DROP CONSTRAINT IF EXISTS companies_username_key;

CREATE INDEX IF NOT EXISTS companies_username_idx
  ON public.companies (username);

COMMIT;

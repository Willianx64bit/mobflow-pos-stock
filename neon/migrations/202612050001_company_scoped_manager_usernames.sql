BEGIN;

-- Manager login names are tenant-scoped, just like PDV usernames.
-- Authentication resolves the profile using username + company CNPJ.
ALTER TABLE public.companies
  DROP CONSTRAINT IF EXISTS companies_username_key;

CREATE INDEX IF NOT EXISTS companies_username_idx
  ON public.companies (username);

COMMIT;

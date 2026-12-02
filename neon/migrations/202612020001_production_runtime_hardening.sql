-- MobFlow Production runtime hardening
-- Applied to Neon project wild-dawn-45657846 / branch br-lingering-lab-bdmyfj3d.
-- Production-only role names are intentional; do not apply to Preview.

BEGIN;

GRANT mobflow_api TO mobflow_pdv_prod WITH INHERIT FALSE, SET TRUE;

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_username_key;
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_account_username_key;
DROP INDEX IF EXISTS public.profiles_account_username_active_key;
CREATE UNIQUE INDEX profiles_account_username_active_key
  ON public.profiles(account_id, username) WHERE deleted_at IS NULL;

ALTER TABLE public.account_allowlist DROP CONSTRAINT IF EXISTS account_allowlist_pkey;
ALTER TABLE public.account_allowlist DROP CONSTRAINT IF EXISTS account_allowlist_username_cnpj_key;
ALTER TABLE public.account_allowlist
  ADD CONSTRAINT account_allowlist_username_cnpj_key PRIMARY KEY (username, cnpj);

CREATE OR REPLACE FUNCTION public.mobflow_create_pdv_profile(
  p_manager_id uuid, p_account_id uuid, p_user_id uuid,
  p_username text, p_display_name text, p_permissions jsonb
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  manager_cnpj text;
  allowed_active boolean;
  allowed_permissions jsonb := COALESCE(p_permissions, '[]'::jsonb);
BEGIN
  SELECT cnpj INTO manager_cnpj
  FROM public.profiles
  WHERE id = p_manager_id AND account_id = p_account_id
    AND active = true AND deleted_at IS NULL
    AND (role = 'manager' OR permissions @> '["Gerência"]'::jsonb)
  LIMIT 1;
  IF manager_cnpj IS NULL THEN
    RAISE EXCEPTION 'Manager authorization is invalid' USING ERRCODE = '42501';
  END IF;
  IF p_user_id IS NULL OR p_username IS NULL
     OR p_username !~ '^[A-Z0-9._-]{3,40}$'
     OR jsonb_typeof(allowed_permissions) <> 'array' THEN
    RAISE EXCEPTION 'Invalid PDV profile data' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(allowed_permissions) x
    WHERE x NOT IN ('PDV','Operações','Conferência','Validade','Fiado','Gerência')
  ) THEN
    RAISE EXCEPTION 'Invalid permission in PDV profile' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.profiles
    WHERE account_id = p_account_id AND username = p_username AND deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'PDV username already exists in this company' USING ERRCODE = '23505';
  END IF;
  SELECT active INTO allowed_active
  FROM public.account_allowlist
  WHERE username = p_username AND cnpj = manager_cnpj
  LIMIT 1;
  IF allowed_active IS NULL THEN
    INSERT INTO public.account_allowlist(username, cnpj, active)
    VALUES (p_username, manager_cnpj, true);
  ELSIF NOT allowed_active THEN
    UPDATE public.account_allowlist SET active = true
    WHERE username = p_username AND cnpj = manager_cnpj;
  END IF;
  INSERT INTO public.profiles
    (id, username, cnpj, account_id, role, active, display_name, permissions)
  VALUES
    (p_user_id, p_username, manager_cnpj, p_account_id, 'pdv', true,
     COALESCE(NULLIF(trim(p_display_name), ''), p_username), allowed_permissions);
  RETURN true;
END;
$function$;
ALTER FUNCTION public.mobflow_create_pdv_profile(uuid,uuid,uuid,text,text,jsonb) OWNER TO mobflow_owner;
REVOKE ALL ON FUNCTION public.mobflow_create_pdv_profile(uuid,uuid,uuid,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mobflow_create_pdv_profile(uuid,uuid,uuid,text,text,jsonb) TO mobflow_api;

CREATE OR REPLACE FUNCTION public.mobflow_list_pdv_users(p_manager_id uuid, p_account_id uuid)
RETURNS TABLE(id uuid, username text, display_name text, role text, active boolean, created_at timestamptz, permissions jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles m
    WHERE m.id = p_manager_id AND m.account_id = p_account_id
      AND m.active = true AND m.deleted_at IS NULL
      AND (m.role = 'manager' OR m.permissions @> '["Gerência"]'::jsonb)
  ) THEN
    RAISE EXCEPTION 'Manager authorization is invalid' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT p.id, p.username, p.display_name, p.role, p.active, p.created_at, p.permissions
  FROM public.profiles p
  WHERE p.account_id = p_account_id AND p.role = 'pdv' AND p.deleted_at IS NULL
  ORDER BY p.created_at DESC;
END;
$function$;
ALTER FUNCTION public.mobflow_list_pdv_users(uuid,uuid) OWNER TO mobflow_owner;
REVOKE ALL ON FUNCTION public.mobflow_list_pdv_users(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mobflow_list_pdv_users(uuid,uuid) TO mobflow_api;

CREATE OR REPLACE FUNCTION public.mobflow_delete_pdv_user(p_manager_id uuid, p_account_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE manager_cnpj text; target_username text;
BEGIN
  SELECT cnpj INTO manager_cnpj
  FROM public.profiles m
  WHERE m.id = p_manager_id AND m.account_id = p_account_id
    AND m.active = true AND m.deleted_at IS NULL
    AND (m.role = 'manager' OR m.permissions @> '["Gerência"]'::jsonb)
  LIMIT 1;
  IF manager_cnpj IS NULL THEN
    RAISE EXCEPTION 'Manager authorization is invalid' USING ERRCODE = '42501';
  END IF;
  SELECT username INTO target_username
  FROM public.profiles
  WHERE id = p_user_id AND account_id = p_account_id
    AND role = 'pdv' AND deleted_at IS NULL
  LIMIT 1;
  IF target_username IS NULL THEN RETURN false; END IF;
  UPDATE public.account_allowlist SET active = false
  WHERE username = target_username AND cnpj = manager_cnpj;
  UPDATE public.profiles
  SET active = false, deleted_at = COALESCE(deleted_at, now())
  WHERE id = p_user_id AND account_id = p_account_id AND role = 'pdv';
  RETURN true;
END;
$function$;
ALTER FUNCTION public.mobflow_delete_pdv_user(uuid,uuid,uuid) OWNER TO mobflow_owner;
REVOKE ALL ON FUNCTION public.mobflow_delete_pdv_user(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mobflow_delete_pdv_user(uuid,uuid,uuid) TO mobflow_api;

CREATE OR REPLACE FUNCTION public.mobflow_find_login_profile(p_username text, p_cnpj text)
RETURNS TABLE(id uuid, username text, cnpj text, account_id uuid, role text, active boolean, display_name text, permissions jsonb)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  SELECT p.id, p.username, p.cnpj, p.account_id, p.role, p.active, p.display_name, p.permissions
  FROM public.profiles p
  WHERE p.username = p_username AND p.cnpj = p_cnpj AND p.deleted_at IS NULL
  LIMIT 1
$function$;
ALTER FUNCTION public.mobflow_find_login_profile(text,text) OWNER TO mobflow_owner;
REVOKE ALL ON FUNCTION public.mobflow_find_login_profile(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mobflow_find_login_profile(text,text) TO mobflow_api;

CREATE OR REPLACE FUNCTION public.mobflow_is_first_manager_login(p_account_id uuid)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE v_account uuid;
BEGIN
  v_account := NULLIF(current_setting('app.account_id', true), '')::uuid;
  IF v_account IS NULL OR v_account IS DISTINCT FROM p_account_id THEN
    RAISE EXCEPTION 'Tenant authorization is invalid' USING ERRCODE = '42501';
  END IF;
  RETURN NOT EXISTS (
    SELECT 1 FROM public.manager_security_by_account s WHERE s.account_id = p_account_id
  ) AND NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.account_id = p_account_id AND p.role = 'pdv'
      AND p.active = true AND p.deleted_at IS NULL
  );
END;
$function$;
ALTER FUNCTION public.mobflow_is_first_manager_login(uuid) OWNER TO mobflow_owner;
REVOKE ALL ON FUNCTION public.mobflow_is_first_manager_login(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mobflow_is_first_manager_login(uuid) TO mobflow_api;

CREATE OR REPLACE FUNCTION public.mobflow_mark_subscription_past_due(p_account_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE v_account uuid;
BEGIN
  v_account := NULLIF(current_setting('app.account_id', true), '')::uuid;
  IF v_account IS NULL OR v_account IS DISTINCT FROM p_account_id THEN
    RAISE EXCEPTION 'Tenant authorization is invalid' USING ERRCODE = '42501';
  END IF;
  UPDATE public.companies
  SET subscription_status = 'past_due', updated_at = now()
  WHERE account_id = p_account_id
    AND subscription_status = 'active'
    AND subscription_expires_at IS NOT NULL
    AND subscription_expires_at <= now();
  RETURN FOUND;
END;
$function$;
ALTER FUNCTION public.mobflow_mark_subscription_past_due(uuid) OWNER TO mobflow_owner;
REVOKE ALL ON FUNCTION public.mobflow_mark_subscription_past_due(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mobflow_mark_subscription_past_due(uuid) TO mobflow_api;

CREATE OR REPLACE FUNCTION public.mobflow_find_manager_recovery_account(p_cnpj text, p_email text)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  SELECT p.account_id
  FROM public.profiles p
  JOIN public.companies c ON c.account_id = p.account_id
  WHERE p.cnpj = p_cnpj AND p.role = 'manager'
    AND p.active = true AND p.deleted_at IS NULL
    AND lower(trim(c.email)) = lower(trim(p_email))
  ORDER BY p.created_at DESC
  LIMIT 1
$function$;
ALTER FUNCTION public.mobflow_find_manager_recovery_account(text,text) OWNER TO mobflow_owner;
REVOKE ALL ON FUNCTION public.mobflow_find_manager_recovery_account(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mobflow_find_manager_recovery_account(text,text) TO mobflow_api;

DROP POLICY IF EXISTS profiles_account_select ON public.profiles;
DROP POLICY IF EXISTS profiles_api_tenant_select ON public.profiles;
CREATE POLICY profiles_api_tenant_select ON public.profiles FOR SELECT TO mobflow_api
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
DROP POLICY IF EXISTS profiles_api_tenant_update ON public.profiles;
CREATE POLICY profiles_api_tenant_update ON public.profiles FOR UPDATE TO mobflow_api
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
DROP POLICY IF EXISTS profiles_signup_select ON public.profiles;
CREATE POLICY profiles_signup_select ON public.profiles FOR SELECT TO mobflow_signup_prod
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
DROP POLICY IF EXISTS profiles_signup_insert ON public.profiles;
CREATE POLICY profiles_signup_insert ON public.profiles FOR INSERT TO mobflow_signup_prod
  WITH CHECK (id = account_id AND account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND role = 'manager' AND active = true);
DROP POLICY IF EXISTS profiles_signup_update ON public.profiles;
CREATE POLICY profiles_signup_update ON public.profiles FOR UPDATE TO mobflow_signup_prod
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND role = 'manager')
  WITH CHECK (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid AND role = 'manager');

DROP POLICY IF EXISTS account_allowlist_api_select ON public.account_allowlist;
CREATE POLICY account_allowlist_api_select ON public.account_allowlist FOR SELECT TO mobflow_api USING (true);

DROP POLICY IF EXISTS app_state_api_select ON public.app_state;
DROP POLICY IF EXISTS app_state_api_insert ON public.app_state;
DROP POLICY IF EXISTS app_state_api_update ON public.app_state;
DROP POLICY IF EXISTS state_account_select ON public.app_state;
DROP POLICY IF EXISTS state_account_insert ON public.app_state;
DROP POLICY IF EXISTS state_account_update ON public.app_state;
CREATE POLICY app_state_api_select ON public.app_state FOR SELECT TO mobflow_api
  USING (owner_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_state_api_insert ON public.app_state FOR INSERT TO mobflow_api
  WITH CHECK (owner_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_state_api_update ON public.app_state FOR UPDATE TO mobflow_api
  USING (owner_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (owner_id = NULLIF(current_setting('app.account_id', true), '')::uuid);
CREATE POLICY app_state_signup_insert ON public.app_state FOR INSERT TO mobflow_signup_prod
  WITH CHECK (owner_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

DROP POLICY IF EXISTS manager_recovery_api_access ON public.manager_password_recovery_tokens;
CREATE POLICY manager_recovery_api_access ON public.manager_password_recovery_tokens FOR ALL TO mobflow_api
  USING (true) WITH CHECK (true);

ALTER TABLE public.mobflow_legacy_backfill_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS mobflow_legacy_backfill_tenant_access ON public.mobflow_legacy_backfill_runs;
CREATE POLICY mobflow_legacy_backfill_tenant_access ON public.mobflow_legacy_backfill_runs FOR ALL TO mobflow_api
  USING (tenant_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

ALTER TABLE public.mobflow_realtime_signals ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS mobflow_realtime_signals_tenant_access ON public.mobflow_realtime_signals;
CREATE POLICY mobflow_realtime_signals_tenant_access ON public.mobflow_realtime_signals FOR ALL TO mobflow_api
  USING (tenant_id = NULLIF(current_setting('app.account_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.account_id', true), '')::uuid);

GRANT SELECT, UPDATE ON public.profiles TO mobflow_api;
REVOKE INSERT, DELETE ON public.profiles FROM mobflow_api;
GRANT SELECT ON public.account_allowlist TO mobflow_api;
REVOKE INSERT, UPDATE, DELETE ON public.account_allowlist FROM mobflow_api;
GRANT SELECT ON public.companies TO mobflow_api;
REVOKE INSERT, UPDATE, DELETE ON public.companies FROM mobflow_api;
REVOKE ALL ON public.admin_billing_settings FROM mobflow_api;
GRANT SELECT, INSERT, UPDATE ON public.manager_password_recovery_tokens TO mobflow_api;

REVOKE SELECT ON ALL TABLES IN SCHEMA public FROM mobflow_signup_prod;
GRANT SELECT, INSERT, UPDATE ON public.profiles, public.companies, public.account_allowlist, public.app_state TO mobflow_signup_prod;
GRANT SELECT ON public.admin_billing_settings TO mobflow_signup_prod;
GRANT USAGE ON SCHEMA public TO mobflow_signup_prod;

COMMIT;

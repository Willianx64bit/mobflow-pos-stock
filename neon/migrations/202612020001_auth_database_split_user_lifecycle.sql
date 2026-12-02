-- MobFlow PDV: separate Better Auth identities from the operational database.
-- Apply to an isolated test branch first. Never apply to the current Preview or Production branch
-- until the split-DB user lifecycle has passed the integration tests.
BEGIN;

DROP FUNCTION IF EXISTS public.mobflow_create_pdv_user(uuid, uuid, uuid, text, text, jsonb, text, text);

CREATE OR REPLACE FUNCTION public.mobflow_create_pdv_profile(
  p_manager_id uuid,
  p_account_id uuid,
  p_user_id uuid,
  p_username text,
  p_display_name text,
  p_permissions jsonb
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  manager_cnpj text;
  allowed_company text;
  allowed_active boolean;
  effective_permissions jsonb := COALESCE(p_permissions, '[]'::jsonb);
BEGIN
  SELECT cnpj INTO manager_cnpj
  FROM public.profiles
  WHERE id = p_manager_id
    AND account_id = p_account_id
    AND active = true
    AND (role = 'manager' OR permissions @> '["Gerência"]'::jsonb)
  LIMIT 1;

  IF manager_cnpj IS NULL THEN
    RAISE EXCEPTION 'Manager authorization is invalid' USING ERRCODE = '42501';
  END IF;

  IF p_user_id IS NULL OR p_username IS NULL OR btrim(p_username) = '' THEN
    RAISE EXCEPTION 'Missing PDV profile data' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (SELECT 1 FROM public.profiles WHERE username = p_username) THEN
    RAISE EXCEPTION 'PDV username already exists' USING ERRCODE = '23505';
  END IF;

  SELECT cnpj, active INTO allowed_company, allowed_active
  FROM public.account_allowlist
  WHERE username = p_username
  LIMIT 1;

  IF FOUND AND allowed_company <> manager_cnpj THEN
    RAISE EXCEPTION 'PDV username belongs to another company' USING ERRCODE = '23505';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE account_id = p_account_id AND role = 'pdv'
  ) AND NOT (effective_permissions @> '["Gerência"]'::jsonb) THEN
    effective_permissions := effective_permissions || '["Gerência"]'::jsonb;
  END IF;

  IF allowed_company IS NULL THEN
    INSERT INTO public.account_allowlist (username, cnpj, active)
    VALUES (p_username, manager_cnpj, true);
  ELSIF NOT allowed_active THEN
    UPDATE public.account_allowlist
    SET cnpj = manager_cnpj, active = true
    WHERE username = p_username;
  END IF;

  INSERT INTO public.profiles (id, username, cnpj, account_id, role, active, display_name, permissions)
  VALUES (p_user_id, p_username, manager_cnpj, p_account_id, 'pdv', true, p_display_name, effective_permissions);

  RETURN true;
END;
$function$;

ALTER FUNCTION public.mobflow_create_pdv_profile(uuid, uuid, uuid, text, text, jsonb) OWNER TO mobflow_owner;
REVOKE ALL ON FUNCTION public.mobflow_create_pdv_profile(uuid, uuid, uuid, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mobflow_create_pdv_profile(uuid, uuid, uuid, text, text, jsonb) TO mobflow_api;

CREATE OR REPLACE FUNCTION public.mobflow_delete_pdv_user(
  p_manager_id uuid,
  p_account_id uuid,
  p_user_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  manager_cnpj text;
  target_username text;
BEGIN
  SELECT manager.cnpj INTO manager_cnpj
  FROM public.profiles manager
  WHERE manager.id = p_manager_id
    AND manager.account_id = p_account_id
    AND manager.active = true
    AND (manager.role = 'manager' OR manager.permissions @> '["Gerência"]'::jsonb)
  LIMIT 1;

  IF manager_cnpj IS NULL THEN
    RAISE EXCEPTION 'Manager authorization is invalid' USING ERRCODE = '42501';
  END IF;

  SELECT target.username INTO target_username
  FROM public.profiles target
  WHERE target.id = p_user_id
    AND target.account_id = p_account_id
    AND target.role = 'pdv'
    AND target.active = true
  LIMIT 1;

  IF target_username IS NULL THEN
    RETURN false;
  END IF;

  UPDATE public.account_allowlist
  SET active = false
  WHERE username = target_username
    AND cnpj = manager_cnpj;

  UPDATE public.profiles
  SET active = false
  WHERE id = p_user_id
    AND account_id = p_account_id
    AND role = 'pdv';

  RETURN true;
END;
$function$;

ALTER FUNCTION public.mobflow_delete_pdv_user(uuid, uuid, uuid) OWNER TO mobflow_owner;
REVOKE ALL ON FUNCTION public.mobflow_delete_pdv_user(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mobflow_delete_pdv_user(uuid, uuid, uuid) TO mobflow_api;

COMMIT;

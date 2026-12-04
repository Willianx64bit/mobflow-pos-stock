-- The first-user onboarding endpoint runs as mobflow_api. The original
-- helper grant targeted only the preview admin role, so production could not
-- execute the SECURITY DEFINER function when creating a company's first PDV user.
GRANT EXECUTE ON FUNCTION public.mobflow_create_pdv_user(uuid, uuid, uuid, text, text, jsonb, text, text)
  TO mobflow_api;

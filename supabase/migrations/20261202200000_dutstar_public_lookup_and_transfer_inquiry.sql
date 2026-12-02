-- Narrow public compatibility capabilities for customer-ID recovery and
-- recipient transfer inquiries. No direct table grants or RLS bypass are added
-- to dutstar_api; only fixed-purpose SECURITY DEFINER functions are executable.
BEGIN;

CREATE OR REPLACE FUNCTION private.dutstar_public_customer_email_lookup_v1(
  p_customer_id text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_email text;
BEGIN
  IF p_customer_id IS NULL OR p_customer_id !~ '^[A-Z0-9]{7}$' THEN
    RETURN NULL;
  END IF;

  SELECT u.email
    INTO v_email
    FROM public.bank_users AS u
   WHERE u.customer_id = p_customer_id
   LIMIT 1;

  RETURN v_email;
END;
$function$;

CREATE OR REPLACE FUNCTION private.dutstar_public_transfer_inquiry_read_v1(
  p_token_hash text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_reference text;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[a-f0-9]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT l.transfer_reference
    INTO v_reference
    FROM public.bank_transfer_inquiry_links AS l
    JOIN public.bank_support_conversations AS c
      ON c.id = l.conversation_id
     AND c.user_id = l.user_id
     AND c.category = 'transfer'
     AND c.transfer_reference = l.transfer_reference
   WHERE l.token_hash = p_token_hash
     AND l.revoked_at IS NULL
     AND l.expires_at > pg_catalog.now()
   LIMIT 1;

  RETURN v_reference;
END;
$function$;

CREATE OR REPLACE FUNCTION private.dutstar_public_transfer_inquiry_message_v1(
  p_token_hash text,
  p_body text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_link record;
  v_message_id uuid;
  v_now timestamptz := pg_catalog.now();
  v_body text := pg_catalog.btrim(p_body);
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[a-f0-9]{64}$'
     OR v_body IS NULL OR pg_catalog.length(v_body) NOT BETWEEN 1 AND 4000 THEN
    RAISE EXCEPTION 'invalid inquiry message' USING ERRCODE = '22023';
  END IF;

  SELECT l.conversation_id, l.user_id, l.transfer_reference
    INTO v_link
    FROM public.bank_transfer_inquiry_links AS l
    JOIN public.bank_support_conversations AS c
      ON c.id = l.conversation_id
     AND c.user_id = l.user_id
     AND c.category = 'transfer'
     AND c.transfer_reference = l.transfer_reference
   WHERE l.token_hash = p_token_hash
     AND l.revoked_at IS NULL
     AND l.expires_at > v_now
   FOR UPDATE OF l;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.bank_support_messages (
    conversation_id, sender_user_id, sender_role, body, created_at
  ) VALUES (
    v_link.conversation_id, 'external-recipient', 'customer', v_body, v_now
  ) RETURNING id INTO v_message_id;

  UPDATE public.bank_support_conversations
     SET status = 'open',
         customer_unread = true,
         admin_unread = true,
         last_message_at = v_now,
         updated_at = v_now
   WHERE id = v_link.conversation_id
     AND user_id = v_link.user_id
     AND category = 'transfer'
     AND transfer_reference = v_link.transfer_reference;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'inquiry conversation unavailable' USING ERRCODE = 'P0002';
  END IF;

  RETURN pg_catalog.jsonb_build_object('sent', true, 'messageId', v_message_id,
    'transferReference', v_link.transfer_reference);
END;
$function$;

ALTER FUNCTION private.dutstar_public_customer_email_lookup_v1(text) OWNER TO postgres;
ALTER FUNCTION private.dutstar_public_transfer_inquiry_read_v1(text) OWNER TO postgres;
ALTER FUNCTION private.dutstar_public_transfer_inquiry_message_v1(text,text) OWNER TO postgres;

REVOKE ALL ON FUNCTION private.dutstar_public_customer_email_lookup_v1(text)
  FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read, dutstar_admin_write;
REVOKE ALL ON FUNCTION private.dutstar_public_transfer_inquiry_read_v1(text)
  FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read, dutstar_admin_write;
REVOKE ALL ON FUNCTION private.dutstar_public_transfer_inquiry_message_v1(text,text)
  FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read, dutstar_admin_write;

GRANT USAGE ON SCHEMA private TO dutstar_api;
GRANT EXECUTE ON FUNCTION private.dutstar_public_customer_email_lookup_v1(text) TO dutstar_api;
GRANT EXECUTE ON FUNCTION private.dutstar_public_transfer_inquiry_read_v1(text) TO dutstar_api;
GRANT EXECUTE ON FUNCTION private.dutstar_public_transfer_inquiry_message_v1(text,text) TO dutstar_api;

COMMIT;

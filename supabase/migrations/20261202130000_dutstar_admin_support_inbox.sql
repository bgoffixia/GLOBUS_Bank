-- Administrator support inbox parity for the Cloudflare Worker.
-- All support access is exposed through bounded fixed-purpose capabilities.
BEGIN;

GRANT SELECT (id,user_id,subject,status,admin_unread,last_message_at,created_at,updated_at)
  ON public.bank_support_conversations TO dutstar_admin_fn;
GRANT SELECT (id,conversation_id,sender_user_id,sender_role,body,created_at)
  ON public.bank_support_messages TO dutstar_admin_fn;
GRANT INSERT (conversation_id,sender_user_id,sender_role,body,created_at)
  ON public.bank_support_messages TO dutstar_admin_fn;
GRANT UPDATE (status,customer_unread,admin_unread,last_message_at,updated_at)
  ON public.bank_support_conversations TO dutstar_admin_fn;
GRANT SELECT (id,email,first_name,last_name,customer_id)
  ON public.bank_users TO dutstar_admin_fn;

ALTER TABLE public.bank_support_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_support_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS dutstar_admin_fn_support_conversation_read ON public.bank_support_conversations;
CREATE POLICY dutstar_admin_fn_support_conversation_read ON public.bank_support_conversations
  FOR SELECT TO dutstar_admin_fn USING (true);
DROP POLICY IF EXISTS dutstar_admin_fn_support_conversation_update ON public.bank_support_conversations;
CREATE POLICY dutstar_admin_fn_support_conversation_update ON public.bank_support_conversations
  FOR UPDATE TO dutstar_admin_fn USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS dutstar_admin_fn_support_message_read ON public.bank_support_messages;
CREATE POLICY dutstar_admin_fn_support_message_read ON public.bank_support_messages
  FOR SELECT TO dutstar_admin_fn USING (true);
DROP POLICY IF EXISTS dutstar_admin_fn_support_message_insert ON public.bank_support_messages;
CREATE POLICY dutstar_admin_fn_support_message_insert ON public.bank_support_messages
  FOR INSERT TO dutstar_admin_fn WITH CHECK (true);

CREATE OR REPLACE FUNCTION private.dutstar_admin_support_conversations_read_v1(
  p_status text DEFAULT NULL,
  p_search text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF p_status IS NOT NULL AND p_status NOT IN ('open','closed') THEN
    RAISE EXCEPTION 'invalid support status filter' USING ERRCODE = '22023';
  END IF;
  IF p_search IS NOT NULL AND length(p_search) > 100 THEN
    RAISE EXCEPTION 'support search is too long' USING ERRCODE = '22023';
  END IF;
  RETURN (
    SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.last_message_at DESC),'[]'::jsonb)
    FROM (
      SELECT c.id,c.user_id AS "userId",
             coalesce(nullif(trim(concat_ws(' ',u.first_name,u.last_name)),''),'DUTSTAR member') AS "customerName",
             u.email AS "customerEmail",c.subject,c.status,c.admin_unread AS "adminUnread",
             (SELECT left(m.body,160) FROM public.bank_support_messages m
               WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS "lastMessagePreview",
             c.last_message_at AS "lastMessageAt",c.created_at AS "createdAt",c.updated_at AS "updatedAt"
        FROM public.bank_support_conversations c
        JOIN public.bank_users u ON u.id=c.user_id
       WHERE (p_status IS NULL OR c.status=p_status)
         AND (p_search IS NULL OR
              c.subject ILIKE '%'||p_search||'%' OR
              u.email ILIKE '%'||p_search||'%' OR
              coalesce(u.first_name,'') ILIKE '%'||p_search||'%' OR
              coalesce(u.last_name,'') ILIKE '%'||p_search||'%' OR
              coalesce(u.customer_id,'') ILIKE '%'||p_search||'%')
       ORDER BY c.last_message_at DESC
       LIMIT 100
    ) q
  );
END;
$function$;

CREATE OR REPLACE FUNCTION private.dutstar_admin_support_messages_read_v1(
  p_conversation_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF p_conversation_id IS NULL THEN
    RAISE EXCEPTION 'invalid support conversation' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.bank_support_conversations WHERE id=p_conversation_id) THEN
    RETURN NULL;
  END IF;
  RETURN (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id',m.id,'conversationId',m.conversation_id,
      'senderRole',m.sender_role,
      'senderName',CASE WHEN m.sender_role='admin' THEN 'You' ELSE 'Customer' END,
      'body',m.body,'createdAt',m.created_at
    ) ORDER BY m.created_at ASC),'[]'::jsonb)
    FROM (
      SELECT id,conversation_id,sender_role,body,created_at
        FROM public.bank_support_messages
       WHERE conversation_id=p_conversation_id
       ORDER BY created_at ASC LIMIT 500
    ) m
  );
END;
$function$;

CREATE OR REPLACE FUNCTION private.dutstar_admin_support_reply_v1(
  p_actor_user_id text,
  p_conversation_id uuid,
  p_body text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_conversation record;
  v_message public.bank_support_messages%ROWTYPE;
BEGIN
  IF p_actor_user_id IS NULL OR length(p_actor_user_id) NOT BETWEEN 1 AND 128
     OR p_conversation_id IS NULL OR p_body IS NULL
     OR length(btrim(p_body)) NOT BETWEEN 1 AND 4000 THEN
    RAISE EXCEPTION 'invalid support reply' USING ERRCODE = '22023';
  END IF;
  SELECT id,user_id INTO v_conversation FROM public.bank_support_conversations
   WHERE id=p_conversation_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'support conversation not found' USING ERRCODE = 'P0002'; END IF;
  INSERT INTO public.bank_support_messages(conversation_id,sender_user_id,sender_role,body,created_at)
  VALUES (v_conversation.id,p_actor_user_id,'admin',btrim(p_body),now())
  RETURNING * INTO v_message;
  UPDATE public.bank_support_conversations SET
    status='open',customer_unread=true,admin_unread=false,
    last_message_at=now(),updated_at=now()
  WHERE id=v_conversation.id;
  INSERT INTO public.bank_audit_logs(actor_user_id,target_user_id,action,reason)
  VALUES (p_actor_user_id,v_conversation.user_id,'support_reply',
    'Authorized administrator replied to a customer support conversation.');
  RETURN jsonb_build_object(
    'id',v_message.id,'conversationId',v_message.conversation_id,
    'senderRole','admin','senderName','You','body',v_message.body,'createdAt',v_message.created_at
  );
END;
$function$;

CREATE OR REPLACE FUNCTION private.dutstar_admin_support_mark_read_v1(
  p_conversation_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_id uuid;
BEGIN
  IF p_conversation_id IS NULL THEN
    RAISE EXCEPTION 'invalid support conversation' USING ERRCODE = '22023';
  END IF;
  UPDATE public.bank_support_conversations
     SET admin_unread=false,updated_at=now()
   WHERE id=p_conversation_id RETURNING id INTO v_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'support conversation not found' USING ERRCODE = 'P0002'; END IF;
  RETURN jsonb_build_object('markedRead',true);
END;
$function$;

GRANT dutstar_admin_fn TO postgres;
SET ROLE dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_support_conversations_read_v1(text,text) OWNER TO dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_support_messages_read_v1(uuid) OWNER TO dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_support_reply_v1(text,uuid,text) OWNER TO dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_support_mark_read_v1(uuid) OWNER TO dutstar_admin_fn;

REVOKE ALL ON FUNCTION private.dutstar_admin_support_conversations_read_v1(text,text)
  FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_write;
REVOKE ALL ON FUNCTION private.dutstar_admin_support_messages_read_v1(uuid)
  FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_write;
REVOKE ALL ON FUNCTION private.dutstar_admin_support_reply_v1(text,uuid,text)
  FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_read;
REVOKE ALL ON FUNCTION private.dutstar_admin_support_mark_read_v1(uuid)
  FROM PUBLIC,anon,authenticated,dutstar_api,dutstar_admin_read;

GRANT EXECUTE ON FUNCTION private.dutstar_admin_support_conversations_read_v1(text,text) TO dutstar_admin_read;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_support_messages_read_v1(uuid) TO dutstar_admin_read;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_support_reply_v1(text,uuid,text) TO dutstar_admin_write;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_support_mark_read_v1(uuid) TO dutstar_admin_write;
RESET ROLE;
REVOKE dutstar_admin_fn FROM postgres;

COMMIT;

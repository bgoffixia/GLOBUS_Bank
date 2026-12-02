-- Push subscription lifecycle; endpoint and key material are encrypted by the Worker.
BEGIN;
CREATE TABLE IF NOT EXISTS public.bank_push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL REFERENCES public.bank_users(id) ON DELETE CASCADE,
  endpoint_hash text NOT NULL CHECK (endpoint_hash ~ '^[a-f0-9]{64}$'),
  encrypted_subscription text NOT NULL,
  device_label text NOT NULL DEFAULT 'This device' CHECK (length(device_label) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  UNIQUE(user_id,endpoint_hash)
);
CREATE INDEX IF NOT EXISTS bank_push_subscriptions_user_idx ON public.bank_push_subscriptions(user_id,created_at DESC);
ALTER TABLE public.bank_push_subscriptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dutstar_api_push_subscriptions_owner ON public.bank_push_subscriptions;
CREATE POLICY dutstar_api_push_subscriptions_owner ON public.bank_push_subscriptions
  FOR ALL TO dutstar_api USING (user_id=private.dutstar_current_clerk_user_id())
  WITH CHECK (user_id=private.dutstar_current_clerk_user_id());
GRANT SELECT (id,user_id,endpoint_hash,encrypted_subscription,device_label,created_at,last_used_at),
  INSERT (id,user_id,endpoint_hash,encrypted_subscription,device_label,created_at),
  UPDATE (encrypted_subscription,device_label,last_used_at),
  DELETE ON public.bank_push_subscriptions TO dutstar_api;
COMMIT;

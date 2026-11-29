-- Narrowly scoped customer-owned Vault setup permissions.
-- The Worker still authenticates Clerk and sets the signed customer identity
-- inside a transaction before using the dutstar_api role.
GRANT UPDATE (
  vault_passcode_hash,
  vault_passcode_failed_attempts,
  vault_passcode_locked_until,
  updated_at
) ON TABLE public.bank_users TO dutstar_api;

-- Permit only a customer to append an audit entry about their own account.
-- No SELECT, UPDATE, or DELETE privileges are granted on the audit table.
GRANT INSERT (actor_user_id, target_user_id, action, reason)
ON TABLE public.bank_audit_logs TO dutstar_api;

CREATE POLICY dutstar_api_audit_self_insert
ON public.bank_audit_logs
FOR INSERT
TO dutstar_api
WITH CHECK (
  actor_user_id = private.dutstar_current_clerk_user_id()
  AND target_user_id = private.dutstar_current_clerk_user_id()
);

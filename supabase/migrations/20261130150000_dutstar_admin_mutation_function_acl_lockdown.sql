-- Re-apply function ACL lockdown while acting as the non-login function owner.
-- ALTER OWNER resets a new function's default PUBLIC EXECUTE grant, so the
-- revocation must be executed after ownership is established and as that owner.
SET ROLE dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_customer_erasure_action_v1(text,text,text,text,text,uuid)
  FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read;
GRANT EXECUTE ON FUNCTION private.dutstar_customer_erasure_action_v1(text,text,text,text,text,uuid)
  TO dutstar_admin_write;
REVOKE ALL ON FUNCTION private.dutstar_admin_customer_access_update_v1(text,text,boolean,boolean,boolean,text)
  FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_customer_access_update_v1(text,text,boolean,boolean,boolean,text)
  TO dutstar_admin_write;
REVOKE ALL ON FUNCTION private.dutstar_admin_restriction_mutation_v1(text,text,text,uuid,text,uuid,timestamptz,timestamptz,text)
  FROM PUBLIC, anon, authenticated, dutstar_api, dutstar_admin_read;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_restriction_mutation_v1(text,text,text,uuid,text,uuid,timestamptz,timestamptz,text)
  TO dutstar_admin_write;
RESET ROLE;

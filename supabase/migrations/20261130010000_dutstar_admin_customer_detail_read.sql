-- Read-only, bounded admin customer detail. Never exposes credential hashes or payment secrets.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='dutstar_admin_fn')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='dutstar_admin_read') THEN
    RAISE EXCEPTION 'DUTSTAR admin read roles must be provisioned first';
  END IF;
END $$;

GRANT SELECT (id,email,customer_id,first_name,last_name,address,phone,country,date_of_birth,
  city_of_origin,occupation,profile_setup_completed_at,testing_mode_disabled,transfer_access_granted,support_access_granted,
  transaction_pin_hash,account_status,account_tier_id,admin_account_tier,account_restriction_reason,
  account_restriction_notes,account_restricted_at,vault_subscription_status,vault_subscription_expires_at,
  vault_subscription_requested_at,vault_subscription_reason,vault_subscription_plan,
  vault_subscription_amount_minor,vault_subscription_auto_renew,created_at)
  ON public.bank_users TO dutstar_admin_fn;
GRANT SELECT (id,user_id,currency,status,restriction_reason,restriction_notes,restricted_at,created_at)
  ON public.bank_wallets TO dutstar_admin_fn;
GRANT SELECT (id,reference,initiated_by_user_id,from_user_id,to_user_id,from_wallet_id,to_wallet_id,
  type,status,currency,amount_minor,fee_minor,counterparty,description,mode,created_at,receipt_template,transaction_date)
  ON public.bank_transactions TO dutstar_admin_fn;
GRANT SELECT (id,transaction_id,wallet_id,side,amount_minor,created_at)
  ON public.bank_ledger_entries TO dutstar_admin_fn;
GRANT SELECT (id,user_id,transaction_id,type,status,amount_minor,created_at)
  ON public.bank_sandbox_requests TO dutstar_admin_fn;
GRANT SELECT (id,actor_user_id,target_user_id,action,reason,created_at)
  ON public.bank_audit_logs TO dutstar_admin_fn;
GRANT SELECT (id,user_id,wallet_id,restriction_type,status,reason,effective_at,expires_at,
  internal_notes,created_by_user_id,removed_by_user_id,removed_at,removal_reason,created_at)
  ON public.bank_restrictions TO dutstar_admin_fn;

ALTER TABLE public.bank_wallets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dutstar_admin_fn_wallets_read ON public.bank_wallets;
CREATE POLICY dutstar_admin_fn_wallets_read ON public.bank_wallets
  FOR SELECT TO dutstar_admin_fn USING (true);
DROP POLICY IF EXISTS dutstar_admin_fn_audit_read ON public.bank_audit_logs;
CREATE POLICY dutstar_admin_fn_audit_read ON public.bank_audit_logs
  FOR SELECT TO dutstar_admin_fn USING (true);

GRANT dutstar_admin_fn TO postgres;
GRANT USAGE, CREATE ON SCHEMA private TO dutstar_admin_fn;
SET LOCAL ROLE dutstar_admin_fn;
CREATE OR REPLACE FUNCTION private.dutstar_admin_customer_detail_v1(p_user_id text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_user record; v_wallets jsonb; v_transactions jsonb; v_audit jsonb; v_count integer;
BEGIN
  IF p_user_id IS NULL OR length(p_user_id)<1 OR length(p_user_id)>128 THEN
    RAISE EXCEPTION 'Invalid customer identifier';
  END IF;
  SELECT id,email,customer_id,first_name,last_name,address,phone,country,date_of_birth,
    city_of_origin,occupation,profile_setup_completed_at,testing_mode_disabled,transfer_access_granted,support_access_granted,
    transaction_pin_hash,account_status,account_tier_id,admin_account_tier,account_restriction_reason,
    account_restriction_notes,account_restricted_at,vault_subscription_status,vault_subscription_expires_at,
    vault_subscription_requested_at,vault_subscription_reason,vault_subscription_plan,
    vault_subscription_amount_minor,vault_subscription_auto_renew,created_at,
    CASE WHEN account_status='suspended' THEN 'suspended'
         WHEN account_status='restricted' OR EXISTS (
           SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=bank_users.id
             AND r.wallet_id IS NULL AND r.status='active' AND r.effective_at<=now()
             AND (r.expires_at IS NULL OR r.expires_at>now())
         ) THEN 'restricted' ELSE 'active' END AS effective_status
    INTO v_user FROM public.bank_users WHERE id=p_user_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id',w.id,'currency',w.currency::text,
    'available',to_char((coalesce(l.balance_minor,0)-coalesce(p.reserved_minor,0))/100.0,'FM999999999999990.00'),
    'pending',to_char(coalesce(p.pending_minor,0)/100.0,'FM999999999999990.00'),
    'reserved',to_char(coalesce(p.reserved_minor,0)/100.0,'FM999999999999990.00'),
    'status',CASE WHEN w.status='restricted' OR coalesce(r.frozen,false) THEN 'restricted' ELSE 'active' END
  ) ORDER BY w.currency),'[]'::jsonb) INTO v_wallets
  FROM public.bank_wallets w
  LEFT JOIN LATERAL (SELECT coalesce(sum(CASE WHEN le.side='credit' THEN le.amount_minor ELSE -le.amount_minor END),0) balance_minor
    FROM public.bank_ledger_entries le WHERE le.wallet_id=w.id) l ON true
  LEFT JOIN LATERAL (SELECT
    coalesce(sum(CASE WHEN q.type='deposit' AND t.to_wallet_id=w.id AND q.status IN ('pending_review','pending_provider_setup') THEN q.amount_minor ELSE 0 END),0) pending_minor,
    coalesce(sum(CASE WHEN q.type='withdrawal' AND t.from_wallet_id=w.id AND q.status IN ('pending_review','pending_provider_setup') THEN q.amount_minor ELSE 0 END),0) reserved_minor
    FROM public.bank_sandbox_requests q JOIN public.bank_transactions t ON t.id=q.transaction_id
    WHERE q.user_id=p_user_id) p ON true
  LEFT JOIN LATERAL (SELECT exists(SELECT 1 FROM public.bank_restrictions x WHERE x.user_id=p_user_id AND x.wallet_id=w.id
    AND x.restriction_type='freeze_wallet' AND x.status='active' AND x.effective_at<=now()
    AND (x.expires_at IS NULL OR x.expires_at>now())) frozen) r ON true
  WHERE w.user_id=p_user_id;

  SELECT count(*)::integer INTO v_count FROM public.bank_transactions t
   WHERE p_user_id IN (t.initiated_by_user_id,t.from_user_id,t.to_user_id);
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id',x.id,'reference',x.reference,'type',x.type::text,'status',x.status::text,
    'receiptTemplate',coalesce(x.receipt_template,'standard'),'currency',x.currency::text,
    'amount',to_char(x.amount_minor/100.0,'FM999999999999990.00'),
    'fee',to_char(x.fee_minor/100.0,'FM999999999999990.00'),
    'counterparty',x.counterparty,'description',coalesce(x.description,''),'mode',coalesce(x.mode,'internal_ledger'),
    'transactionDate',x.transaction_date,'createdAt',x.created_at
  ) ORDER BY x.created_at DESC),'[]'::jsonb) INTO v_transactions
  FROM (SELECT t.* FROM public.bank_transactions t
    WHERE p_user_id IN (t.initiated_by_user_id,t.from_user_id,t.to_user_id)
    ORDER BY t.created_at DESC LIMIT 20) x;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id',a.id,'actorName',coalesce(nullif(trim(concat_ws(' ',actor.first_name,actor.last_name)),''),'DUTSTAR administrator'),
    'actorEmail',coalesce(actor.email,''),'targetName',coalesce(nullif(trim(concat_ws(' ',v_user.first_name,v_user.last_name)),''),'DUTSTAR member'),
    'targetEmail',v_user.email,'action',a.action,'reason',coalesce(a.reason,''),'createdAt',a.created_at
  ) ORDER BY a.created_at DESC),'[]'::jsonb) INTO v_audit
  FROM (SELECT * FROM public.bank_audit_logs WHERE target_user_id=p_user_id ORDER BY created_at DESC LIMIT 50) a
  JOIN public.bank_users actor ON actor.id=a.actor_user_id AND actor.email ~* '^[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}

  RETURN jsonb_build_object(
    'user',jsonb_build_object(
      'id',v_user.id,'email',v_user.email,'accountTierName',
      CASE coalesce(v_user.admin_account_tier,v_user.account_tier_id,'standard')
        WHEN 'gold' THEN 'Gold' WHEN 'silver' THEN 'Silver' WHEN 'bronze' THEN 'Bronze' ELSE 'Standard' END,
      'accountTierSource',CASE WHEN v_user.admin_account_tier IS NOT NULL THEN 'admin_assignment' ELSE 'default' END,
      'adminAccountTier',CASE WHEN v_user.admin_account_tier IN ('standard','silver','gold','bronze') THEN v_user.admin_account_tier ELSE NULL END,'customerId',v_user.customer_id,
      'firstName',v_user.first_name,'lastName',v_user.last_name,'address',v_user.address,'country',v_user.country,
      'accountStatus',v_user.effective_status,'accountRestrictionReason',v_user.account_restriction_reason,
      'accountRestrictionNotes',v_user.account_restriction_notes,'accountRestrictedAt',v_user.account_restricted_at,
      'profileSetupCompletedAt',v_user.profile_setup_completed_at,'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
      'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
      'vaultSubscriptionStatus',CASE WHEN v_user.vault_subscription_status IN ('inactive','pending','active','rejected','expired') THEN v_user.vault_subscription_status ELSE 'inactive' END,'vaultSubscriptionExpiresAt',v_user.vault_subscription_expires_at,
      'vaultSubscriptionRequestedAt',v_user.vault_subscription_requested_at,'vaultSubscriptionReason',v_user.vault_subscription_reason,
      'vaultSubscriptionPlan',CASE WHEN v_user.vault_subscription_plan IN ('1m','3m','1y') THEN v_user.vault_subscription_plan ELSE NULL END,'vaultSubscriptionAmountMinor',nullif(v_user.vault_subscription_amount_minor,''),
      'vaultSubscriptionAutoRenew',coalesce(v_user.vault_subscription_auto_renew,false),
      'walletCount',jsonb_array_length(v_wallets),'createdAt',v_user.created_at
    ),
    'address',v_user.address,'phone',v_user.phone,'dateOfBirth',v_user.date_of_birth,
    'cityOfOrigin',v_user.city_of_origin,'occupation',v_user.occupation,
    'profileSetupCompletedAt',v_user.profile_setup_completed_at,
    'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
    'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
    'supportAccessGranted',coalesce(v_user.support_access_granted,false),
    'transactionPinConfigured',(v_user.transaction_pin_hash IS NOT NULL),
    'transactionCount',v_count,'wallets',v_wallets,'transactions',v_transactions,
    'administrativeHistory',v_audit
  );
END;
$function$;
RESET ROLE;
REVOKE CREATE ON SCHEMA private FROM dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_customer_detail_v1(text) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_customer_detail_v1(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_customer_detail_v1(text) TO dutstar_admin_read;
REVOKE dutstar_admin_fn FROM postgres;
),'[]'::jsonb) INTO v_audit
  FROM (SELECT * FROM public.bank_audit_logs WHERE target_user_id=p_user_id ORDER BY created_at DESC LIMIT 50) a
  LEFT JOIN public.bank_users actor ON actor.id=a.actor_user_id;

  RETURN jsonb_build_object(
    'user',jsonb_build_object(
      'id',v_user.id,'email',v_user.email,'accountTierName',
      CASE coalesce(v_user.admin_account_tier,v_user.account_tier_id,'standard')
        WHEN 'gold' THEN 'Gold' WHEN 'silver' THEN 'Silver' WHEN 'bronze' THEN 'Bronze' ELSE 'Standard' END,
      'accountTierSource',CASE WHEN v_user.admin_account_tier IS NOT NULL THEN 'admin_assignment' ELSE 'default' END,
      'adminAccountTier',v_user.admin_account_tier,'customerId',v_user.customer_id,
      'firstName',v_user.first_name,'lastName',v_user.last_name,'address',v_user.address,'country',v_user.country,
      'accountStatus',v_user.effective_status,'accountRestrictionReason',v_user.account_restriction_reason,
      'accountRestrictionNotes',v_user.account_restriction_notes,'accountRestrictedAt',v_user.account_restricted_at,
      'profileSetupCompletedAt',v_user.profile_setup_completed_at,'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
      'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
      'vaultSubscriptionStatus',coalesce(v_user.vault_subscription_status,'inactive'),'vaultSubscriptionExpiresAt',v_user.vault_subscription_expires_at,
      'vaultSubscriptionRequestedAt',v_user.vault_subscription_requested_at,'vaultSubscriptionReason',v_user.vault_subscription_reason,
      'vaultSubscriptionPlan',v_user.vault_subscription_plan,'vaultSubscriptionAmountMinor',v_user.vault_subscription_amount_minor,
      'vaultSubscriptionAutoRenew',coalesce(v_user.vault_subscription_auto_renew,false),
      'walletCount',jsonb_array_length(v_wallets),'createdAt',v_user.created_at
    ),
    'address',v_user.address,'phone',v_user.phone,'dateOfBirth',v_user.date_of_birth,
    'cityOfOrigin',v_user.city_of_origin,'occupation',v_user.occupation,
    'profileSetupCompletedAt',v_user.profile_setup_completed_at,
    'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
    'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
    'supportAccessGranted',coalesce(v_user.support_access_granted,false),
    'transactionPinConfigured',(v_user.transaction_pin_hash IS NOT NULL),
    'transactionCount',v_count,'wallets',v_wallets,'transactions',v_transactions,
    'administrativeHistory',v_audit
  );
END;
$function$;
RESET ROLE;
REVOKE CREATE ON SCHEMA private FROM dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_customer_detail_v1(text) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_customer_detail_v1(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_customer_detail_v1(text) TO dutstar_admin_read;
REVOKE dutstar_admin_fn FROM postgres;
),'[]'::jsonb) INTO v_audit
  FROM (SELECT * FROM public.bank_audit_logs WHERE target_user_id=p_user_id ORDER BY created_at DESC LIMIT 50) a
  LEFT JOIN public.bank_users actor ON actor.id=a.actor_user_id;

  RETURN jsonb_build_object(
    'user',jsonb_build_object(
      'id',v_user.id,'email',v_user.email,'accountTierName',
      CASE coalesce(v_user.admin_account_tier,v_user.account_tier_id,'standard')
        WHEN 'gold' THEN 'Gold' WHEN 'silver' THEN 'Silver' WHEN 'bronze' THEN 'Bronze' ELSE 'Standard' END,
      'accountTierSource',CASE WHEN v_user.admin_account_tier IS NOT NULL THEN 'admin_assignment' ELSE 'default' END,
      'adminAccountTier',CASE WHEN v_user.admin_account_tier IN ('standard','silver','gold','bronze') THEN v_user.admin_account_tier ELSE NULL END,'customerId',v_user.customer_id,
      'firstName',v_user.first_name,'lastName',v_user.last_name,'address',v_user.address,'country',v_user.country,
      'accountStatus',v_user.effective_status,'accountRestrictionReason',v_user.account_restriction_reason,
      'accountRestrictionNotes',v_user.account_restriction_notes,'accountRestrictedAt',v_user.account_restricted_at,
      'profileSetupCompletedAt',v_user.profile_setup_completed_at,'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
      'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
      'vaultSubscriptionStatus',CASE WHEN v_user.vault_subscription_status IN ('inactive','pending','active','rejected','expired') THEN v_user.vault_subscription_status ELSE 'inactive' END,'vaultSubscriptionExpiresAt',v_user.vault_subscription_expires_at,
      'vaultSubscriptionRequestedAt',v_user.vault_subscription_requested_at,'vaultSubscriptionReason',v_user.vault_subscription_reason,
      'vaultSubscriptionPlan',CASE WHEN v_user.vault_subscription_plan IN ('1m','3m','1y') THEN v_user.vault_subscription_plan ELSE NULL END,'vaultSubscriptionAmountMinor',nullif(v_user.vault_subscription_amount_minor,''),
      'vaultSubscriptionAutoRenew',coalesce(v_user.vault_subscription_auto_renew,false),
      'walletCount',jsonb_array_length(v_wallets),'createdAt',v_user.created_at
    ),
    'address',v_user.address,'phone',v_user.phone,'dateOfBirth',v_user.date_of_birth,
    'cityOfOrigin',v_user.city_of_origin,'occupation',v_user.occupation,
    'profileSetupCompletedAt',v_user.profile_setup_completed_at,
    'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
    'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
    'supportAccessGranted',coalesce(v_user.support_access_granted,false),
    'transactionPinConfigured',(v_user.transaction_pin_hash IS NOT NULL),
    'transactionCount',v_count,'wallets',v_wallets,'transactions',v_transactions,
    'administrativeHistory',v_audit
  );
END;
$function$;
RESET ROLE;
REVOKE CREATE ON SCHEMA private FROM dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_customer_detail_v1(text) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_customer_detail_v1(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_customer_detail_v1(text) TO dutstar_admin_read;
REVOKE dutstar_admin_fn FROM postgres;
),'[]'::jsonb) INTO v_audit
  FROM (SELECT * FROM public.bank_audit_logs WHERE target_user_id=p_user_id ORDER BY created_at DESC LIMIT 50) a
  LEFT JOIN public.bank_users actor ON actor.id=a.actor_user_id;

  RETURN jsonb_build_object(
    'user',jsonb_build_object(
      'id',v_user.id,'email',v_user.email,'accountTierName',
      CASE coalesce(v_user.admin_account_tier,v_user.account_tier_id,'standard')
        WHEN 'gold' THEN 'Gold' WHEN 'silver' THEN 'Silver' WHEN 'bronze' THEN 'Bronze' ELSE 'Standard' END,
      'accountTierSource',CASE WHEN v_user.admin_account_tier IS NOT NULL THEN 'admin_assignment' ELSE 'default' END,
      'adminAccountTier',v_user.admin_account_tier,'customerId',v_user.customer_id,
      'firstName',v_user.first_name,'lastName',v_user.last_name,'address',v_user.address,'country',v_user.country,
      'accountStatus',v_user.effective_status,'accountRestrictionReason',v_user.account_restriction_reason,
      'accountRestrictionNotes',v_user.account_restriction_notes,'accountRestrictedAt',v_user.account_restricted_at,
      'profileSetupCompletedAt',v_user.profile_setup_completed_at,'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
      'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
      'vaultSubscriptionStatus',coalesce(v_user.vault_subscription_status,'inactive'),'vaultSubscriptionExpiresAt',v_user.vault_subscription_expires_at,
      'vaultSubscriptionRequestedAt',v_user.vault_subscription_requested_at,'vaultSubscriptionReason',v_user.vault_subscription_reason,
      'vaultSubscriptionPlan',v_user.vault_subscription_plan,'vaultSubscriptionAmountMinor',v_user.vault_subscription_amount_minor,
      'vaultSubscriptionAutoRenew',coalesce(v_user.vault_subscription_auto_renew,false),
      'walletCount',jsonb_array_length(v_wallets),'createdAt',v_user.created_at
    ),
    'address',v_user.address,'phone',v_user.phone,'dateOfBirth',v_user.date_of_birth,
    'cityOfOrigin',v_user.city_of_origin,'occupation',v_user.occupation,
    'profileSetupCompletedAt',v_user.profile_setup_completed_at,
    'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
    'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
    'supportAccessGranted',coalesce(v_user.support_access_granted,false),
    'transactionPinConfigured',(v_user.transaction_pin_hash IS NOT NULL),
    'transactionCount',v_count,'wallets',v_wallets,'transactions',v_transactions,
    'administrativeHistory',v_audit
  );
END;
$function$;
RESET ROLE;
REVOKE CREATE ON SCHEMA private FROM dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_customer_detail_v1(text) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_customer_detail_v1(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_customer_detail_v1(text) TO dutstar_admin_read;
REVOKE dutstar_admin_fn FROM postgres;
;

  RETURN jsonb_build_object(
    'user',jsonb_build_object(
      'id',v_user.id,'email',v_user.email,'accountTierName',
      CASE coalesce(v_user.admin_account_tier,v_user.account_tier_id,'standard')
        WHEN 'gold' THEN 'Gold' WHEN 'silver' THEN 'Silver' WHEN 'bronze' THEN 'Bronze' ELSE 'Standard' END,
      'accountTierSource',CASE WHEN v_user.admin_account_tier IS NOT NULL THEN 'admin_assignment' ELSE 'default' END,
      'adminAccountTier',CASE WHEN v_user.admin_account_tier IN ('standard','silver','gold','bronze') THEN v_user.admin_account_tier ELSE NULL END,'customerId',v_user.customer_id,
      'firstName',v_user.first_name,'lastName',v_user.last_name,'address',v_user.address,'country',v_user.country,
      'accountStatus',v_user.effective_status,'accountRestrictionReason',v_user.account_restriction_reason,
      'accountRestrictionNotes',v_user.account_restriction_notes,'accountRestrictedAt',v_user.account_restricted_at,
      'profileSetupCompletedAt',v_user.profile_setup_completed_at,'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
      'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
      'vaultSubscriptionStatus',CASE WHEN v_user.vault_subscription_status IN ('inactive','pending','active','rejected','expired') THEN v_user.vault_subscription_status ELSE 'inactive' END,'vaultSubscriptionExpiresAt',v_user.vault_subscription_expires_at,
      'vaultSubscriptionRequestedAt',v_user.vault_subscription_requested_at,'vaultSubscriptionReason',v_user.vault_subscription_reason,
      'vaultSubscriptionPlan',CASE WHEN v_user.vault_subscription_plan IN ('1m','3m','1y') THEN v_user.vault_subscription_plan ELSE NULL END,'vaultSubscriptionAmountMinor',nullif(v_user.vault_subscription_amount_minor,''),
      'vaultSubscriptionAutoRenew',coalesce(v_user.vault_subscription_auto_renew,false),
      'walletCount',jsonb_array_length(v_wallets),'createdAt',v_user.created_at
    ),
    'address',v_user.address,'phone',v_user.phone,'dateOfBirth',v_user.date_of_birth,
    'cityOfOrigin',v_user.city_of_origin,'occupation',v_user.occupation,
    'profileSetupCompletedAt',v_user.profile_setup_completed_at,
    'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
    'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
    'supportAccessGranted',coalesce(v_user.support_access_granted,false),
    'transactionPinConfigured',(v_user.transaction_pin_hash IS NOT NULL),
    'transactionCount',v_count,'wallets',v_wallets,'transactions',v_transactions,
    'administrativeHistory',v_audit
  );
END;
$function$;
RESET ROLE;
REVOKE CREATE ON SCHEMA private FROM dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_customer_detail_v1(text) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_customer_detail_v1(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_customer_detail_v1(text) TO dutstar_admin_read;
REVOKE dutstar_admin_fn FROM postgres;
),'[]'::jsonb) INTO v_audit
  FROM (SELECT * FROM public.bank_audit_logs WHERE target_user_id=p_user_id ORDER BY created_at DESC LIMIT 50) a
  LEFT JOIN public.bank_users actor ON actor.id=a.actor_user_id;

  RETURN jsonb_build_object(
    'user',jsonb_build_object(
      'id',v_user.id,'email',v_user.email,'accountTierName',
      CASE coalesce(v_user.admin_account_tier,v_user.account_tier_id,'standard')
        WHEN 'gold' THEN 'Gold' WHEN 'silver' THEN 'Silver' WHEN 'bronze' THEN 'Bronze' ELSE 'Standard' END,
      'accountTierSource',CASE WHEN v_user.admin_account_tier IS NOT NULL THEN 'admin_assignment' ELSE 'default' END,
      'adminAccountTier',v_user.admin_account_tier,'customerId',v_user.customer_id,
      'firstName',v_user.first_name,'lastName',v_user.last_name,'address',v_user.address,'country',v_user.country,
      'accountStatus',v_user.effective_status,'accountRestrictionReason',v_user.account_restriction_reason,
      'accountRestrictionNotes',v_user.account_restriction_notes,'accountRestrictedAt',v_user.account_restricted_at,
      'profileSetupCompletedAt',v_user.profile_setup_completed_at,'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
      'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
      'vaultSubscriptionStatus',coalesce(v_user.vault_subscription_status,'inactive'),'vaultSubscriptionExpiresAt',v_user.vault_subscription_expires_at,
      'vaultSubscriptionRequestedAt',v_user.vault_subscription_requested_at,'vaultSubscriptionReason',v_user.vault_subscription_reason,
      'vaultSubscriptionPlan',v_user.vault_subscription_plan,'vaultSubscriptionAmountMinor',v_user.vault_subscription_amount_minor,
      'vaultSubscriptionAutoRenew',coalesce(v_user.vault_subscription_auto_renew,false),
      'walletCount',jsonb_array_length(v_wallets),'createdAt',v_user.created_at
    ),
    'address',v_user.address,'phone',v_user.phone,'dateOfBirth',v_user.date_of_birth,
    'cityOfOrigin',v_user.city_of_origin,'occupation',v_user.occupation,
    'profileSetupCompletedAt',v_user.profile_setup_completed_at,
    'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
    'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
    'supportAccessGranted',coalesce(v_user.support_access_granted,false),
    'transactionPinConfigured',(v_user.transaction_pin_hash IS NOT NULL),
    'transactionCount',v_count,'wallets',v_wallets,'transactions',v_transactions,
    'administrativeHistory',v_audit
  );
END;
$function$;
RESET ROLE;
REVOKE CREATE ON SCHEMA private FROM dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_customer_detail_v1(text) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_customer_detail_v1(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_customer_detail_v1(text) TO dutstar_admin_read;
REVOKE dutstar_admin_fn FROM postgres;
),'[]'::jsonb) INTO v_audit
  FROM (SELECT * FROM public.bank_audit_logs WHERE target_user_id=p_user_id ORDER BY created_at DESC LIMIT 50) a
  LEFT JOIN public.bank_users actor ON actor.id=a.actor_user_id;

  RETURN jsonb_build_object(
    'user',jsonb_build_object(
      'id',v_user.id,'email',v_user.email,'accountTierName',
      CASE coalesce(v_user.admin_account_tier,v_user.account_tier_id,'standard')
        WHEN 'gold' THEN 'Gold' WHEN 'silver' THEN 'Silver' WHEN 'bronze' THEN 'Bronze' ELSE 'Standard' END,
      'accountTierSource',CASE WHEN v_user.admin_account_tier IS NOT NULL THEN 'admin_assignment' ELSE 'default' END,
      'adminAccountTier',CASE WHEN v_user.admin_account_tier IN ('standard','silver','gold','bronze') THEN v_user.admin_account_tier ELSE NULL END,'customerId',v_user.customer_id,
      'firstName',v_user.first_name,'lastName',v_user.last_name,'address',v_user.address,'country',v_user.country,
      'accountStatus',v_user.effective_status,'accountRestrictionReason',v_user.account_restriction_reason,
      'accountRestrictionNotes',v_user.account_restriction_notes,'accountRestrictedAt',v_user.account_restricted_at,
      'profileSetupCompletedAt',v_user.profile_setup_completed_at,'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
      'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
      'vaultSubscriptionStatus',CASE WHEN v_user.vault_subscription_status IN ('inactive','pending','active','rejected','expired') THEN v_user.vault_subscription_status ELSE 'inactive' END,'vaultSubscriptionExpiresAt',v_user.vault_subscription_expires_at,
      'vaultSubscriptionRequestedAt',v_user.vault_subscription_requested_at,'vaultSubscriptionReason',v_user.vault_subscription_reason,
      'vaultSubscriptionPlan',CASE WHEN v_user.vault_subscription_plan IN ('1m','3m','1y') THEN v_user.vault_subscription_plan ELSE NULL END,'vaultSubscriptionAmountMinor',nullif(v_user.vault_subscription_amount_minor,''),
      'vaultSubscriptionAutoRenew',coalesce(v_user.vault_subscription_auto_renew,false),
      'walletCount',jsonb_array_length(v_wallets),'createdAt',v_user.created_at
    ),
    'address',v_user.address,'phone',v_user.phone,'dateOfBirth',v_user.date_of_birth,
    'cityOfOrigin',v_user.city_of_origin,'occupation',v_user.occupation,
    'profileSetupCompletedAt',v_user.profile_setup_completed_at,
    'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
    'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
    'supportAccessGranted',coalesce(v_user.support_access_granted,false),
    'transactionPinConfigured',(v_user.transaction_pin_hash IS NOT NULL),
    'transactionCount',v_count,'wallets',v_wallets,'transactions',v_transactions,
    'administrativeHistory',v_audit
  );
END;
$function$;
RESET ROLE;
REVOKE CREATE ON SCHEMA private FROM dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_customer_detail_v1(text) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_customer_detail_v1(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_customer_detail_v1(text) TO dutstar_admin_read;
REVOKE dutstar_admin_fn FROM postgres;
),'[]'::jsonb) INTO v_audit
  FROM (SELECT * FROM public.bank_audit_logs WHERE target_user_id=p_user_id ORDER BY created_at DESC LIMIT 50) a
  LEFT JOIN public.bank_users actor ON actor.id=a.actor_user_id;

  RETURN jsonb_build_object(
    'user',jsonb_build_object(
      'id',v_user.id,'email',v_user.email,'accountTierName',
      CASE coalesce(v_user.admin_account_tier,v_user.account_tier_id,'standard')
        WHEN 'gold' THEN 'Gold' WHEN 'silver' THEN 'Silver' WHEN 'bronze' THEN 'Bronze' ELSE 'Standard' END,
      'accountTierSource',CASE WHEN v_user.admin_account_tier IS NOT NULL THEN 'admin_assignment' ELSE 'default' END,
      'adminAccountTier',v_user.admin_account_tier,'customerId',v_user.customer_id,
      'firstName',v_user.first_name,'lastName',v_user.last_name,'address',v_user.address,'country',v_user.country,
      'accountStatus',v_user.effective_status,'accountRestrictionReason',v_user.account_restriction_reason,
      'accountRestrictionNotes',v_user.account_restriction_notes,'accountRestrictedAt',v_user.account_restricted_at,
      'profileSetupCompletedAt',v_user.profile_setup_completed_at,'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
      'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
      'vaultSubscriptionStatus',coalesce(v_user.vault_subscription_status,'inactive'),'vaultSubscriptionExpiresAt',v_user.vault_subscription_expires_at,
      'vaultSubscriptionRequestedAt',v_user.vault_subscription_requested_at,'vaultSubscriptionReason',v_user.vault_subscription_reason,
      'vaultSubscriptionPlan',v_user.vault_subscription_plan,'vaultSubscriptionAmountMinor',v_user.vault_subscription_amount_minor,
      'vaultSubscriptionAutoRenew',coalesce(v_user.vault_subscription_auto_renew,false),
      'walletCount',jsonb_array_length(v_wallets),'createdAt',v_user.created_at
    ),
    'address',v_user.address,'phone',v_user.phone,'dateOfBirth',v_user.date_of_birth,
    'cityOfOrigin',v_user.city_of_origin,'occupation',v_user.occupation,
    'profileSetupCompletedAt',v_user.profile_setup_completed_at,
    'testingModeDisabled',coalesce(v_user.testing_mode_disabled,false),
    'transferAccessGranted',coalesce(v_user.transfer_access_granted,false),
    'supportAccessGranted',coalesce(v_user.support_access_granted,false),
    'transactionPinConfigured',(v_user.transaction_pin_hash IS NOT NULL),
    'transactionCount',v_count,'wallets',v_wallets,'transactions',v_transactions,
    'administrativeHistory',v_audit
  );
END;
$function$;
RESET ROLE;
REVOKE CREATE ON SCHEMA private FROM dutstar_admin_fn;
ALTER FUNCTION private.dutstar_admin_customer_detail_v1(text) OWNER TO dutstar_admin_fn;
REVOKE ALL ON FUNCTION private.dutstar_admin_customer_detail_v1(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.dutstar_admin_customer_detail_v1(text) TO dutstar_admin_read;
REVOKE dutstar_admin_fn FROM postgres;

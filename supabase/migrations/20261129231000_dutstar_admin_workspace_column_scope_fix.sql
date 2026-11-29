-- Correct the workspace reader to select only the columns explicitly granted to dutstar_admin_fn.
GRANT dutstar_admin_fn TO postgres;
GRANT USAGE, CREATE ON SCHEMA private TO dutstar_admin_fn;
SET LOCAL ROLE dutstar_admin_fn;
CREATE OR REPLACE FUNCTION private.dutstar_admin_workspace_read_v1(
  p_kind text,
  p_search text DEFAULT NULL,
  p_status text DEFAULT NULL,
  p_currency text DEFAULT NULL,
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 25,
  p_customer text DEFAULT NULL,
  p_type text DEFAULT NULL,
  p_from_date date DEFAULT NULL,
  p_to_date date DEFAULT NULL,
  p_min_amount numeric DEFAULT NULL,
  p_max_amount numeric DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_page integer := greatest(coalesce(p_page,1),1);
  v_size integer := least(greatest(coalesce(p_page_size,25),1),100);
  v_search text := nullif(left(trim(coalesce(p_search,'')),100),'');
  v_customer text := nullif(left(trim(coalesce(p_customer,'')),100),'');
  v_total integer;
  v_items jsonb;
BEGIN
  IF p_kind = 'users' THEN
    WITH filtered AS (
      SELECT u.id,u.email,u.customer_id,u.first_name,u.last_name,u.address,u.country,
        u.account_status,u.account_restriction_reason,u.account_restriction_notes,u.account_restricted_at,
        u.profile_setup_completed_at,u.testing_mode_disabled,u.transfer_access_granted,
        u.vault_subscription_status,u.vault_subscription_requested_at,u.vault_subscription_expires_at,
        u.vault_subscription_reason,u.vault_subscription_plan,u.vault_subscription_amount_minor,
        u.vault_subscription_auto_renew,u.created_at,u.account_tier_id,u.admin_account_tier,
        CASE WHEN u.account_status = 'suspended' THEN 'suspended'
             WHEN u.account_status = 'restricted' OR EXISTS (
               SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=u.id
                 AND r.wallet_id IS NULL AND r.status='active' AND r.effective_at<=now()
                 AND (r.expires_at IS NULL OR r.expires_at>now())
             ) THEN 'restricted' ELSE 'active' END AS effective_status
      FROM public.bank_users u
      WHERE (v_search IS NULL OR u.email ILIKE '%'||v_search||'%'
        OR coalesce(u.first_name,'') ILIKE '%'||v_search||'%'
        OR coalesce(u.last_name,'') ILIKE '%'||v_search||'%'
        OR coalesce(u.customer_id,'') ILIKE '%'||v_search||'%')
        AND (p_status IS NULL OR p_status='' OR
          (p_status='active' AND u.account_status='active') OR
          (p_status='restricted' AND (u.account_status='restricted' OR EXISTS (
            SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=u.id AND r.wallet_id IS NULL
              AND r.status='active' AND r.effective_at<=now() AND (r.expires_at IS NULL OR r.expires_at>now())
          ))) OR (p_status='suspended' AND u.account_status='suspended'))
        AND (p_type IS NULL OR p_type='' OR u.vault_subscription_status=p_type)
    )
    SELECT (SELECT count(*)::integer FROM filtered),
      coalesce(jsonb_agg(jsonb_build_object(
        'id',x.id,'email',x.email,'accountTierName',
          CASE coalesce(x.admin_account_tier,x.account_tier_id,'standard')
            WHEN 'gold' THEN 'Gold' WHEN 'silver' THEN 'Silver' WHEN 'bronze' THEN 'Bronze' ELSE 'Standard' END,
        'accountTierSource',CASE WHEN x.admin_account_tier IS NOT NULL THEN 'admin_assignment' ELSE 'default' END,
        'adminAccountTier',x.admin_account_tier,'customerId',x.customer_id,
        'firstName',x.first_name,'lastName',x.last_name,'address',x.address,'country',x.country,
        'accountStatus',x.effective_status,'accountRestrictionReason',x.account_restriction_reason,
        'accountRestrictionNotes',x.account_restriction_notes,'accountRestrictedAt',x.account_restricted_at,
        'profileSetupCompletedAt',x.profile_setup_completed_at,'testingModeDisabled',x.testing_mode_disabled,
        'transferAccessGranted',x.transfer_access_granted,'vaultSubscriptionStatus',x.vault_subscription_status,
        'vaultSubscriptionRequestedAt',x.vault_subscription_requested_at,
        'vaultSubscriptionExpiresAt',x.vault_subscription_expires_at,
        'vaultSubscriptionReason',x.vault_subscription_reason,'vaultSubscriptionPlan',x.vault_subscription_plan,
        'vaultSubscriptionAmountMinor',x.vault_subscription_amount_minor,
        'vaultSubscriptionAutoRenew',x.vault_subscription_auto_renew,
        'walletCount',(SELECT count(*)::integer FROM public.bank_wallets w WHERE w.user_id=x.id),
        'createdAt',x.created_at
      ) ORDER BY x.created_at DESC) FILTER (WHERE x.id IS NOT NULL),'[]'::jsonb)
      INTO v_total,v_items
      FROM (SELECT * FROM filtered ORDER BY created_at DESC LIMIT v_size OFFSET (v_page-1)*v_size) x;
    RETURN jsonb_build_object('items',v_items,'total',v_total,'page',v_page,'pageSize',v_size);
  ELSIF p_kind = 'accounts' THEN
    WITH filtered AS (
      SELECT w.id,w.user_id,w.currency,w.status,w.restriction_reason,w.restriction_notes,w.restricted_at,w.created_at,
        u.customer_id,u.first_name,u.last_name,u.email,
        (SELECT coalesce(sum(CASE WHEN le.side='credit' THEN le.amount_minor ELSE -le.amount_minor END),0)
           FROM public.bank_ledger_entries le WHERE le.wallet_id=w.id) AS balance_minor
      FROM public.bank_wallets w JOIN public.bank_users u ON u.id=w.user_id
      WHERE (v_search IS NULL OR u.email ILIKE '%'||v_search||'%' OR
        coalesce(u.customer_id,'') ILIKE '%'||v_search||'%' OR
        concat_ws(' ',u.first_name,u.last_name) ILIKE '%'||v_search||'%')
        AND (p_customer IS NULL OR u.id=p_customer OR u.email ILIKE '%'||p_customer||'%' OR coalesce(u.customer_id,'') ILIKE '%'||p_customer||'%')
        AND (p_currency IS NULL OR p_currency='' OR w.currency::text=p_currency)
        AND (p_status IS NULL OR p_status='' OR w.status=p_status)
    )
    SELECT (SELECT count(*)::integer FROM filtered),
      coalesce(jsonb_agg(jsonb_build_object(
        'id',x.id,'userId',x.user_id,'customerId',x.customer_id,
        'memberName',coalesce(nullif(trim(concat_ws(' ',x.first_name,x.last_name)),''),'DUTSTAR member'),
        'email',x.email,'currency',x.currency::text,
        'balance',to_char(x.balance_minor/100.0,'FM999999999999990.00'),
        'status',CASE WHEN x.status='restricted' OR EXISTS (
          SELECT 1 FROM public.bank_restrictions r WHERE r.user_id=x.user_id AND r.wallet_id=x.id
            AND r.restriction_type='freeze_wallet' AND r.status='active' AND r.effective_at<=now()
            AND (r.expires_at IS NULL OR r.expires_at>now())
        ) THEN 'restricted' ELSE 'active' END,
        'restrictionReason',x.restriction_reason,'restrictionNotes',x.restriction_notes,
        'restrictedAt',x.restricted_at,'createdAt',x.created_at
      ) ORDER BY x.created_at DESC) FILTER (WHERE x.id IS NOT NULL),'[]'::jsonb)
      INTO v_total,v_items
      FROM (SELECT * FROM filtered ORDER BY created_at DESC LIMIT v_size OFFSET (v_page-1)*v_size) x;
    RETURN jsonb_build_object('items',v_items,'total',v_total,'page',v_page,'pageSize',v_size);
  ELSIF p_kind = 'transactions' THEN
    WITH filtered AS (
      SELECT t.id,t.reference,t.initiated_by_user_id,t.from_user_id,t.to_user_id,t.type,t.status,
        t.currency,t.amount_minor,t.fee_minor,t.counterparty,t.description,t.mode,t.created_at,
        t.receipt_template,t.transaction_date,u.email AS member_email,
        concat_ws(' ',u.first_name,u.last_name) AS member_name
      FROM public.bank_transactions t
      LEFT JOIN public.bank_users u ON u.id=coalesce(t.from_user_id,t.to_user_id,t.initiated_by_user_id)
      WHERE (v_search IS NULL OR t.reference ILIKE '%'||v_search||'%' OR
        coalesce(t.counterparty,'') ILIKE '%'||v_search||'%' OR t.description ILIKE '%'||v_search||'%')
        AND (v_customer IS NULL OR coalesce(t.from_user_id,t.to_user_id,t.initiated_by_user_id)=v_customer
          OR coalesce(u.email,'') ILIKE '%'||v_customer||'%' OR coalesce(u.customer_id,'') ILIKE '%'||v_customer||'%')
        AND (p_currency IS NULL OR p_currency='' OR t.currency::text=p_currency)
        AND (p_status IS NULL OR p_status='' OR t.status::text=p_status)
        AND (p_type IS NULL OR p_type='' OR t.type::text=p_type)
        AND (p_from_date IS NULL OR coalesce(t.transaction_date,t.created_at::date)>=p_from_date)
        AND (p_to_date IS NULL OR coalesce(t.transaction_date,t.created_at::date)<=p_to_date)
        AND (p_min_amount IS NULL OR t.amount_minor >= p_min_amount*100)
        AND (p_max_amount IS NULL OR t.amount_minor <= p_max_amount*100)
    )
    SELECT (SELECT count(*)::integer FROM filtered),
      coalesce(jsonb_agg(jsonb_build_object(
        'id',x.id,'reference',x.reference,'type',x.type::text,'status',x.status::text,
        'receiptTemplate',x.receipt_template,'currency',x.currency::text,
        'amount',to_char(x.amount_minor/100.0,'FM999999999999990.00'),
        'fee',to_char(x.fee_minor/100.0,'FM999999999999990.00'),
        'counterparty',x.counterparty,'description',x.description,'mode','internal_ledger',
        'transactionDate',x.transaction_date,'createdAt',x.created_at
      ) ORDER BY x.created_at DESC) FILTER (WHERE x.id IS NOT NULL),'[]'::jsonb)
      INTO v_total,v_items
      FROM (SELECT * FROM filtered ORDER BY created_at DESC LIMIT v_size OFFSET (v_page-1)*v_size) x;
    RETURN jsonb_build_object('items',v_items,'total',v_total,'page',v_page,'pageSize',v_size);
  END IF;
  RAISE EXCEPTION 'Unsupported admin read kind';
END;
$function$;
RESET ROLE;
REVOKE CREATE ON SCHEMA private FROM dutstar_admin_fn;
REVOKE dutstar_admin_fn FROM postgres;

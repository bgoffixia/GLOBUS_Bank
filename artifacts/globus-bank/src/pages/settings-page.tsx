import { Link } from 'wouter';
import { useEffect, useState, type ReactNode } from 'react';
import { useAuth, useClerk, useUser } from '@clerk/react';
import { ArrowRight, Bell, ChevronRight, Globe2, HelpCircle, ReceiptText, KeyRound, LockKeyhole, LogOut, ShieldCheck, Smartphone, UserRound } from 'lucide-react';
import { AppLanguageSelector } from '@/components/app-language-selector';
import { InstallAppButton } from '@/components/pwa-install-prompt';
import { useLanguage } from '@/lib/i18n';

export function SettingsPage() {
  const { user } = useUser();
  const notificationPreferences = <NotificationPreferences />;
  const { signOut } = useClerk();
  const { t } = useLanguage();
  const email = user?.primaryEmailAddress?.emailAddress ?? 'Email not available';
  const displayName = user?.fullName || user?.username || 'DUTSTAR member';
  const initials = (user?.firstName?.[0] ?? email[0] ?? 'G').toUpperCase();

  return (
    <div className="mx-auto w-full max-w-[1080px] pb-12">
      <div className="mb-7">
        <p className="text-[10px] font-bold uppercase tracking-[.18em] text-[#078f95]">{t('ACCOUNT')}</p>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight text-[#0a2147] sm:text-3xl">{t('Settings')}</h1>
        <p className="mt-2 max-w-xl text-sm leading-6 text-[#718196]">{t('Manage your profile, account security and app preferences.')}</p>
      </div>

      <section className="mb-6 rounded-2xl border border-[#e1e8ee] bg-white p-4 shadow-[0_8px_24px_rgba(20,47,81,.04)] sm:p-5">
        <div className="flex flex-wrap items-center gap-4">
          <div className="grid h-14 w-14 shrink-0 place-items-center overflow-hidden rounded-full bg-[#e2f5f3] text-lg font-bold text-[#0b4770]">
            {user?.imageUrl ? <img src={user.imageUrl} alt="" className="h-full w-full object-cover" /> : initials}
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-base font-semibold text-[#10294d]">{displayName}</h2>
            <p className="mt-1 truncate text-xs text-[#7b8a9b]">{email}</p>
            <p className="mt-1 text-[10px] font-semibold uppercase tracking-[.12em] text-[#078f95]">{t('DUTSTAR BANK MEMBER')}</p>
          </div>
          <Link href="/profile" className="inline-flex items-center gap-2 rounded-lg border border-[#dce6ec] px-3 py-2 text-xs font-semibold text-[#315b70] transition hover:bg-[#f4f8fa]">{t('View profile')} <ArrowRight size={14} /></Link>
        </div>
      </section>

      <div className="grid gap-5 lg:grid-cols-2">
        <SettingsGroup title={t('Account')} description={t('Your personal and account information')} icon={UserRound}>
          <SettingsLink href="/profile" icon={UserRound} title={t('Personal information')} description={t('Review your name, contact details and customer profile.')} />
          <SettingsLink href="/dashboard" icon={Globe2} title={t('Account overview')} description={t('Return to your account balances and activity.')} />
        </SettingsGroup>
        <SettingsGroup title={t('Security & access')} description={t('Keep your account and private vault protected')} icon={ShieldCheck}>
          <SettingsLink href="/sign-in/email" icon={KeyRound} title={t('Account password')} description={t('Open the secure account password recovery flow.')} />
          <SettingsLink href="/private-vault/reset-passcode" icon={LockKeyhole} title={t('Private Vault PIN')} description={t('Update or reset your Vault PIN after Clerk email OTP and account identity verification.')} />
        </SettingsGroup>
        <SettingsGroup title={t('Preferences')} description={t('Choose how you use DUTSTAR Bank')} icon={Globe2}>
          <div className="flex items-center gap-3 px-4 py-4">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[#eef5f5] text-[#397a80]"><Globe2 size={17} /></span>
            <div className="min-w-0 flex-1"><p className="text-sm font-semibold text-[#29445e]">{t('Language')}</p><p className="mt-1 text-xs text-[#8290a0]">{t('Set your preferred display language.')}</p></div>
            <AppLanguageSelector />
          </div>
          <div className="flex items-center gap-3 border-t border-[#edf1f4] px-4 py-4">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[#eef5f5] text-[#397a80]"><Smartphone size={17} /></span>
            <div className="min-w-0 flex-1"><p className="text-sm font-semibold text-[#29445e]">{t('Mobile app')}</p><p className="mt-1 text-xs text-[#8290a0]">{t('Install DUTSTAR Bank on your device.')}</p></div>
            <InstallAppButton className="rounded-lg border border-[#dce6ec] bg-white px-3 py-2 text-xs font-semibold text-[#315b70] hover:bg-[#f4f8fa]" />
          </div>
          <SettingsLink href="/private-vault/receipts" icon={ReceiptText} title={t('Receipt preferences')} description={t('Preview receipt layouts and save your preferred design in Private Vault.')} />
        </SettingsGroup>
        <SettingsGroup title={t('Notifications & help')} description={t('Stay informed and get assistance')} icon={Bell}>
          <SettingsLink href="/notifications" icon={Bell} title={t('Notifications')} description={t('View account updates and recent alerts.')} />
          {notificationPreferences}
          <SettingsLink href="/support" icon={HelpCircle} title={t('Help & support')} description={t('Contact the DUTSTAR support team.')} />
        </SettingsGroup>
      </div>

      <section className="mt-5 overflow-hidden rounded-2xl border border-[#f0deda] bg-white">
        <div className="flex flex-wrap items-center justify-between gap-4 p-4 sm:p-5">
          <div><h2 className="text-sm font-semibold text-[#7b3e3a]">{t('Sign out')}</h2><p className="mt-1 text-xs text-[#8994a1]">{t('End your current session on this device.')}</p></div>
          <button type="button" onClick={() => void signOut({ redirectUrl: import.meta.env.BASE_URL })} className="inline-flex items-center gap-2 rounded-lg border border-[#eed9d5] px-4 py-2.5 text-xs font-semibold text-[#9b514a] transition hover:bg-[#fff7f5]"><LogOut size={15} /> {t('Sign out')}</button>
        </div>
      </section>
    </div>
  );
}

function NotificationPreferences() {
  const { getToken } = useAuth();
  const [values, setValues] = useState({ emailAlertsEnabled: true, transferAlertsEnabled: true, walletAlertsEnabled: true, securityAlertsEnabled: true });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const token = await getToken();
        if (!token) throw new Error('Your secure session is unavailable. Sign in again.');
        const response = await fetch('/api/bank/notification-preferences', { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
        const data = await response.json();
        if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : 'Could not load notification preferences.');
        if (active) setValues({ ...data, securityAlertsEnabled: true });
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : 'Could not load notification preferences.');
      } finally { if (active) setLoading(false); }
    })();
    return () => { active = false; };
  }, [getToken]);

  const save = async () => {
    setSaving(true); setError(''); setNotice('');
    try {
      const token = await getToken();
      if (!token) throw new Error('Your secure session is unavailable. Sign in again.');
      const response = await fetch('/api/bank/notification-preferences', {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ emailAlertsEnabled: values.emailAlertsEnabled, transferAlertsEnabled: values.transferAlertsEnabled, walletAlertsEnabled: values.walletAlertsEnabled }),
        cache: 'no-store',
      });
      const data = await response.json();
      if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : 'Could not save notification preferences.');
      setValues({ ...data, securityAlertsEnabled: true });
      setNotice('Notification preferences saved.');
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not save notification preferences.'); }
    finally { setSaving(false); }
  };

  const toggle = (key: 'emailAlertsEnabled' | 'transferAlertsEnabled' | 'walletAlertsEnabled') =>
    setValues(current => ({ ...current, [key]: !current[key] }));
  const options = [
    ['emailAlertsEnabled', 'Email alerts', 'Receive account updates by email.'],
    ['transferAlertsEnabled', 'Transfer alerts', 'Receive notifications about transfers.'],
    ['walletAlertsEnabled', 'Wallet alerts', 'Receive notifications about wallet activity and restrictions.'],
  ] as const;
  return (
    <div className="border-t border-[#edf1f4] px-4 py-4" data-testid="notification-preferences">
      <div className="mb-3"><p className="text-sm font-semibold text-[#29445e]">Notification preferences</p><p className="mt-1 text-xs text-[#8290a0]">Choose which routine account alerts you receive. Security alerts always remain enabled.</p></div>
      {loading ? <p className="text-xs text-[#8290a0]">Loading preferences…</p> : <>
        <div className="space-y-3">
          {options.map(([key, title, description]) => <label key={key} className="flex items-center gap-3">
            <input type="checkbox" checked={values[key]} onChange={() => toggle(key)} className="h-4 w-4 accent-[#078f95]" />
            <span className="min-w-0 flex-1"><span className="block text-xs font-semibold text-[#29445e]">{title}</span><span className="mt-0.5 block text-[11px] text-[#8290a0]">{description}</span></span>
          </label>)}
          <div className="flex items-center gap-3 opacity-75">
            <input type="checkbox" checked disabled className="h-4 w-4 accent-[#078f95]" />
            <span className="min-w-0 flex-1"><span className="block text-xs font-semibold text-[#29445e]">Security alerts <span className="ml-1 text-[9px] font-bold uppercase text-[#078f95]">Always on</span></span><span className="mt-0.5 block text-[11px] text-[#8290a0]">Critical account and security notices cannot be disabled.</span></span>
          </div>
        </div>
        <button type="button" onClick={() => void save()} disabled={saving} className="mt-4 rounded-lg bg-[#173b62] px-4 py-2.5 text-xs font-semibold text-white disabled:opacity-50">{saving ? 'Saving…' : 'Save notification preferences'}</button>
      </>}
      {error && <p role="alert" className="mt-3 text-xs text-[#a24940]">{error}</p>}
      {notice && <p role="status" className="mt-3 text-xs text-[#28745e]">{notice}</p>}
    </div>
  );
}

function SettingsGroup({ title, description, icon: Icon, children }: { title: string; description: string; icon: typeof ShieldCheck; children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-2xl border border-[#e1e8ee] bg-white shadow-[0_8px_24px_rgba(20,47,81,.035)]">
      <div className="flex items-center gap-3 border-b border-[#edf1f4] px-4 py-4">
        <span className="grid h-9 w-9 place-items-center rounded-xl bg-[#eef5f5] text-[#397a80]"><Icon size={17} /></span>
        <div><h2 className="text-sm font-semibold text-[#29445e]">{title}</h2><p className="mt-1 text-[11px] text-[#8290a0]">{description}</p></div>
      </div>
      <div>{children}</div>
    </section>
  );
}

function SettingsLink({ href, icon: Icon, title, description }: { href: string; icon: typeof ShieldCheck; title: string; description: string }) {
  return (
    <Link href={href} className="group flex items-center gap-3 border-b border-[#edf1f4] px-4 py-4 last:border-b-0 transition hover:bg-[#f8fafb]">
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[#f2f6f8] text-[#547187]"><Icon size={17} /></span>
      <span className="min-w-0 flex-1"><span className="block text-sm font-semibold text-[#29445e]">{title}</span><span className="mt-1 block text-xs leading-5 text-[#8290a0]">{description}</span></span>
      <ChevronRight size={16} className="shrink-0 text-[#9aa8b4] transition group-hover:translate-x-0.5 group-hover:text-[#397a80]" />
    </Link>
  );
}

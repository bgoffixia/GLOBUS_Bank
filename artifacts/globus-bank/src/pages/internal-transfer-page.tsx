import { useMemo, useRef, useState, type FormEvent } from 'react';
import { useAuth } from '@clerk/react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeftRight, ShieldCheck, Wallet } from 'lucide-react';
import {
  getGetBankDashboardQueryKey,
  getListBankTransactionsQueryKey,
  getListBankWalletsQueryKey,
  useListBankWallets,
} from '@workspace/api-client-react';

const field = 'mt-1 h-11 w-full rounded-xl border border-[#dfe6eb] bg-white px-3 text-[13px] text-[#344b64] outline-none focus:border-[#77aeb0] focus:ring-2 focus:ring-[#77aeb0]/15';
const currencies = ['USD', 'EUR', 'GBP', 'CAD'] as const;

export function InternalTransferPage() {
  const { getToken } = useAuth();
  const queryClient = useQueryClient();
  const wallets = useListBankWallets({ query: { queryKey: getListBankWalletsQueryKey() } });
  const [walletId, setWalletId] = useState('');
  const [recipient, setRecipient] = useState('');
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('');
  const [pin, setPin] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [reference, setReference] = useState('');
  const keyRef = useRef<string | null>(null);
  const eligibleWallets = useMemo(
    () => (wallets.data ?? []).filter(wallet => currencies.includes(wallet.currency as typeof currencies[number]) && wallet.status === 'active'),
    [wallets.data],
  );
  const selectedWallet = eligibleWallets.find(wallet => wallet.id === walletId) ?? eligibleWallets[0];

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError('');
    setReference('');
    if (!selectedWallet) { setError('No eligible active wallet is available.'); return; }
    if (!/^\\d{1,14}(?:\\.\\d{1,2})?$/.test(amount) || Number(amount) <= 0) { setError('Enter a valid amount.'); return; }
    if (!recipient.trim() || !confirmed || !/^\\d{6}$/.test(pin)) { setError('Complete the recipient confirmation and transaction PIN.'); return; }
    setSubmitting(true);
    try {
      const token = await getToken();
      if (!token) throw new Error('Your secure session could not be confirmed. Sign in again.');
      keyRef.current ??= crypto.randomUUID();
      const response = await fetch('/api/bank/internal-transfers', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          walletId: selectedWallet.id,
          recipient: recipient.trim(),
          amount,
          description: description.trim(),
          transactionPin: pin,
          idempotencyKey: keyRef.current,
        }),
      });
      const result = await response.json() as { reference?: string; error?: string; status?: string; message?: string };
      if (!response.ok) throw new Error(result.message || result.error || 'The transfer could not be completed.');
      setReference(result.reference ?? 'Transfer recorded');
      keyRef.current = null;
      setAmount('');
      setRecipient('');
      setDescription('');
      setPin('');
      setConfirmed(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: getGetBankDashboardQueryKey() }),
        queryClient.invalidateQueries({ queryKey: getListBankWalletsQueryKey() }),
        queryClient.invalidateQueries({ queryKey: getListBankTransactionsQueryKey() }),
      ]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The transfer could not be completed.');
    } finally { setSubmitting(false); }
  };

  return (
    <main className="mx-auto w-full max-w-3xl px-3 py-4 sm:px-6 sm:py-6" data-testid="dutstar-internal-transfer">
      <section className="overflow-hidden rounded-2xl border border-[#dfe7ec] bg-white shadow-[0_18px_48px_rgba(22,48,78,.06)]">
        <header className="border-b border-[#edf1f3] bg-[#f7fafb] px-4 py-5 sm:px-6">
          <div className="flex items-center gap-3">
            <span className="grid h-11 w-11 place-items-center rounded-xl bg-white text-[#357b83] shadow-sm"><ArrowLeftRight size={19}/></span>
            <div>
              <p className="text-[10px] font-bold uppercase tracking-[.14em] text-[#55868b]">DUTSTAR internal ledger</p>
              <h1 className="mt-1 text-lg font-bold text-[#29425c]">Send to a DUTSTAR member</h1>
              <p className="mt-1 text-xs text-[#718296]">Transfers post immediately between eligible DUTSTAR wallets in the same currency.</p>
            </div>
          </div>
        </header>
        {wallets.isLoading ? <div className="m-5 h-40 animate-pulse rounded-xl bg-[#f1f4f6]"/> :
          wallets.isError ? <div className="p-6 text-sm text-[#a24940]">Your wallets could not be loaded. <button className="underline" onClick={() => void wallets.refetch()}>Try again</button></div> :
          <form onSubmit={submit} className="grid gap-4 p-4 sm:grid-cols-2 sm:p-6">
            <label className="text-xs font-semibold text-[#5c7085] sm:col-span-2">From wallet
              <select className={field} value={selectedWallet?.id ?? walletId} onChange={event => setWalletId(event.target.value)} required>
                {eligibleWallets.map(wallet => <option key={wallet.id} value={wallet.id}>{wallet.currency} · Available {wallet.available}</option>)}
              </select>
            </label>
            <label className="text-xs font-semibold text-[#5c7085] sm:col-span-2">Recipient DUTSTAR customer ID or registered email
              <input className={field} value={recipient} onChange={event => { setRecipient(event.target.value); setConfirmed(false); }} autoComplete="off" maxLength={254} placeholder="Enter customer ID or email address" required/>
            </label>
            <label className="text-xs font-semibold text-[#5c7085]">Amount ({selectedWallet?.currency ?? '—'})
              <input className={field} type="number" min="0.01" step="0.01" inputMode="decimal" value={amount} onChange={event => setAmount(event.target.value)} required/>
            </label>
            <label className="text-xs font-semibold text-[#5c7085]">Transfer note
              <input className={field} maxLength={140} value={description} onChange={event => setDescription(event.target.value)} placeholder="Optional"/>
            </label>
            <label className="flex items-start gap-2 rounded-xl border border-[#e5ebef] bg-[#f9fbfc] p-3 text-xs text-[#52687e] sm:col-span-2">
              <input type="checkbox" className="mt-0.5" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} required/>
              <span>I confirm that the recipient details are correct. This internal transfer is final once posted and is not an external bank transfer.</span>
            </label>
            <label className="text-xs font-semibold text-[#5c7085] sm:col-span-2">Six-digit transaction PIN
              <input className={field} type="password" inputMode="numeric" autoComplete="current-password" maxLength={6} pattern="[0-9]{6}" value={pin} onChange={event => setPin(event.target.value.replace(/\\D/g, '').slice(0, 6))} required/>
            </label>
            {error && <p role="alert" className="rounded-lg bg-[#fff1ef] px-3 py-2 text-xs text-[#a24940] sm:col-span-2">{error}</p>}
            {reference && <p role="status" className="rounded-lg bg-[#edf7f1] px-3 py-2 text-xs text-[#39745d] sm:col-span-2">Transfer completed. Reference: {reference}</p>}
            <div className="flex flex-wrap items-center justify-between gap-3 sm:col-span-2">
              <p className="flex items-center gap-1.5 text-[10px] text-[#718296]"><ShieldCheck size={13}/> PIN protected · Idempotent · Ledger balanced</p>
              <button type="submit" disabled={!eligibleWallets.length || submitting || !confirmed} className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-[#173b62] px-5 text-xs font-bold text-white hover:bg-[#214c76] disabled:cursor-not-allowed disabled:opacity-50">
                <Wallet size={15}/>{submitting ? 'Processing…' : 'Send internally'}
              </button>
            </div>
            {!eligibleWallets.length && <p className="text-xs text-[#a24940] sm:col-span-2">No active wallet is currently eligible for internal transfers.</p>}
          </form>}
      </section>
    </main>
  );
}

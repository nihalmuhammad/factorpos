// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** Signing in on Dunch POS: a name and a PIN. No email or password. */
import { useEffect, useState, type FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'use-intl';
import { Delete } from 'lucide-react';
import { getLandingPage, resolveSafeRedirect } from '@/components/layout/AuthGuard';
import {
  PRE_LOGIN_SUPPORT_ENDPOINTS,
  SupportTicketForm,
} from '@/components/support/SupportTicketForm';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ROLE_LABEL_KEYS } from '@/lib/i18n-enums';
import { parseLoginFailure } from '@/lib/login-errors';
import { usePosSettingsStore } from '@/store/pos-settings';
import { StorageUnavailableError, useAuthStore } from '@/store/auth';
import { dunch, type Answer } from './api';
import { OwnerPin } from './OwnerPin';
import { Logo, Page, Problem } from './parts';
import { useRing } from './sound';
import { useText } from './text';

interface Person {
  id: string;
  name: string;
  role: string;
}

function useRoleName() {
  const staff = useTranslations('staff');
  return (role: string) => (ROLE_LABEL_KEYS[role] ? staff(ROLE_LABEL_KEYS[role]) : role);
}

/** Orders keep coming while the POS is locked. */
function OrdersWait() {
  const text = useText();
  const [waiting, setWaiting] = useState({ count: 0, late: false, toPrint: 0 });
  useEffect(() => {
    const look = async () => {
      const answer = await dunch('/status');
      if (answer.ok) setWaiting(answer.waitingOrders);
    };
    void look();
    const timer = setInterval(() => void look(), 5000);
    return () => clearInterval(timer);
  }, []);
  useRing(waiting.count + waiting.toPrint, waiting.late);
  return (
    <>
      {waiting.count > 0 && (
        <p
          role="alert"
          className="mb-4 rounded-xl bg-primary p-3 text-center text-primary-foreground"
        >
          {text(waiting.count === 1 ? 'login.order' : 'login.orders', { count: waiting.count })}
        </p>
      )}
      {waiting.toPrint > 0 && (
        <p role="alert" className="mb-4 rounded-xl bg-amber-100 p-3 text-center text-amber-950">
          {text('login.tickets')}
        </p>
      )}
    </>
  );
}

function PinPad(props: { person: Person; onCancel: () => void; onForgot: (() => void) | null }) {
  const { person } = props;
  const text = useText();
  const t = useTranslations('auth');
  const common = useTranslations('common');
  const roleName = useRoleName();
  const pinLogin = useAuthStore((state) => state.pinLogin);
  const [pin, setPin] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState(false);
  const [busy, setBusy] = useState(false);
  const isOwner = person.role === 'owner';

  const type = (value: string) => {
    setPin(value.replace(/\D/g, '').slice(0, 6));
    setProblem(null);
  };

  const signIn = async (event: FormEvent) => {
    event.preventDefault();
    if (pin.length < 4 || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await pinLogin(person.id, pin);
    } catch (error) {
      const failure = parseLoginFailure(error);
      const locked = failure.status === 429 || failure.attemptsRemaining === 0;
      if (error instanceof StorageUnavailableError) setProblem(t('storageUnavailable'));
      else if (locked) setProblem(t('lockedOut', { minutes: failure.lockoutMinutes ?? 15 }));
      else if (failure.status === 401) {
        const left = failure.attemptsRemaining;
        const wrong = text(isOwner ? 'login.wrongOwnerPin' : 'login.wrongPin');
        const few = left !== undefined && left < 4;
        setProblem(few ? `${wrong} ${t('attemptsRemaining', { count: left })}` : wrong);
      } else setProblem(t(failure.status === undefined ? 'connectionFailed' : 'loginFailed'));
      setPin('');
      setBusy(false);
    }
  };

  const key = 'h-12 text-lg font-semibold tabular-nums';
  return (
    <form onSubmit={signIn} data-testid="pin-login-form" className="space-y-3 text-center">
      <div>
        <h2 className="text-xl font-bold">{person.name}</h2>
        <p className="text-sm text-muted-foreground">{roleName(person.role)}</p>
      </div>
      <Label htmlFor="pin-login-input" className="justify-center">
        {t('enterPinFor', { name: person.name })}
      </Label>
      <Input
        id="pin-login-input"
        data-testid="pin-login-input"
        type="password"
        inputMode="numeric"
        maxLength={6}
        autoComplete="off"
        autoFocus
        dir="ltr"
        aria-invalid={problem !== null}
        value={pin}
        onChange={(event) => type(event.target.value)}
        className="h-12 text-center font-mono text-lg tracking-widest"
      />
      {problem && <Problem>{problem}</Problem>}
      <div className="grid grid-cols-3 gap-2" dir="ltr">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
          <Button
            key={digit}
            type="button"
            variant="outline"
            onClick={() => type(pin + digit)}
            className={key}
          >
            {digit}
          </Button>
        ))}
        <Button type="button" variant="outline" onClick={() => type('')} className="h-12">
          {common('clear')}
        </Button>
        <Button type="button" variant="outline" onClick={() => type(`${pin}0`)} className={key}>
          0
        </Button>
        <Button
          type="button"
          variant="outline"
          aria-label={common('delete')}
          onClick={() => type(pin.slice(0, -1))}
          className="h-12"
        >
          <Delete className="size-5" />
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Button type="button" variant="outline" onClick={props.onCancel} className="h-12">
          {common('cancel')}
        </Button>
        <Button
          type="submit"
          data-testid="pin-login-submit"
          disabled={busy || pin.length < 4}
          className="h-12"
        >
          {t(busy ? 'signingIn' : 'signIn')}
        </Button>
      </div>
      <Button
        type="button"
        variant="ghost"
        onClick={() => (isOwner && props.onForgot ? props.onForgot() : setNote(true))}
      >
        {text('login.forgot')}
      </Button>
      {note && (
        <p role="status" className="text-sm text-muted-foreground">
          {text(isOwner ? 'login.ownerForgotHere' : 'login.staffForgot')}
        </p>
      )}
    </form>
  );
}

export default function DunchLogin() {
  const text = useText();
  const t = useTranslations('auth');
  const support = useTranslations('support');
  const roleName = useRoleName();
  const router = useRouter();
  const redirect = useSearchParams().get('redirect');
  const { user, currentTenant, loadFromStorage } = useAuthStore();
  const arabic = usePosSettingsStore((state) => state.language) === 'ar';
  const [people, setPeople] = useState<Person[] | null>(null);
  const [status, setStatus] = useState<Answer | null>(null);
  const [person, setPerson] = useState<Person | null>(null);
  const [ownerPin, setOwnerPin] = useState(false);
  const [ticket, setTicket] = useState(false);

  useEffect(() => {
    void loadFromStorage();
  }, [loadFromStorage]);

  useEffect(() => {
    if (user && currentTenant) {
      router.push(resolveSafeRedirect(redirect) ?? getLandingPage(currentTenant));
    }
  }, [user, currentTenant, redirect, router]);

  useEffect(() => {
    let live = true;
    void (async () => {
      // Only the POS computer gets the status; a waiter's phone signs in without it.
      const answer = await dunch('/status');
      if (!live) return;
      if (answer.ok && answer.needsSetup) return router.replace('/setup');
      const listed = await fetch('/api/auth/pin-users')
        .then((response) => response.json())
        .catch(() => null);
      if (!live) return;
      const owner = answer.ok && answer.ownerWithoutPin;
      setStatus(answer.ok ? answer : null);
      setPeople([
        ...(owner ? [{ ...owner, role: 'owner' }] : []),
        ...(Array.isArray(listed?.users) ? listed.users : []),
      ]);
    })();
    return () => {
      live = false;
    };
  }, [router]);

  if (ownerPin) {
    return (
      <Page>
        <OwnerPin masterPinSet={status?.masterPinSet === true} onBack={() => setOwnerPin(false)} />
      </Page>
    );
  }

  const store = status?.store && ((arabic && status.store.nameAr) || status.store.name);
  return (
    <Page>
      <div className="mb-5 text-center">
        <Logo className="mx-auto mb-3" />
        <p className="text-muted-foreground">{t('signInTitle')}</p>
      </div>
      {status?.connected && <OrdersWait />}
      {people && (
        <Card data-testid="pin-user-picker">
          <CardContent>
            {person ? (
              <PinPad
                person={person}
                onCancel={() => setPerson(null)}
                onForgot={status ? () => setOwnerPin(true) : null}
              />
            ) : (
              <>
                <p className="mb-4 text-center text-muted-foreground">
                  {people.length ? t('quickSwitchSubtitle') : text('login.noOne')}
                </p>
                <div className="grid max-h-96 grid-cols-2 gap-3 overflow-y-auto">
                  {people.map((each) => (
                    <button
                      key={each.id}
                      type="button"
                      data-testid={`pin-user-tile-${each.id}`}
                      onClick={() =>
                        each.id === status?.ownerWithoutPin?.id
                          ? setOwnerPin(true)
                          : setPerson(each)
                      }
                      className="min-w-0 rounded-lg border border-border bg-card px-3 py-4 text-center transition-colors hover:border-primary hover:bg-accent"
                    >
                      <span className="block truncate font-semibold">{each.name}</span>
                      <span className="block text-sm text-muted-foreground">
                        {roleName(each.role)}
                      </span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}
      {store && (
        <p className="mt-4 text-center text-sm text-muted-foreground">
          {store} · {status.till.name}
        </p>
      )}
      <div className="mt-3 flex justify-center">
        <Button
          type="button"
          variant="ghost"
          onClick={() => setTicket(true)}
          className="text-muted-foreground"
        >
          {support('menuLabel')}
        </Button>
      </div>
      <Dialog open={ticket} onOpenChange={setTicket}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{support('dialogTitle')}</DialogTitle>
          </DialogHeader>
          <SupportTicketForm
            endpoints={PRE_LOGIN_SUPPORT_ENDPOINTS}
            showDiagnosticsPreview={false}
          />
        </DialogContent>
      </Dialog>
    </Page>
  );
}

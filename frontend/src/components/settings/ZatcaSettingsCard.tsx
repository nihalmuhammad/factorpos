'use client';

// FactorPOS: ZATCA e-invoicing settings — seller details, onboarding this till with a
// FATOORA OTP (simulation, optional, and production), switching invoices on, and going
// live (roadmap phases 5 and 8). Going live is one way: the till never returns to
// simulation.

import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Circle, FileBadge, Loader2, XCircle } from 'lucide-react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Ltr } from '@/components/layout/Ltr';
import { useFormatDate } from '@/hooks/useFormatDate';
import api from '@/lib/api';
import { useZatcaText } from './zatca-text';

const SELLER_FIELDS = [
  { key: 'crn', numeric: true, maxLength: 10 },
  { key: 'street' },
  { key: 'building_number', numeric: true, maxLength: 4 },
  { key: 'district' },
  { key: 'city' },
  { key: 'postal_code', numeric: true, maxLength: 5 },
  { key: 'branch_name' },
  { key: 'industry' },
] as const;

const ERROR_CODES = [
  'zatca_otp_required',
  'zatca_otp_invalid',
  'zatca_not_onboarded',
  'zatca_secure_storage_unavailable',
  'zatca_onboarding_busy',
  'zatca_not_onboarded_production',
  'zatca_live_cannot_go_back',
  'zatca_live_confirm_required',
  'zatca_credential_unusable',
] as const;
type ErrorCode = (typeof ERROR_CODES)[number];

type SellerKey = (typeof SELLER_FIELDS)[number]['key'];
type Environment = 'simulation' | 'production';
type OnboardingStatus =
  | 'not_started'
  | 'started'
  | 'compliance_issued'
  | 'checks_passed'
  | 'active';

interface Check {
  document: 'invoice' | 'credit_note' | 'debit_note';
  passed: boolean;
  errors: string[];
  warnings: string[];
}

interface Onboarding {
  status: OnboardingStatus;
  egsUuid: string | null;
  checks: Check[];
  lastError: string | null;
  updatedAt: string | null;
}

interface Certificate {
  egsUuid: string | null;
  expiresAt: string | null;
  createdAt: string;
  onboarded: boolean;
}

interface ZatcaOverview {
  environment: string;
  live_since?: string | null;
  seller: Record<SellerKey, string> & { name: string; vat_number: string };
  seller_check: { complete: boolean; problem: string | null };
  vat_check?: { ok: boolean; problem: string | null };
  onboarding: Onboarding;
  certificate: Certificate | null;
  production?: { onboarding: Onboarding; certificate: Certificate | null };
}

const STEP_ORDER: OnboardingStatus[] = ['started', 'compliance_issued', 'checks_passed', 'active'];

function StepIcon({ done, failed }: { done: boolean; failed?: boolean }) {
  if (failed) return <XCircle size={16} className="text-destructive shrink-0" />;
  if (done) return <CheckCircle2 size={16} className="text-emerald-600 shrink-0" />;
  return <Circle size={16} className="text-muted-foreground shrink-0" />;
}

type Busy = 'seller' | 'onboarding-simulation' | 'onboarding-production' | 'environment' | null;

/** Steps, certificate and OTP entry for onboarding one environment. */
function OnboardingPanel({
  environment,
  onboarding,
  certificate,
  canManage,
  busy,
  sellerComplete,
  onDone,
  errorText,
}: {
  environment: Environment;
  onboarding: Onboarding;
  certificate: Certificate | null;
  canManage: boolean;
  busy: Busy;
  sellerComplete: boolean;
  onDone: (next: ZatcaOverview | null, error?: unknown) => void;
  errorText: (err: unknown) => string;
}) {
  const zt = useZatcaText();
  const { formatDate } = useFormatDate();
  const [otp, setOtp] = useState('');
  const myBusy: Busy = `onboarding-${environment}`;
  const status = onboarding.status;
  const reached = (step: OnboardingStatus) =>
    STEP_ORDER.indexOf(status) >= STEP_ORDER.indexOf(step);
  const needsOtp = status === 'not_started' || status === 'started' || status === 'active';
  const checkFailed = onboarding.checks.some((c) => !c.passed);
  const idPrefix = `zatca-${environment}`;

  const onboard = async () => {
    onDone(null, undefined);
    try {
      const res = await api.post('/zatca/onboarding', otp ? { otp, environment } : { environment });
      setOtp('');
      onDone(res.data);
      toast.success(
        environment === 'production' ? zt('live.onboardingDone') : zt('onboardingDone'),
      );
    } catch (err) {
      toast.error(errorText(err));
      onDone(null, err);
    }
  };

  return (
    <div className="space-y-3" data-zatca-onboarding={environment}>
      <ol className="space-y-2 text-sm">
        <li className="flex items-center gap-2">
          <StepIcon done={reached('compliance_issued')} />
          {zt('stepCompliance')}
        </li>
        <li className="flex items-start gap-2">
          <StepIcon
            done={reached('checks_passed')}
            failed={status === 'compliance_issued' && checkFailed}
          />
          <div>
            {zt('stepChecks')}
            {onboarding.checks.length > 0 && (
              <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                {onboarding.checks.map((check) => (
                  <li key={check.document}>
                    {zt(`documents.${check.document}`)}:{' '}
                    {check.passed ? zt('passed') : zt('failed')}
                    {check.warnings.length > 0
                      ? ` (${check.warnings.length === 1 ? zt('warningsOne') : zt('warningsMany', { count: check.warnings.length })})`
                      : ''}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </li>
        <li className="flex items-center gap-2">
          <StepIcon done={reached('active')} />
          {zt('stepCertificate')}
        </li>
      </ol>

      {certificate?.onboarded && (
        <div className="rounded-md border bg-muted/40 p-3 text-xs space-y-1">
          <div>
            {zt('certificateExpires')}:{' '}
            {certificate.expiresAt ? formatDate(certificate.expiresAt) : '—'}
          </div>
          <div>
            {zt('tillId')}: <Ltr>{certificate.egsUuid}</Ltr>
          </div>
        </div>
      )}

      {onboarding.lastError && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs">
          <div className="font-medium text-destructive">{zt('lastError')}</div>
          <Ltr as="div" className="mt-1 break-words">
            {onboarding.lastError}
          </Ltr>
        </div>
      )}

      <div className="flex flex-wrap items-end gap-3">
        {needsOtp && (
          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-otp`}>{zt('otp')}</Label>
            <Input
              id={`${idPrefix}-otp`}
              className="w-36"
              dir="ltr"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={otp}
              disabled={!canManage || busy !== null}
              onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))}
            />
          </div>
        )}
        <Button
          onClick={onboard}
          disabled={
            !canManage || busy !== null || !sellerComplete || (needsOtp && otp.length !== 6)
          }
        >
          {busy === myBusy ? <Loader2 className="size-4 animate-spin" /> : null}
          {status === 'active'
            ? zt('renew')
            : status === 'not_started'
              ? zt('onboard')
              : zt('resume')}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{zt('otpHint')}</p>
    </div>
  );
}

const NOT_STARTED: Onboarding = {
  status: 'not_started',
  egsUuid: null,
  checks: [],
  lastError: null,
  updatedAt: null,
};

export function ZatcaSettingsCard({ canManage = false }: { canManage?: boolean }) {
  const zt = useZatcaText();
  const { formatDate } = useFormatDate();
  const [data, setData] = useState<ZatcaOverview | null>(null);
  const [form, setForm] = useState<Record<SellerKey, string> | null>(null);
  const [busy, setBusy] = useState<Busy>(null);

  const apply = useCallback((next: ZatcaOverview) => {
    setData(next);
    setForm(
      Object.fromEntries(SELLER_FIELDS.map(({ key }) => [key, next.seller[key] ?? ''])) as Record<
        SellerKey,
        string
      >,
    );
  }, []);

  const reload = useCallback(() => {
    api
      .get('/zatca')
      .then((res) => apply(res.data))
      .catch((err) => console.warn('[ZATCA] load failed:', (err as Error)?.message || err));
  }, [apply]);

  useEffect(() => {
    reload();
  }, [reload]);

  // Known refusals are localized; ZATCA's own messages are shown as ZATCA sent them.
  const errorText = (err: unknown) => {
    const body = (err as { response?: { data?: { error?: string; code?: string } } })?.response
      ?.data;
    const code = body?.code as ErrorCode | undefined;
    if (code && (ERROR_CODES as readonly string[]).includes(code)) return zt(`errors.${code}`);
    return body?.error || zt('genericError');
  };

  const saveSeller = async () => {
    if (!form) return;
    setBusy('seller');
    try {
      const res = await api.put('/zatca/seller', form);
      apply(res.data);
      toast.success(zt('sellerSaved'));
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  /** Onboarding panels report start (null, undefined), success (data) or failure (null, err). */
  const onboardingUpdate =
    (environment: Environment) => (next: ZatcaOverview | null, error?: unknown) => {
      if (next === null && error === undefined) {
        setBusy(`onboarding-${environment}`);
        return;
      }
      setBusy(null);
      if (next) apply(next);
      else reload();
    };

  const setEnvironment = async (environment: 'disabled' | Environment) => {
    if (environment === 'production' && data?.environment !== 'production' && !data?.live_since) {
      if (!window.confirm(zt('live.confirm'))) return;
    }
    setBusy('environment');
    try {
      const res = await api.put('/zatca/environment', {
        environment,
        ...(environment === 'production' ? { confirm: true } : {}),
      });
      apply(res.data);
      toast.success(
        environment === 'production'
          ? zt('issuingOnLive')
          : environment === 'simulation'
            ? zt('issuingOn')
            : zt('issuingOff'),
      );
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  if (!data || !form) {
    return (
      <Card data-setting-section="zatca-e-invoicing">
        <CardContent className="py-6 text-sm text-muted-foreground">{zt('loading')}</CardContent>
      </Card>
    );
  }

  const production = data.production ?? { onboarding: NOT_STARTED, certificate: null };
  const live = data.environment === 'production';
  const wentLive = Boolean(data.live_since);
  const simulationOn = data.environment === 'simulation';
  const vatBlocked = data.vat_check?.ok === false;
  const productionReady = production.onboarding.status === 'active' && !vatBlocked;
  const dirty = SELLER_FIELDS.some(({ key }) => (form[key] ?? '') !== (data.seller[key] ?? ''));

  return (
    <Card data-setting-section="zatca-e-invoicing">
      <CardContent className="space-y-6 py-6">
        <div className="flex items-start gap-2">
          <FileBadge size={20} className="text-brand mt-0.5" />
          <div>
            <h2 className="font-semibold text-foreground">{zt('title')}</h2>
            <p className="text-xs text-muted-foreground mt-0.5">{zt('description')}</p>
          </div>
        </div>

        {/* Seller details */}
        <section className="space-y-3">
          <h3 className="text-sm font-medium">{zt('sellerTitle')}</h3>
          <div className="grid gap-3 sm:grid-cols-2 text-sm">
            <div>
              <div className="text-xs text-muted-foreground">{zt('sellerName')}</div>
              <div>{data.seller.name || '—'}</div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">{zt('vatNumber')}</div>
              <Ltr>{data.seller.vat_number || '—'}</Ltr>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">{zt('sellerNameHint')}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {SELLER_FIELDS.map((field) => {
              const id = `zatca-${field.key}`;
              const numeric = 'numeric' in field && field.numeric;
              return (
                <div key={field.key} className="space-y-1">
                  <Label htmlFor={id}>{zt(`fields.${field.key}`)}</Label>
                  <Input
                    id={id}
                    value={form[field.key]}
                    disabled={!canManage || busy !== null}
                    inputMode={numeric ? 'numeric' : undefined}
                    dir={numeric ? 'ltr' : undefined}
                    maxLength={'maxLength' in field ? field.maxLength : 200}
                    onChange={(e) => setForm({ ...form, [field.key]: e.target.value })}
                  />
                </div>
              );
            })}
          </div>
          {!data.seller_check.complete && data.seller_check.problem && (
            <p className="text-xs text-amber-700 dark:text-amber-400">
              {data.seller_check.problem}
            </p>
          )}
          <Button onClick={saveSeller} disabled={!canManage || !dirty || busy !== null}>
            {busy === 'seller' ? <Loader2 className="size-4 animate-spin" /> : null}
            {zt('saveSeller')}
          </Button>
        </section>

        {/* Simulation onboarding (optional); hidden once the till has gone live */}
        {!wentLive && (
          <section className="space-y-3 border-t pt-5">
            <div>
              <h3 className="text-sm font-medium">{zt('onboardingTitle')}</h3>
              <p className="text-xs text-muted-foreground mt-0.5">{zt('onboardingDescription')}</p>
            </div>
            <OnboardingPanel
              environment="simulation"
              onboarding={data.onboarding}
              certificate={data.certificate}
              canManage={canManage}
              busy={busy}
              sellerComplete={data.seller_check.complete}
              onDone={onboardingUpdate('simulation')}
              errorText={errorText}
            />
          </section>
        )}

        {/* Production onboarding */}
        <section className="space-y-3 border-t pt-5" data-zatca-live>
          <div>
            <h3 className="text-sm font-medium">{zt('live.title')}</h3>
            <p className="text-xs text-muted-foreground mt-0.5">{zt('live.description')}</p>
          </div>
          <OnboardingPanel
            environment="production"
            onboarding={production.onboarding}
            certificate={production.certificate}
            canManage={canManage}
            busy={busy}
            sellerComplete={data.seller_check.complete}
            onDone={onboardingUpdate('production')}
            errorText={errorText}
          />
        </section>

        {/* Issuance switch */}
        <section className="space-y-3 border-t pt-5">
          <div>
            <h3 className="text-sm font-medium">{zt('issuingTitle')}</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              {live
                ? zt('issuingLiveDescription')
                : simulationOn
                  ? zt('issuingOnDescription')
                  : wentLive
                    ? zt('issuingOffAfterLive')
                    : zt('issuingOffDescription')}
            </p>
            {data.live_since && (
              <p className="text-xs text-muted-foreground mt-1">
                {zt('live.liveSince')}: {formatDate(data.live_since)}
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-3">
            {live || simulationOn ? (
              <Button
                variant="outline"
                onClick={() => setEnvironment('disabled')}
                disabled={!canManage || busy !== null}
              >
                {busy === 'environment' ? <Loader2 className="size-4 animate-spin" /> : null}
                {zt('switchOff')}
              </Button>
            ) : null}
            {!live && !simulationOn && !wentLive && (
              <Button
                variant="outline"
                onClick={() => setEnvironment('simulation')}
                disabled={
                  !canManage || busy !== null || data.onboarding.status !== 'active' || vatBlocked
                }
              >
                {zt('switchOn')}
              </Button>
            )}
            {!live && (
              <Button
                data-testid="zatca-go-live"
                onClick={() => setEnvironment('production')}
                disabled={!canManage || busy !== null || !productionReady}
              >
                {busy === 'environment' ? <Loader2 className="size-4 animate-spin" /> : null}
                {wentLive ? zt('switchOnLive') : zt('live.goLive')}
              </Button>
            )}
          </div>
          {!live && vatBlocked && (
            <p className="text-xs text-amber-700 dark:text-amber-400">{zt('vatRequired')}</p>
          )}
          {!live && !vatBlocked && production.onboarding.status !== 'active' && (
            <p className="text-xs text-muted-foreground">{zt('live.certificateNeeded')}</p>
          )}
          {!wentLive && <p className="text-xs text-muted-foreground">{zt('productionNote')}</p>}
        </section>
      </CardContent>
    </Card>
  );
}

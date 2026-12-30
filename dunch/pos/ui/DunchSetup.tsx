// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** The first start of Dunch POS: connect it to a store, then make the first PIN. */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { getLandingPage } from '@/components/layout/AuthGuard';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { usePosSettingsStore } from '@/store/pos-settings';
import { dunch, startSession, useScan, type Answer } from './api';
import { Logo, Page, PinForm, Problem, ScanBox } from './parts';
import { problemText, useText } from './text';

function ConnectByScan(props: { onConnected: () => void; onTypeCode: () => void }) {
  const text = useText();
  const scan = useScan('connect', props.onConnected);
  return (
    <div className="grid items-center gap-10 md:grid-cols-2">
      <div className="space-y-5">
        <Logo />
        <h1 className="text-3xl font-bold">{text('connect.title')}</h1>
        <ol className="list-decimal space-y-3 ps-5 text-lg">
          <li>{text('connect.step1')}</li>
          <li>{text('connect.step2')}</li>
          <li>{text('connect.step3')}</li>
        </ol>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={props.onTypeCode}
            className="h-11 rounded-full px-6"
          >
            {text('connect.typeCode')}
          </Button>
          {scan.shown?.supportUrl && (
            <Button asChild variant="link">
              <a href={scan.shown.supportUrl} target="_blank" rel="noreferrer">
                {text('connect.help')}
              </a>
            </Button>
          )}
        </div>
      </div>
      <ScanBox scan={scan} />
    </div>
  );
}

function ConnectByCode(props: { onConnected: () => void; onBack: () => void }) {
  const text = useText();
  const [code, setCode] = useState('');
  const [problem, setProblem] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);

  const connect = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setProblem(null);
    let answer = await dunch('/connect/code', { code });
    if (answer.problem === 'expired') {
      // This screen was open longer than the connecting attempt behind it; start a new one.
      answer = await dunch('/connect/start', {});
      if (answer.ok) answer = await dunch('/connect/code', { code });
    }
    if (answer.connected) return props.onConnected();
    setBusy(false);
    setProblem(answer);
  };

  return (
    <form onSubmit={connect} className="space-y-5">
      <Logo />
      <h1 className="text-3xl font-bold">{text('code.title')}</h1>
      <p className="text-muted-foreground">{text('code.hint')}</p>
      <div className="space-y-2">
        <Label htmlFor="dunch-typed-code">{text('code.label')}</Label>
        <Input
          id="dunch-typed-code"
          dir="ltr"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          maxLength={40}
          value={code}
          onChange={(event) => setCode(event.target.value.toUpperCase())}
          className="h-12 text-center text-lg font-bold tracking-wider"
        />
      </div>
      {problem && <Problem>{problemText(text, problem)}</Problem>}
      <Button
        type="submit"
        disabled={busy || !code.trim()}
        className="h-12 w-full rounded-full text-base"
      >
        {text('code.connect')}
      </Button>
      <Button type="button" variant="ghost" onClick={props.onBack} className="w-full">
        {text('code.back')}
      </Button>
    </form>
  );
}

function FirstPin({ status, withoutDunch }: { status: Answer; withoutDunch: boolean }) {
  const text = useText();
  const language = usePosSettingsStore((state) => state.language);
  const manager = status.till?.manager as string | null | undefined;
  const pos = status.till?.name ?? 'Test POS';

  return (
    <div className="space-y-5">
      <Logo />
      <h1 className="text-3xl font-bold">
        {manager
          ? text('pins.managerTitle', { name: manager, pos })
          : text('pins.ownerTitle', { pos })}
      </h1>
      <p className="text-muted-foreground">
        {text(manager ? 'pins.managerHint' : 'pins.ownerHint')}
      </p>
      <PinForm
        master={manager ? null : 'new'}
        button={manager ? 'pins.savePin' : 'pins.save'}
        onSave={async (pins) => {
          const answer = await dunch('/first-pin', { ...pins, language, withoutDunch });
          if (answer.ok) {
            startSession(answer);
            // A new page load: the guard around every page still thinks there is no setup.
            window.location.replace(getLandingPage(answer.tenant));
          }
          return answer;
        }}
      />
    </div>
  );
}

export default function DunchSetup() {
  const text = useText();
  const router = useRouter();
  const [status, setStatus] = useState<Answer | null>(null);
  const [typing, setTyping] = useState(false);
  const [withoutDunch, setWithoutDunch] = useState(false);

  const look = useCallback(async () => {
    const answer = await dunch('/status');
    if (answer.ok && !answer.needsSetup) router.replace('/auth/login');
    else setStatus(answer);
  }, [router]);
  useEffect(() => {
    void look();
  }, [look]);

  if (!status) return <Page>{null}</Page>;
  if (!status.ok) {
    return (
      <Page>
        <div className="space-y-5 text-center">
          <Logo className="mx-auto" />
          <Problem>{text('login.noOne')}</Problem>
        </div>
      </Page>
    );
  }
  if (status.connected || withoutDunch) {
    return (
      <Page>
        <FirstPin status={status} withoutDunch={withoutDunch} />
      </Page>
    );
  }
  return (
    <Page wide={!typing}>
      {typing ? (
        <ConnectByCode onConnected={look} onBack={() => setTyping(false)} />
      ) : (
        <ConnectByScan onConnected={look} onTypeCode={() => setTyping(true)} />
      )}
      {status.testBuild && !typing && (
        <Button
          type="button"
          variant="link"
          onClick={() => setWithoutDunch(true)}
          className="mt-8 px-0 text-muted-foreground"
        >
          {text('connect.testOnly')}
        </Button>
      )}
    </Page>
  );
}

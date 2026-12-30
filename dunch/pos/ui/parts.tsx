// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PRODUCT_NAME } from '@/lib/product';
import type { Answer, useScan } from './api';
import { problemText, useText, type TextKey } from './text';

export const Logo = ({ className = '' }: { className?: string }) => (
  <img src="/logo.svg" alt={PRODUCT_NAME} width={72} height={72} className={className} />
);

export function Page({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  return (
    <main className="min-h-screen flex items-center justify-center bg-background px-6 py-8">
      <div className={wide ? 'w-full max-w-5xl' : 'w-full max-w-md'}>{children}</div>
    </main>
  );
}

export const Problem = ({ children }: { children: ReactNode }) => (
  <p role="alert" className="text-sm font-medium text-destructive">
    {children}
  </p>
);

/** The QR code with its code below, or why there is none. */
export function ScanBox({ scan }: { scan: ReturnType<typeof useScan> }) {
  const text = useText();
  const { shown, problem } = scan;
  return (
    <div className="flex min-h-80 flex-col items-center justify-center gap-4 rounded-2xl bg-primary/5 p-6 text-center">
      {shown && (
        <>
          <div className="rounded-xl bg-white p-4">
            <img
              src={`data:image/svg+xml,${encodeURIComponent(shown.qr)}`}
              alt=""
              className="size-52"
            />
          </div>
          <p data-testid="dunch-code" dir="ltr" className="text-2xl font-bold tracking-wider">
            {shown.code}
          </p>
        </>
      )}
      {problem ? (
        <Problem>{problemText(text, problem, true)}</Problem>
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          {text(shown ? 'scan.waiting' : 'scan.loading')}
        </p>
      )}
    </div>
  );
}

function PinInput(props: {
  label: string;
  value: string;
  max: number;
  hint?: string;
  autoFocus?: boolean;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{props.label}</Label>
      <Input
        id={id}
        type="password"
        inputMode="numeric"
        autoComplete="off"
        dir="ltr"
        maxLength={props.max}
        autoFocus={props.autoFocus}
        aria-describedby={props.hint ? `${id}-hint` : undefined}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value.replace(/\D/g, ''))}
        className="h-12 text-center font-mono text-lg tracking-widest"
      />
      {props.hint && (
        <p id={`${id}-hint`} className="text-sm text-muted-foreground">
          {props.hint}
        </p>
      )}
    </div>
  );
}

/**
 * A new PIN, typed twice. `master` adds the master PIN: "new" makes one, "check" asks for the
 * one there is.
 */
export function PinForm({
  master,
  button,
  onSave,
}: {
  master: 'new' | 'check' | null;
  button: TextKey;
  onSave: (pins: { pin: string; masterPin?: string }) => Promise<Answer>;
}) {
  const text = useText();
  const [pin, setPin] = useState('');
  const [repeat, setRepeat] = useState('');
  const [masterPin, setMasterPin] = useState('');
  const [problem, setProblem] = useState<Answer | null>(null);
  const [saving, setSaving] = useState(false);

  const mistake = () => {
    if (master === 'check' && masterPin.length !== 4) return 'master_pin';
    if (pin.length < 4) return 'pin';
    if (pin !== repeat) return 'repeat';
    if (master === 'new' && masterPin.length !== 4) return 'master_pin';
    return master && masterPin === pin ? 'same_pins' : null;
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const wrong = mistake();
    if (wrong) return setProblem({ ok: false, problem: wrong });
    setSaving(true);
    setProblem(null);
    const answer = await onSave(master ? { pin, masterPin } : { pin });
    if (answer.ok) return;
    setSaving(false);
    setProblem(answer);
  };

  const masterInput = master && (
    <PinInput
      label={text('pins.master')}
      hint={master === 'new' ? text('pins.masterHint') : undefined}
      max={4}
      autoFocus={master === 'check'}
      value={masterPin}
      onChange={setMasterPin}
    />
  );

  return (
    <form onSubmit={save} className="space-y-5 text-start">
      {master === 'check' && masterInput}
      <PinInput
        label={text('pins.pin')}
        max={6}
        autoFocus={master !== 'check'}
        value={pin}
        onChange={setPin}
      />
      <PinInput label={text('pins.repeat')} max={6} value={repeat} onChange={setRepeat} />
      {master === 'new' && masterInput}
      {problem && <Problem>{problemText(text, problem)}</Problem>}
      <Button type="submit" disabled={saving} className="h-12 w-full rounded-full text-base">
        {text(button)}
      </Button>
    </form>
  );
}

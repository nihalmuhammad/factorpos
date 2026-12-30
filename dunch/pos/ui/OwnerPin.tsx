// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** A new PIN for the owner: approved on their phone, or with the master PIN when offline. */
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { dunch, startSession, useScan, type Answer } from './api';
import { Logo, PinForm, ScanBox } from './parts';
import { useText } from './text';

function Scan({ onApproved }: { onApproved: (masterPinSet: boolean) => void }) {
  return (
    <ScanBox scan={useScan('owner-pin', (answer) => onApproved(answer.masterPinSet === true))} />
  );
}

export function OwnerPin({ masterPinSet, onBack }: { masterPinSet: boolean; onBack: () => void }) {
  const text = useText();
  const [step, setStep] = useState<'scan' | 'choose' | 'master'>('scan');
  const [needsMaster, setNeedsMaster] = useState(!masterPinSet);

  const save = async (path: string, pins: object): Promise<Answer> => {
    const answer = await dunch(path, pins);
    if (answer.ok) startSession(answer); // the login page then opens the POS
    return answer;
  };

  const hint = { scan: 'owner.hint', choose: 'owner.choose', master: 'owner.masterHint' } as const;
  return (
    <div className="space-y-5 text-center">
      <Logo className="mx-auto" />
      <h1 className="text-2xl font-bold">{text('owner.title')}</h1>
      <p className="text-muted-foreground">{text(hint[step])}</p>
      {step === 'scan' && (
        <>
          <Scan
            onApproved={(set) => {
              setNeedsMaster(!set);
              setStep('choose');
            }}
          />
          {masterPinSet && (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => setStep('master')}
                className="h-12 w-full rounded-full text-base"
              >
                {text('owner.useMaster')}
              </Button>
              <p className="text-sm text-muted-foreground">{text('owner.forgotMaster')}</p>
            </>
          )}
        </>
      )}
      {step === 'choose' && (
        <PinForm
          master={needsMaster ? 'new' : null}
          button="pins.savePin"
          onSave={(pins) => save('/owner-pin/set', pins)}
        />
      )}
      {step === 'master' && (
        <PinForm
          key="master"
          master="check"
          button="pins.savePin"
          onSave={(pins) => save('/owner-pin/master', pins)}
        />
      )}
      <Button
        type="button"
        variant="ghost"
        onClick={() => (step === 'scan' ? onBack() : setStep('scan'))}
      >
        {text(step === 'scan' ? 'owner.back' : 'owner.backToScan')}
      </Button>
    </div>
  );
}

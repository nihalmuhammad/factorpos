// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** Settings, "Dunch": which store this POS belongs to, and connecting it again. */
import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/button';
import { useFormatDate } from '@/hooks/useFormatDate';
import api from '@/lib/api';
import { useAuthStore } from '@/store/auth';
import { useScan, type Answer } from './api';
import { ask, useOrders } from './orders';
import { ScanBox } from './parts';
import { useText } from './text';

function Scan({ onConnected }: { onConnected: () => void }) {
  return <ScanBox scan={useScan('connect', onConnected, true)} />;
}

export default function DunchSettings() {
  const text = useText();
  const { formatDate, formatTime } = useFormatDate();
  const owner = useAuthStore((s) => s.currentTenant?.role === 'owner');
  const [state, setState] = useState<Answer | null>(null);
  const [scanning, setScanning] = useState(false);

  const load = useCallback(async () => {
    const answer = await ask(() => api.get('/dunch/state'));
    if (answer.ok) setState(answer);
  }, []);
  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const timer = setInterval(() => void load(), 5000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [load]);

  if (!state) return null;
  const contact = state.lastAnswerAt && new Date(state.lastAnswerAt);
  const row = (label: string, value: string | null | undefined) =>
    value && (
      <div className="flex gap-4 border-t py-3">
        <dt className="w-32 shrink-0 text-muted-foreground">{label}</dt>
        <dd className="min-w-0">{value}</dd>
      </div>
    );
  return (
    <div className="space-y-4 rounded-xl border border-border bg-card p-6">
      <h2 className="text-lg font-semibold">Dunch</h2>
      {state.connected ? (
        <p className="text-sm text-muted-foreground">{text('link.connected')}</p>
      ) : (
        <div role="alert" className="rounded-xl bg-red-100 p-4 text-sm text-red-900">
          <p className="font-semibold">{text(state.linked ? 'link.gone' : 'link.never')}</p>
          <p>{text('link.goneHint')}</p>
        </div>
      )}
      <dl className="border-b text-sm">
        {row(text('link.store'), state.store?.name)}
        {row(text('link.pos'), state.till?.name)}
        {row(text('link.contact'), contact && `${formatDate(contact)}, ${formatTime(contact)}`)}
      </dl>
      {!state.connected && !owner && (
        <p className="text-sm text-muted-foreground">{text('link.ownerOnly')}</p>
      )}
      {!state.connected && owner && !scanning && (
        <Button className="h-11" onClick={() => setScanning(true)}>
          {text(state.linked ? 'link.again' : 'link.connect')}
        </Button>
      )}
      {!state.connected && owner && (
        <p className="text-sm text-muted-foreground">{text('link.againHint')}</p>
      )}
      {scanning && (
        <Scan
          onConnected={() => {
            setScanning(false);
            toast.success(text('link.done'));
            void load();
            void useOrders.getState().load();
          }}
        />
      )}
    </div>
  );
}

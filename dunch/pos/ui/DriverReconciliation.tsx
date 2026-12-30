// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** The driver comes back: the cashier enters the cash and the card slips once. */
import { useCallback, useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useFormatDate } from '@/hooks/useFormatDate';
import type { Answer } from './api';
import DriverRow from './DriverRow';
import { chooseDriver, loadSettling, settle, type DeliveryLine, type Settling } from './drivers';
import { useMinorFactor, useMoney } from './money';
import { Problem } from './parts';
import { problemText, useText, type TextKey } from './text';

type Drivers = Settling['drivers'];

export default function DriverReconciliation() {
  const text = useText();
  const money = useMoney();
  const { formatTime } = useFormatDate();
  const [data, setData] = useState<Settling | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);

  const load = useCallback(async () => {
    const answer = await loadSettling();
    if (answer.ok) setData(answer as unknown as Settling);
  }, []);
  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const timer = setInterval(() => void load(), 5000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [load]);

  const give = async (orderId: number, driverId: string | null) => {
    const answer = await chooseDriver(orderId, driverId);
    if (!answer.ok) toast.error(problemText(text, answer));
    void load();
  };

  if (!data) return null;
  const waiting = data.drivers.filter((driver) => driver.lines.length > 0);
  const driver = data.drivers.find((each) => each.id === chosen) ?? waiting[0] ?? data.drivers[0];
  return (
    <div className="space-y-4 p-4 md:p-6">
      <header className="flex items-center gap-3">
        <h1 className="text-2xl font-bold">{text('driver.title')}</h1>
        <span className="rounded-lg bg-primary/10 px-3 py-1 text-sm text-primary">
          {text('reconcile.shift')}
        </span>
      </header>
      {data.noDriver.length > 0 && (
        <section className="space-y-2 rounded-xl border border-amber-500/40 p-4">
          <h2 className="text-sm font-semibold">{text('reconcile.noDriver')}</h2>
          {data.noDriver.map((order) => (
            <div key={order.orderId} className="flex flex-wrap items-center gap-3 text-sm">
              <span className="font-medium">{order.number}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{order.address}</span>
              <span className="tabular-nums">{money(order.dueMinor)}</span>
              <div className="w-64">
                <DriverRow
                  driverId={null}
                  onChoose={(driverId) => {
                    if (driverId) void give(order.orderId, driverId);
                  }}
                />
              </div>
            </div>
          ))}
        </section>
      )}
      {!driver ? (
        <p className="py-16 text-center text-muted-foreground">{text('reconcile.empty')}</p>
      ) : (
        <div className="grid gap-6 rounded-xl border bg-card p-4 lg:grid-cols-[11rem_minmax(0,1fr)_15rem]">
          <nav className="space-y-2">
            {data.drivers.map((each) => (
              <button
                key={each.id}
                type="button"
                data-testid="driver-tile"
                aria-pressed={each.id === driver.id}
                onClick={() => setChosen(each.id)}
                className={`w-full rounded-xl border p-3 text-start text-sm ${each.id === driver.id ? 'border-primary bg-primary/10' : ''}`}
              >
                <span className="flex justify-between gap-2 font-semibold">
                  <span className="truncate">{each.name}</span>
                  {each.lines.length > 0 ? (
                    <span className="tabular-nums">{money(each.toCollectMinor)}</span>
                  ) : (
                    <Check size={16} />
                  )}
                </span>
                <span className="text-xs text-muted-foreground">
                  {each.lines.length === 0
                    ? text('reconcile.done', { time: formatTime(new Date(each.reconciledAt!)) })
                    : each.lines.length === 1
                      ? text('reconcile.order')
                      : text('reconcile.orders', { count: each.lines.length })}
                </span>
              </button>
            ))}
          </nav>
          <Lines
            lines={driver.lines}
            time={(at) => formatTime(new Date(at))}
            onDriver={(orderId, driverId) => void give(orderId, driverId)}
          />
          {driver.lines.length > 0 && (
            <HandIn key={driver.id} driver={driver} onDone={() => void load()} />
          )}
        </div>
      )}
    </div>
  );
}

function Lines(props: {
  lines: DeliveryLine[];
  time: (at: string) => string;
  onDriver: (orderId: number, driverId: string | null) => void;
}) {
  const { lines, time, onDriver } = props;
  const text = useText();
  const money = useMoney();
  const heads: TextKey[] = ['reconcile.bill', 'reconcile.time', 'reconcile.payment'];
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-xs text-muted-foreground">
          <tr className="border-b">
            {[...heads, 'reconcile.status' as const].map((head) => (
              <th key={head} className="py-2 pe-3 text-start font-normal">
                {text(head)}
              </th>
            ))}
            <th className="py-2 text-end font-normal">{text('reconcile.amount')}</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line) => {
            const back = line.status === 'returned' || line.status === 'failed';
            return (
              <tr
                key={line.deliveryId}
                data-testid="delivery-line"
                className={`border-b ${back ? 'text-destructive' : ''}`}
              >
                <td className="whitespace-nowrap py-3 pe-3">{line.number}</td>
                <td className="whitespace-nowrap py-3 pe-3">{time(line.at)}</td>
                <td className="py-3 pe-3">
                  {line.paid && line.paid !== line.choice ? (
                    <>
                      <p className="font-semibold">{text(`pay.${line.paid}`)}</p>
                      <p className="text-xs text-muted-foreground">
                        {text(`reconcile.chose_${line.choice}`)}
                      </p>
                    </>
                  ) : (
                    text(`pay.${line.choice}`)
                  )}
                </td>
                <td className="py-3 pe-3">
                  <p>{text(`reconcile.${line.status}`)}</p>
                  {line.status !== 'delivered' && line.status !== 'returned' && (
                    <DriverRow
                      small
                      driverId={line.driverId}
                      onChoose={(id) => onDriver(line.orderId, id || null)}
                    />
                  )}
                </td>
                <td
                  className={`whitespace-nowrap py-3 text-end tabular-nums ${back ? 'line-through' : ''}`}
                >
                  {money(line.amountMinor)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {lines.some((line) => line.status === 'failed') && (
        <p className="mt-3 text-xs text-muted-foreground">{text('reconcile.failedHint')}</p>
      )}
    </div>
  );
}

function HandIn({ driver, onDone }: { driver: Drivers[number]; onDone: () => void }) {
  const text = useText();
  const money = useMoney();
  const factor = useMinorFactor();
  const [cash, setCash] = useState('');
  const [cards, setCards] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Answer | null>(null);
  const minor = (typed: string) => Math.max(0, Math.round((Number(typed) || 0) * factor));
  const received = minor(cash) + minor(cards);
  const difference = received - driver.toCollectMinor;
  const entered = cash !== '' || cards !== '' || driver.toCollectMinor === 0;
  const settling = driver.lines.some((line) => line.status !== 'failed');

  const finish = async () => {
    setBusy(true);
    const answer = await settle({
      driverId: driver.id,
      expectedMinor: driver.toCollectMinor,
      cashMinor: minor(cash),
      cardMinor: minor(cards),
      reason,
    });
    setBusy(false);
    setProblem(answer.ok ? null : answer);
    if (answer.ok) {
      setCash('');
      setCards('');
      setReason('');
      toast.success(text('reconcile.finished', { name: driver.name }));
    }
    onDone();
  };
  const amount = (label: string, value: string, onChange: (value: string) => void) => (
    <label className="flex h-12 items-center rounded-xl border text-sm">
      <span className="w-24 shrink-0 border-e px-3 font-medium">{label}</span>
      <input
        type="number"
        min="0"
        step={1 / factor}
        inputMode="decimal"
        placeholder={(0).toFixed(Math.log10(factor))}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="min-w-0 flex-1 bg-transparent px-3 text-end font-semibold tabular-nums outline-none"
      />
    </label>
  );
  const row = (label: string, minorAmount: number, style = '') => (
    <p className={`flex justify-between ${style}`}>
      <span>{label}</span>
      <span className="font-semibold tabular-nums">{money(minorAmount)}</span>
    </p>
  );
  return (
    <div className="space-y-3 text-sm">
      {row(text('reconcile.toCollect'), driver.toCollectMinor, 'text-base font-semibold')}
      {amount(text('pay.cash'), cash, setCash)}
      {amount(text('reconcile.cards'), cards, setCards)}
      {row(text('reconcile.received'), received)}
      {entered && difference !== 0 && (
        <>
          {row(
            text(difference < 0 ? 'reconcile.short' : 'reconcile.over'),
            Math.abs(difference),
            'text-destructive',
          )}
          <Input
            aria-label={text('reconcile.reason')}
            placeholder={text('reconcile.reason')}
            maxLength={200}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </>
      )}
      {problem && <Problem>{problemText(text, problem)}</Problem>}
      <Button
        className="h-12 w-full"
        disabled={busy || !entered || !settling || (difference !== 0 && !reason.trim())}
        onClick={() => void finish()}
      >
        {text('reconcile.finish')}
      </Button>
    </div>
  );
}

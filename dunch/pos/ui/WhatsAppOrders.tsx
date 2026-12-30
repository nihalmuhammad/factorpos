// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** The page "WhatsApp orders", with those from the tables too: what waits, what is being made and what is finished. */
import { useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useFormatDate } from '@/hooks/useFormatDate';
import api from '@/lib/api';
import type { Product } from '@/lib/types';
import type { Answer } from './api';
import DriverRow from './DriverRow';
import { chooseDriver } from './drivers';
import { useMoney } from './money';
import {
  isLate,
  isWaiting,
  needsChoice,
  notInKitchen,
  phoneOf,
  shortNumber,
  useDishName,
  useNow,
  useOrders,
  useTableName,
  type WhatsAppOrder,
} from './orders';
import { Problem } from './parts';
import { problemText, useText, type Text, type TextKey } from './text';

const REASONS: TextKey[] = ['reason.soldOut', 'reason.busy', 'reason.closed', 'reason.far'];

const midnight = (daysAgo: number) => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo);
};
const daysOf = (from: Date, to: Date) => ({
  from: from.toISOString(),
  to: to.toISOString(),
});
const typedDay = (date: Date) =>
  [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, '0'))
    .join('-');

function statusOf(text: Text, order: WhatsAppOrder): string {
  if (order.state === 'taken') return text('state.taken');
  if (notInKitchen(order)) {
    const reason = order.problem === 'unknown_table' ? text('table.title') : order.problem!;
    return text('state.notInKitchen', { reason });
  }
  if (order.state === 'accepted') return text('state.accepted');
  if (order.state === 'placed') {
    const started = order.step === 'accepted' || order.step === 'new';
    return text(started ? 'state.preparing' : (`state.${order.step}` as TextKey));
  }
  const [what, ...reason] = (order.result ?? 'missed').split(': ');
  if (what === 'delivered') {
    if (order.kind === 'table') return text('state.served');
    return text(order.type === 'pickup' ? 'state.picked_up' : 'state.delivered');
  }
  return text(`state.${what}` as TextKey, { reason: reason.join(': ') });
}

export default function WhatsAppOrders() {
  const text = useText();
  const now = useNow();
  const { orders, dropped, show } = useOrders();
  const [opened, setOpened] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<string | null>(null);

  const waiting = orders.filter((order) => isWaiting(order, now));
  const later = orders.filter(
    (order) => order.state === 'new' && !isWaiting(order, now) && !order.byItself,
  );
  const going = orders.filter(
    (order) =>
      (order.state === 'accepted' && !notInKitchen(order)) ||
      order.state === 'placed' ||
      (order.state === 'new' && order.byItself),
  );
  const finished = orders.filter((order) => order.state === 'closed' || order.state === 'taken');
  const byReference = (reference: string | null) =>
    orders.find((order) => order.reference === reference);
  const openOrder = byReference(opened);
  const rejectOrder = byReference(rejecting);

  const section = (title: TextKey, list: WhatsAppOrder[]) =>
    list.length > 0 && (
      <section className="space-y-2">
        <h2 className="text-sm font-semibold">{text(title, { count: list.length })}</h2>
        {list.map((order) => (
          <Row
            key={order.reference}
            order={order}
            now={now}
            onOpen={() => setOpened(order.reference)}
            onReject={() => setRejecting(order.reference)}
          />
        ))}
      </section>
    );

  return (
    <div className="space-y-6 p-4 md:p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">{text('orders.title')}</h1>
        <Days onShow={show} />
      </header>
      {dropped && (
        <p role="alert" className="rounded-xl bg-amber-100 p-3 text-sm text-amber-950">
          {text('orders.dropped')}
        </p>
      )}
      {section('orders.waiting', waiting)}
      <Untold />
      {section('orders.scheduled', later)}
      {section('orders.inProgress', going)}
      {section('orders.finished', finished)}
      {waiting.length + later.length + going.length + finished.length === 0 && (
        <p className="py-16 text-center text-muted-foreground">{text('orders.none')}</p>
      )}
      {openOrder && <Details order={openOrder} onClose={() => setOpened(null)} />}
      {rejectOrder?.state === 'new' && (
        <Reject order={rejectOrder} onClose={() => setRejecting(null)} />
      )}
    </div>
  );
}

/** Dunch couldn't write to these customers, so staff do it from the shop's own phone. */
function Untold() {
  const text = useText();
  const { untold, told } = useOrders();
  if (untold.length === 0) return null;
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-semibold">{text('untold.title', { count: untold.length })}</h2>
      <p className="text-sm text-muted-foreground">{text('untold.hint')}</p>
      {untold.map((each) => (
        <div
          key={each.id}
          data-testid="untold"
          className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-xl border border-amber-500/50 bg-amber-50 p-4 dark:bg-amber-950/30"
        >
          <span className="w-20 font-semibold">{shortNumber(each)}</span>
          <div className="w-44">
            <p className="font-semibold">{each.customer.name}</p>
            <p dir="ltr" className="text-start text-sm text-muted-foreground">
              {phoneOf(each)}
            </p>
          </div>
          <p className="min-w-48 flex-1">{text(`untold.${each.about}`)}</p>
          <Button
            type="button"
            variant="outline"
            className="h-11"
            onClick={() => void told(each.id)}
          >
            {text('untold.done')}
          </Button>
        </div>
      ))}
    </section>
  );
}

function Days({ onShow }: { onShow: (days: { from: string; to: string } | null) => void }) {
  const text = useText();
  const [chosen, setChosen] = useState<'today' | 'yesterday' | 'dates'>('today');
  const [from, setFrom] = useState(() => typedDay(midnight(6)));
  const [to, setTo] = useState(() => typedDay(midnight(0)));

  useEffect(() => {
    if (chosen === 'today') onShow(daysOf(midnight(0), midnight(-1)));
    else if (chosen === 'yesterday') onShow(daysOf(midnight(1), midnight(0)));
    else if (from && to) {
      const end = new Date(`${to}T00:00:00`);
      end.setDate(end.getDate() + 1);
      onShow(daysOf(new Date(`${from}T00:00:00`), end));
    }
  }, [chosen, from, to, onShow]);
  useEffect(() => () => onShow(null), [onShow]);

  const tab = (what: typeof chosen) => (
    <Button
      variant={chosen === what ? 'default' : 'outline'}
      aria-pressed={chosen === what}
      onClick={() => setChosen(what)}
    >
      {text(`orders.${what}`)}
    </Button>
  );
  const day = (label: TextKey, value: string, onChange: (value: string) => void) => (
    <Label className="flex items-center gap-2 text-sm font-normal">
      {text(label)}
      <Input type="date" value={value} onChange={(event) => onChange(event.target.value)} />
    </Label>
  );
  return (
    <div className="flex flex-wrap items-center gap-2">
      {chosen === 'dates' && (
        <>
          {day('orders.from', from, setFrom)}
          {day('orders.to', to, setTo)}
        </>
      )}
      {tab('today')}
      {tab('yesterday')}
      {tab('dates')}
    </div>
  );
}

/** Accept, or go on with an order that was accepted and not placed. */
function useAccept(order: WhatsAppOrder) {
  const router = useRouter();
  const accept = useOrders((s) => s.accept);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Answer | null>(null);
  const text = useText();
  const tableName = useTableName();
  const run = async () => {
    setBusy(true);
    const answer = await accept(order.reference);
    setBusy(false);
    setProblem(answer.ok ? null : answer);
    if (answer.placed) toast.success(text('orders.sent', { table: tableName(order) }));
    else if (answer.ok) router.push('/pos');
  };
  return { run, busy, problem };
}

function Row(props: {
  order: WhatsAppOrder;
  now: number;
  onOpen: () => void;
  onReject: () => void;
}) {
  const { order, now, onOpen, onReject } = props;
  const text = useText();
  const money = useMoney();
  const { formatDateTime } = useFormatDate();
  const accept = useAccept(order);
  const nameOf = useDishName();
  const tableName = useTableName();
  const onTable = order.kind === 'table';
  const waits = order.state === 'new';
  const minutes = Math.floor((now - Date.parse(order.showAt)) / 60_000);
  const late = waits && isLate(order, now);
  const time = minutes < 1 ? text('orders.now') : text('orders.minutes', { count: minutes });
  const unknown = needsChoice(order);

  let buttons: ReactNode = (
    <Button variant="outline" onClick={onOpen}>
      {text('orders.open')}
    </Button>
  );
  if (waits || order.state === 'accepted') {
    buttons = (
      <>
        {waits && (
          <Button variant="outline" onClick={onReject}>
            {text('orders.reject')}
          </Button>
        )}
        <Button disabled={accept.busy} onClick={unknown ? onOpen : () => void accept.run()}>
          {text(
            unknown
              ? 'orders.open'
              : waits
                ? 'orders.accept'
                : onTable
                  ? 'card.again'
                  : 'orders.toTill',
          )}
        </Button>
      </>
    );
  }
  return (
    <article
      data-testid="whatsapp-order"
      className={`rounded-xl border p-4 ${waits ? 'border-primary bg-primary/5' : 'bg-card'}`}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        <button type="button" onClick={onOpen} className="w-20 text-start font-semibold">
          <span dir="ltr">{shortNumber(order)}</span>
        </button>
        <div className="w-40">
          <p className="truncate font-semibold">
            {onTable ? tableName(order) : order.customer.name}
          </p>
          {!onTable && (
            <p className="text-xs text-muted-foreground">
              <span dir="ltr">{phoneOf(order)}</span>
            </p>
          )}
          <p className="text-xs text-muted-foreground">{text(`type.${order.type}`)}</p>
        </div>
        <p className="min-w-40 flex-1 text-muted-foreground">
          {order.lines.map((line, index) => (
            <span key={index}>
              {index > 0 && ', '}
              <bdi className="inline-block">{`${line.quantity} × ${nameOf(line)}`}</bdi>
            </span>
          ))}
        </p>
        <p className="w-28 font-semibold tabular-nums">{money(order.totalMinor)}</p>
        <div className="w-40 text-muted-foreground">
          {late ? (
            <p className="font-semibold text-amber-700 dark:text-amber-400">
              {text('orders.late', { count: Math.max(minutes, 1) })}
            </p>
          ) : (
            <p>{!waits ? statusOf(text, order) : isWaiting(order, now) && time}</p>
          )}
          {order.wantedAt && waits && (
            <p className="text-xs">
              {text('orders.wanted', {
                time: formatDateTime(new Date(order.wantedAt)),
              })}
            </p>
          )}
        </div>
        <div className="flex w-52 justify-end gap-2">{buttons}</div>
      </div>
      {order.type === 'delivery' && order.state === 'placed' && order.tillOrderId && (
        <div className="mt-3 max-w-sm">
          <DriverRow
            driverId={order.driverId}
            onChoose={async (driverId) => {
              const answer = await chooseDriver(order.tillOrderId!, driverId || null);
              if (!answer.ok) toast.error(problemText(text, answer));
            }}
          />
        </div>
      )}
      {accept.problem && <Problem>{problemText(text, accept.problem)}</Problem>}
    </article>
  );
}

function Reject({ order, onClose }: { order: WhatsAppOrder; onClose: () => void }) {
  const text = useText();
  const reject = useOrders((s) => s.reject);
  const onTable = order.kind === 'table';
  const reasons = REASONS.filter((reason) => !onTable || reason !== 'reason.far');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Answer | null>(null);
  const send = async (reason: string) => {
    setBusy(true);
    const answer = await reject(order.reference, reason);
    setBusy(false);
    if (answer.ok) onClose();
    else setProblem(answer);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{text('reject.title')}</DialogTitle>
          <DialogDescription>
            {text(onTable ? 'reject.tableHint' : 'reject.hint')}
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-2">
          {reasons.map((reason) => (
            <Button
              key={reason}
              variant="outline"
              className="h-12"
              disabled={busy}
              onClick={() => void send(text(reason))}
            >
              {text(reason)}
            </Button>
          ))}
        </div>
        {problem && <Problem>{problemText(text, problem)}</Problem>}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            {text('reject.keep')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Details({ order, onClose }: { order: WhatsAppOrder; onClose: () => void }) {
  const text = useText();
  const money = useMoney();
  const nameOf = useDishName();
  const tableName = useTableName();
  const onTable = order.kind === 'table';
  const amount = (label: string, minor: number, sign = '') => (
    <div className="flex justify-between gap-4">
      <span>{label}</span>
      <span className="tabular-nums">
        {sign}
        {money(minor)}
      </span>
    </div>
  );
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            <span dir="ltr">{shortNumber(order)}</span> ·{' '}
            {onTable ? tableName(order) : order.customer.name}
          </DialogTitle>
          <DialogDescription>
            {text(`type.${order.type}`)}
            {!onTable && (
              <>
                {' '}
                · {text(`pay.${order.payment}`)} · <span dir="ltr">{phoneOf(order)}</span>
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          {order.address && <p>{order.address}</p>}
          {order.note && <p className="rounded-lg bg-muted p-2">{order.note}</p>}
          <div className="space-y-2">
            {order.lines.map((line, index) => (
              <div key={index}>
                {amount(`${line.quantity} × ${nameOf(line)}`, line.totalMinor)}
                {line.note && <p className="text-xs text-muted-foreground">{line.note}</p>}
              </div>
            ))}
          </div>
          <div className="space-y-1 border-t pt-3">
            {order.type === 'delivery' && amount(text('orders.delivery'), order.deliveryMinor)}
            {order.discountMinor > 0 && amount(text('orders.discount'), order.discountMinor, '−')}
            <div className="font-bold">{amount(text('orders.total'), order.totalMinor)}</div>
          </div>
          {onTable && !order.tillTableId && <ChooseTable order={order} />}
          {order.unknownDishes.length > 0 && <ChooseDishes dishes={order.unknownDishes} />}
          {order.state !== 'new' && (
            <p className="text-muted-foreground">{statusOf(text, order)}</p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** A table's code, or a name the guest typed, that this POS has no table for. */
function ChooseTable({ order }: { order: WhatsAppOrder }) {
  const text = useText();
  const { tables, chooseTable } = useOrders();
  const [problem, setProblem] = useState<Answer | null>(null);
  const name = order.table?.name ?? '';
  return (
    <div className="space-y-3 rounded-xl border border-primary p-3">
      <label className="block space-y-1">
        <span className="font-semibold">{text('table.title')}</span>
        <span className="block text-xs text-muted-foreground">
          {order.table?.id ? text('table.once') : text('table.typed', { name })}
        </span>
        <select
          defaultValue=""
          onChange={async (event) => {
            const answer = await chooseTable(order.reference, event.target.value);
            setProblem(answer.ok ? null : answer);
          }}
          className="h-11 w-full rounded-lg border border-input bg-background px-3"
        >
          <option value="" disabled>
            {text('table.choose')}
          </option>
          {tables.map((table) => (
            <option key={table.id} value={table.id}>
              {table.area ? `${table.name} · ${table.area}` : table.name}
            </option>
          ))}
        </select>
      </label>
      {problem && <Problem>{problemText(text, problem)}</Problem>}
    </div>
  );
}

/** The store has a dish that this POS doesn't know by name. */
function ChooseDishes({ dishes }: { dishes: WhatsAppOrder['unknownDishes'] }) {
  const text = useText();
  const link = useOrders((s) => s.link);
  const [products, setProducts] = useState<Product[]>([]);
  const [problem, setProblem] = useState<Answer | null>(null);
  useEffect(() => {
    api
      .get('/products?active=1')
      .then(({ data }) => setProducts(data.products))
      .catch(() => setProblem({ ok: false, problem: 'failed' }));
  }, []);
  const choices = products.flatMap((product) =>
    product.variants?.length
      ? product.variants.map((variant) => ({
          value: JSON.stringify([product.id, variant.id]),
          label: `${product.name} (${variant.name})`,
        }))
      : [{ value: JSON.stringify([product.id, null]), label: product.name }],
  );
  const choose = async (itemId: string, value: string) => {
    const [productId, variantId] = JSON.parse(value);
    const answer = await link(itemId, productId, variantId);
    setProblem(answer.ok ? null : answer);
  };
  return (
    <div className="space-y-3 rounded-xl border border-primary p-3">
      <div>
        <p className="font-semibold">{text('dish.title')}</p>
        <p className="text-xs text-muted-foreground">{text('dish.hint')}</p>
      </div>
      {dishes.map((dish) => (
        <label key={dish.itemId} className="block space-y-1">
          <span>{dish.name}</span>
          <select
            defaultValue=""
            onChange={(event) => void choose(dish.itemId, event.target.value)}
            className="h-11 w-full rounded-lg border border-input bg-background px-3"
          >
            <option value="" disabled>
              {text('dish.choose')}
            </option>
            {choices.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
        </label>
      ))}
      {problem && <Problem>{problemText(text, problem)}</Problem>}
    </div>
  );
}

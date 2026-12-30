// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** The left menu: "WhatsApp orders" with a number, and the green card of the next order. */
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { MessageCircle, Truck } from 'lucide-react';
import toast from 'react-hot-toast';
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from '@/components/ui/sidebar';
import { tenantCan } from '@/lib/permissions';
import { useAuthStore } from '@/store/auth';
import { useMoney } from './money';
import {
  dishCount,
  isLate,
  isWaiting,
  needsChoice,
  notInKitchen,
  phoneOf,
  useNow,
  useOrders,
  useTableName,
  type WhatsAppOrder,
} from './orders';
import { PrintTickets } from './PrintTickets';
import { useRing } from './sound';
import { problemText, useText } from './text';

const PAGE = '/whatsapp-orders';

function ReconciliationMenuItem() {
  const text = useText();
  const pathname = usePathname();
  const { isMobile, setOpenMobile } = useSidebar();
  const allowed = useAuthStore((s) => tenantCan(s.currentTenant, 'payments.take'));
  if (!allowed) return null;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        isActive={pathname?.startsWith('/driver-reconciliation')}
        tooltip={text('driver.title')}
      >
        <Link href="/driver-reconciliation" onClick={() => isMobile && setOpenMobile(false)}>
          <Truck className="size-4 shrink-0" />
          <span className="truncate">{text('driver.title')}</span>
        </Link>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

export function DunchMenuItems() {
  return (
    <>
      <WhatsAppMenuItem />
      <ReconciliationMenuItem />
    </>
  );
}

function WhatsAppMenuItem() {
  const text = useText();
  const pathname = usePathname();
  const { isMobile, setOpenMobile } = useSidebar();
  const now = useNow();
  const waiting = useOrders((s) => s.orders).filter((order) => isWaiting(order, now)).length;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        isActive={pathname?.startsWith(PAGE)}
        tooltip={text('orders.title')}
      >
        <Link href={PAGE} onClick={() => isMobile && setOpenMobile(false)}>
          <span className="relative flex size-4 shrink-0 items-center justify-center">
            <MessageCircle className="size-4 shrink-0" />
            {waiting > 0 && (
              <span className="absolute -end-1 -top-1 hidden size-2 rounded-full bg-primary group-data-[collapsible=icon]:block" />
            )}
          </span>
          <span className="truncate">{text('orders.title')}</span>
          {waiting > 0 && (
            <span className="ms-auto shrink-0 rounded-full bg-primary px-1.5 py-0.5 text-xs font-semibold text-primary-foreground group-data-[collapsible=icon]:hidden">
              {waiting}
            </span>
          )}
        </Link>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

const byAge = (a: WhatsAppOrder, b: WhatsAppOrder) => Date.parse(a.showAt) - Date.parse(b.showAt);

/**
 * On every page: asks this till's server for orders and rings until somebody answers. The card
 * is in the left menu; it floats at the bottom when that menu is closed.
 */
export function WhatsAppWatch() {
  const { isMobile, state } = useSidebar();
  const now = useNow();
  const { orders, load } = useOrders();
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [load]);

  const waiting = orders.filter((order) => isWaiting(order, now));
  useMoreOrders(orders);
  useRing(
    waiting.length,
    waiting.some((order) => isLate(order, now)),
  );

  return (
    <>
      <PrintTickets />
      {(isMobile || state === 'collapsed') && (
        <div className="fixed bottom-4 start-16 z-40 w-64 drop-shadow-xl max-md:start-4">
          <WhatsAppCard />
        </div>
      )}
    </>
  );
}

/** A later order of a table goes to the kitchen without a tap: staff still hear of it. */
function useMoreOrders(orders: WhatsAppOrder[]) {
  const text = useText();
  const tableName = useTableName();
  const known = useRef<Set<string> | null>(null);
  useEffect(() => {
    const through = orders.filter(
      (order) => order.state === 'placed' && order.acceptedBy?.staff === 'Automatic',
    );
    for (const order of through) {
      const fresh = Date.now() - Date.parse(order.sentAt) < 10 * 60_000;
      if (known.current && fresh && !known.current.has(order.reference)) {
        toast.success(text('orders.more', { table: tableName(order) }));
      }
    }
    if (orders.length) known.current = new Set(through.map((order) => order.reference));
  }, [orders, text, tableName]);
}

export function WhatsAppCard() {
  const text = useText();
  const router = useRouter();
  const now = useNow();
  const { orders, dropped } = useOrders();
  const waiting = orders.filter((order) => isWaiting(order, now)).sort(byAge);
  const next = waiting[0];

  if (!next && !dropped) return null;
  if (!next) {
    return (
      <p role="alert" className="rounded-xl bg-amber-100 p-3 text-xs text-amber-950">
        {text('orders.dropped')}
      </p>
    );
  }
  const title = text(next.kind === 'table' ? 'card.tableTitle' : 'card.title');
  return (
    <section
      data-testid="whatsapp-card"
      aria-label={title}
      className="rounded-xl bg-primary p-3 text-primary-foreground"
    >
      <h2 className="text-sm font-semibold">
        {notInKitchen(next) ? text('card.notInKitchen') : title}
      </h2>
      <Summary order={next} />
      <AcceptRow
        order={next}
        onView={() => router.push(PAGE)}
        onAccepted={() => next.kind !== 'table' && router.push('/pos')}
      />
      {waiting.length > 1 && (
        <p className="mt-2 text-center text-xs opacity-80">
          {text('card.more', { count: waiting.length - 1 })}
        </p>
      )}
    </section>
  );
}

function Summary({ order }: { order: WhatsAppOrder }) {
  const text = useText();
  const money = useMoney();
  const tableName = useTableName();
  const onTable = order.kind === 'table';
  return (
    <div className="mt-1 text-sm">
      <p className="flex justify-between gap-2">
        <span className="truncate">{onTable ? tableName(order, false) : order.customer.name}</span>
        <span className="shrink-0 font-semibold">{money(order.totalMinor)}</span>
      </p>
      {!onTable && (
        <p className="text-xs opacity-80">
          <span dir="ltr">{phoneOf(order)}</span>
        </p>
      )}
      <p className="text-xs opacity-80">
        {text(`type.${order.type}`)} ·{' '}
        {dishCount(order) === 1
          ? text('card.item')
          : text('card.items', { count: dishCount(order) })}
      </p>
    </div>
  );
}

function AcceptRow(props: { order: WhatsAppOrder; onView: () => void; onAccepted: () => void }) {
  const { order, onView, onAccepted } = props;
  const text = useText();
  const accept = useOrders((s) => s.accept);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ of: string; why: string } | null>(null);
  const unknown = needsChoice(order);
  const tableName = useTableName();
  return (
    <>
      <div className="mt-2 grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={onView}
          className="h-9 rounded-lg border border-primary-foreground/50 text-sm font-medium"
        >
          {text('card.view')}
        </button>
        <button
          type="button"
          disabled={busy || unknown}
          onClick={async () => {
            setBusy(true);
            const answer = await accept(order.reference);
            setBusy(false);
            setFailed(answer.ok ? null : { of: order.reference, why: problemText(text, answer) });
            if (!answer.ok) return;
            if (answer.placed) toast.success(text('orders.sent', { table: tableName(order) }));
            onAccepted();
          }}
          className="h-9 rounded-lg bg-[#dcf26b] text-sm font-semibold text-[#0f3d2e] disabled:opacity-50"
        >
          {text(notInKitchen(order) ? 'card.again' : 'orders.accept')}
        </button>
      </div>
      {unknown && (
        <p className="mt-2 text-xs">
          {text(order.unknownDishes.length ? 'card.unknown' : 'card.unknownTable')}
        </p>
      )}
      {failed?.of === order.reference && (
        <p role="alert" className="mt-2 text-xs font-medium">
          {failed.why}
        </p>
      )}
    </>
  );
}

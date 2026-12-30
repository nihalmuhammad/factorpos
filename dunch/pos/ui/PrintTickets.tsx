// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/**
 * Kitchen tickets of table orders that the till's server couldn't print, because the printer is
 * set up in the window or didn't answer. Only the POS computer prints them, each once by itself.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { usePrinterStore } from '@/hooks/usePrinter';
import { useOrders } from './orders';
import { useText } from './text';

const onPosComputer = () => /^(localhost|127\.|\[::1\])/.test(window.location.hostname);

export function PrintTickets() {
  const text = useText();
  const { toPrint, printed } = useOrders();
  const printKot = usePrinterStore((s) => s.printKot);
  const tried = useRef(new Set<string>());
  const [failed, setFailed] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const print = useCallback(
    async ({ reference, order }: (typeof toPrint)[number]) => {
      tried.current.add(reference);
      setBusy(true);
      try {
        await printKot(order, { items: order.items });
        setFailed((all) => all.filter((each) => each !== reference));
        await printed(reference);
      } catch (error) {
        console.error('[Dunch] Kitchen ticket not printed:', error);
        setFailed((all) => [...new Set([...all, reference])]);
      } finally {
        setBusy(false);
      }
    },
    [printKot, printed],
  );

  useEffect(() => {
    if (busy || !onPosComputer()) return;
    const next = toPrint.find((each) => !tried.current.has(each.reference));
    if (next) void print(next);
  }, [toPrint, busy, print]);

  const ticket = toPrint.find((each) => failed.includes(each.reference));
  if (!ticket) return null;
  const { name = '' } = ticket.order.table ?? {};
  const table = /^\d/.test(name) ? text('table.name', { name }) : name;
  return (
    <div
      role="alert"
      data-testid="ticket-not-printed"
      className="fixed inset-x-0 top-4 z-50 mx-auto flex w-fit max-w-sm items-center gap-3 rounded-xl bg-amber-100 p-3 text-sm text-amber-950 drop-shadow-xl"
    >
      <span>{text('print.failed', { table })}</span>
      <button
        type="button"
        disabled={busy}
        onClick={() => void print(ticket)}
        className="h-9 shrink-0 rounded-lg bg-amber-950 px-3 font-medium text-amber-50 disabled:opacity-50"
      >
        {text('print.again')}
      </button>
    </div>
  );
}

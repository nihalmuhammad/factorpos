// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** On top of every page while the plan isn't paid or the POS lost its store. */
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { useFormatDate } from '@/hooks/useFormatDate';
import { useAuthStore } from '@/store/auth';
import { useOrders } from './orders';
import { useText } from './text';

export default function PlanBar() {
  const text = useText();
  const { formatDate } = useFormatDate();
  const notice = useOrders((s) => s.notice);
  const owner = useAuthStore((s) => s.currentTenant?.role === 'owner');
  if (!notice) return null;
  const bar = (style: string, title: string, rest: string, action: React.ReactNode) => (
    <div
      role="status"
      data-testid="plan-bar"
      className={`flex shrink-0 flex-wrap items-center justify-between gap-3 px-6 py-2 text-sm ${style}`}
    >
      <p>
        <strong>{title}</strong> {rest}
      </p>
      {action}
    </div>
  );
  if (notice.what === 'disconnected') {
    return bar(
      'bg-red-100 text-red-900',
      text('link.gone'),
      text('link.goneHint'),
      owner && (
        <Button asChild>
          <Link href="/settings?tab=dunch">{text('link.again')}</Link>
        </Button>
      ),
    );
  }
  // The app opens the page in the computer's own browser.
  const pay = notice.payUrl && (
    <Button asChild>
      <a href={notice.payUrl} target="_blank" rel="noreferrer">
        {text('plan.pay')}
      </a>
    </Button>
  );
  if (notice.what === 'stopped') {
    return bar('bg-muted', text('plan.stopped'), text('plan.off'), pay);
  }
  const date = notice.payBy
    ? formatDate(new Date(notice.payBy), { year: undefined, month: 'long' })
    : '';
  return bar(
    'bg-amber-100 text-amber-950',
    text('plan.ended'),
    date && text('plan.payBy', { date }),
    pay,
  );
}

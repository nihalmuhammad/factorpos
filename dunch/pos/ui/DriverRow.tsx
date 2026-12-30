// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** One line on every delivery order: who takes it. */
import { useEffect } from 'react';
import { ChevronRight, User } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useDrivers } from './drivers';
import { useText } from './text';

export default function DriverRow(props: {
  driverId: string | null;
  /** Only the words "Change driver", for a line in a table. */
  small?: boolean;
  /** Empty: later. */
  onChoose: (driverId: string) => void;
}) {
  const { driverId, onChoose, small } = props;
  const text = useText();
  const { drivers, load } = useDrivers();
  useEffect(() => void load(), [load]);
  const chosen = drivers.find((driver) => driver.id === driverId);
  return (
    <DropdownMenu onOpenChange={(open) => open && void load()}>
      <DropdownMenuTrigger asChild>
        {small ? (
          <button
            type="button"
            data-testid="driver-change"
            className="min-h-8 text-xs font-medium text-brand hover:underline"
          >
            {text('driver.changeDriver')}
          </button>
        ) : (
          <button
            type="button"
            data-testid="driver-row"
            className="flex min-h-7 w-full items-center justify-between gap-1.5 rounded-lg border border-border/60 bg-muted/50 px-2.5 py-0.5 text-xs transition-colors hover:bg-muted"
          >
            <span className="flex min-w-0 items-center gap-1">
              <User size={13} className="shrink-0 text-muted-foreground" />
              {chosen ? (
                <span className="truncate font-medium">
                  {text('driver.name', { name: chosen.name })}
                </span>
              ) : (
                <span className="truncate rounded bg-amber-500/15 px-1 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                  {text('driver.none')}
                </span>
              )}
            </span>
            <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-brand">
              {text(chosen ? 'driver.change' : 'driver.choose')}
              <ChevronRight size={12} className="rtl-flip" />
            </span>
          </button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="max-h-80 w-(--radix-dropdown-menu-trigger-width) min-w-64 overflow-y-auto"
      >
        {drivers.length === 0 && (
          <p className="p-3 text-sm text-muted-foreground">{text('driver.add')}</p>
        )}
        {drivers.map((driver) => (
          <DropdownMenuItem
            key={driver.id}
            onSelect={() => onChoose(driver.id)}
            className={`h-11 justify-between gap-3 ${driver.id === driverId ? 'bg-primary/10 font-semibold' : ''}`}
          >
            <span className="truncate">{driver.name}</span>
            {driver.onTheWay === 0 ? (
              <span className="shrink-0 text-xs font-medium text-brand">{text('driver.free')}</span>
            ) : (
              <span className="shrink-0 text-xs text-muted-foreground">
                {driver.onTheWay === 1
                  ? text('driver.busyOne')
                  : text('driver.busy', { count: driver.onTheWay })}
              </span>
            )}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onChoose('')} className="h-11 text-muted-foreground">
          {text('driver.later')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

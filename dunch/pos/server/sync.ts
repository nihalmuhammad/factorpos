// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/**
 * Talks to Dunch in the background: asks for news every 10 seconds and sends what waits in
 * the outbox. Nothing at the till waits for this; without internet it tries again later.
 */
import { getSettingValue, getDatabase } from '../../../main/db';
import { upsertSettings } from '../../../main/routes/auth';
import { collectBills } from './bills';
import {
  callDunch,
  callDunchTagged,
  DunchDisconnected,
  DunchRefused,
  DunchUnreachable,
  type DunchAnswer,
} from './client';
import { readLink, saveLink, type DunchLink } from './link';
import {
  forgetOldActions,
  markSent,
  nextWaiting,
  waitingCount,
  type OutboxQueue,
  type Waiting,
} from './outbox';
import { keepDrivers, reportDeliveries } from './drivers';
import { keepMenuWritable, menuNews, restartMenu, syncMenu } from './menu';
import { keepOrders, reportOrders } from './orders';
import { placeTableOrders, reportTables } from './tables';
import { sendTicket } from './tickets';
import { currentPlan, disconnectedAt, savePlan, setDisconnected } from './plan';

const POLL_MS = 10_000;
const DISCONNECTED_MS = 5 * 60_000;
const DAY_MS = 24 * 3600_000;
const BATCH: Record<OutboxQueue, number> = { actions: 50, bills: 100, shifts: 100 };
/** Dunch allows one call with bills every 2 seconds, and 120 calls a minute in all. */
const GAP_MS: Record<OutboxQueue, number> = { actions: 1000, bills: 2000, shifts: 2000 };

/** What is open at Dunch now. Always the whole list, so nothing can be missed. */
export interface DunchNews {
  whatsapp: { state: string; messages: string } | null;
  orders: any[];
  drivers: any[];
  deliveries: any[];
  tables: any[];
  untold: any[];
}
const NO_NEWS: DunchNews = {
  whatsapp: null,
  orders: [],
  drivers: [],
  deliveries: [],
  tables: [],
  untold: [],
};

let news = NO_NEWS;
let etag: string | null = null;
let lastAnswerAt: number | null = null;
let online = false;

export const currentNews = () => news;

export function syncState() {
  return {
    online,
    lastAnswerAt: lastAnswerAt && new Date(lastAnswerAt).toISOString(),
    disconnected: disconnectedAt() !== null,
    waiting: {
      actions: waitingCount('actions'),
      bills: waitingCount('bills'),
      shifts: waitingCount('shifts'),
    },
  };
}

// ── One loop for each thing, so a slow one doesn't hold up the others ───────

class Loop {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private again = false;
  private failures = 0;
  private notBefore = 0;

  /** `step` answers how long to wait until the next one. */
  constructor(
    private readonly name: string,
    private readonly step: () => Promise<number>,
  ) {}

  start(ms = 0): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), Math.max(ms, this.notBefore - Date.now()));
    this.timer.unref?.();
  }

  /** Something new to send. Doesn't shorten the wait after a failure. */
  wake(): void {
    if (this.running) this.again = true;
    else if (this.timer) this.start();
  }

  reset(): void {
    this.failures = 0;
    this.notBefore = 0;
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.again = false;
    let wait: number;
    try {
      wait = await this.step();
      this.reset();
    } catch (error) {
      wait = this.afterFailure(error);
      this.notBefore = Date.now() + wait;
    }
    this.running = false;
    if (this.timer) this.start(this.again ? Math.min(wait, 1000) : wait); // unless stopped
  }

  private afterFailure(error: unknown): number {
    if (error instanceof DunchDisconnected) {
      try {
        setDisconnected(true);
      } catch {
        // the database is being restored; the next 401 says so again
      }
      return DISCONNECTED_MS;
    }
    this.failures += 1;
    const wait = Math.min(10_000 * 2 ** (this.failures - 1), 5 * 60_000);
    if (error instanceof DunchUnreachable) {
      if (error.status === null) online = false;
      return error.retryAfterMs ?? wait;
    }
    console.error(`[Dunch] ${this.name} failed:`, error instanceof Error ? error.message : error);
    return wait;
  }
}

/** Runs a step with this till's key, and ignores a failure of a key that was just replaced. */
const connected = (step: (link: DunchLink) => Promise<number>) => async () => {
  const link = readLink();
  if (!link) return POLL_MS;
  try {
    return await step(link);
  } catch (error) {
    if (readLink()?.key !== link.key) return 0;
    throw error;
  }
};

// ── News from Dunch ─────────────────────────────────────────────────────────

const STORE_VERSION = 'dunch_store_version';
let storeReadAt = 0;

/** The shop's name and link can change in the dashboard; the login screen shows the name. */
async function refreshStore(link: DunchLink, version: unknown): Promise<void> {
  const known = getSettingValue(STORE_VERSION);
  if (known === String(version) && Date.now() - storeReadAt < DAY_MS) return;
  const answer = await callDunch('/store', { key: link.key });
  const now = readLink();
  if (!answer.ok || now?.key !== link.key || answer.store?.id !== link.store.id) return;
  saveLink({ ...link, store: answer.store, till: { ...link.till, ...answer.till } });
  keepMenuWritable(answer.menuWritable);
  storeReadAt = Date.now();
  upsertSettings(getDatabase(), { [STORE_VERSION]: String(version) });
}

async function poll(link: DunchLink): Promise<number> {
  const result = await callDunchTagged('/poll', { key: link.key, etag });
  if (readLink()?.key !== link.key) return 0;
  online = true;
  lastAnswerAt = Date.now();
  setDisconnected(false);
  const { answer } = result;
  if (answer?.ok) {
    const stoppedBefore = currentPlan().state === 'stopped';
    savePlan(answer.plan);
    etag = result.etag;
    news = {
      whatsapp: answer.whatsapp ?? null,
      orders: answer.orders ?? [],
      drivers: answer.drivers ?? [],
      deliveries: answer.deliveries ?? [],
      tables: answer.tables ?? [],
      untold: answer.untold ?? [],
    };
    // A stopped plan shows no orders; that doesn't mean they are gone.
    if (answer.plan.state !== 'stopped') {
      keepDrivers(news.drivers, news.deliveries);
      keepOrders(news.orders);
      void placeTableOrders();
    }
    if (stoppedBefore && answer.plan.state !== 'stopped') wakeSync(); // paid: send what waited
    await refreshStore(link, answer.storeVersion);
    if (menuNews(answer.menuVersion)) loops.menu.wake();
  }
  return POLL_MS;
}

// ── What this till sends ────────────────────────────────────────────────────

/** One total for a driver only makes sense at Dunch after the bills it settles. */
const heldAction = () =>
  currentPlan().state === 'stopped' || !collectBills() || waitingCount('bills') > 0
    ? 'driver.reconcile'
    : null;

async function sendBatch(queue: OutboxQueue, key: string, rows: Waiting[]): Promise<DunchAnswer> {
  return callDunch(`/${queue}`, {
    key,
    body: { [queue]: rows.map((row) => row.body) },
    timeoutMs: 30_000,
  });
}

function finish(rows: Waiting[], answer: DunchAnswer): number {
  const results = new Map<string, any>((answer.results ?? []).map((each: any) => [each.id, each]));
  let done = 0;
  for (const row of rows) {
    const result = results.get(row.id);
    if (!result) continue; // not handled: stays for the next call
    done += 1;
    const problem = result.ok ? null : String(result.problem || 'failed');
    if (problem) console.warn(`[Dunch] ${row.body.type ?? 'bill or shift'} refused: ${problem}`);
    markSent(row, problem);
  }
  return done;
}

function send(queue: OutboxQueue) {
  return async (link: DunchLink): Promise<number> => {
    const paidOnly = queue !== 'actions';
    if (paidOnly && currentPlan().state === 'stopped') return POLL_MS;
    if (queue === 'actions') {
      reportDeliveries();
      reportOrders();
      reportTables(news.tables);
    }
    const all = queue !== 'bills' || collectBills();
    const rows = nextWaiting(queue, BATCH[queue], paidOnly ? null : heldAction());
    if (!rows.length) return all ? POLL_MS : 0;
    let done = 0;
    try {
      const answer = await sendBatch(queue, link.key, rows);
      if (!answer.ok) {
        // `not_allowed`: the plan stopped since the last poll. Everything stays in the queue.
        throw new DunchUnreachable(200, answer.problem || 'refused');
      }
      done = finish(rows, answer);
    } catch (error) {
      if (!(error instanceof DunchRefused)) throw error;
      // One of them can't be read. Send them one by one, so that it can't hold up the others.
      for (const row of rows) {
        try {
          done += finish([row], await sendBatch(queue, link.key, [row]));
        } catch (each) {
          if (!(each instanceof DunchRefused)) throw each;
          console.error(`[Dunch] Couldn't read ${row.body.type ?? queue} ${row.id}`);
          markSent(row, 'malformed');
          done += 1;
        }
        await new Promise((next) => setTimeout(next, GAP_MS[queue]));
      }
    }
    if (!done) throw new DunchUnreachable(200, 'Dunch handled none of them');
    if (queue === 'actions') forgetOldActions();
    else if (!waitingCount('bills')) loops.actions.wake(); // a driver's total may wait for them
    return GAP_MS[queue];
  };
}

/** One round of each. The loops below call these; tests call them directly. */
export const steps = {
  poll: connected(poll),
  actions: connected(send('actions')),
  bills: connected(send('bills')),
  shifts: connected(send('shifts')),
  menu: connected(syncMenu),
  tickets: connected(sendTicket),
};

const loops = {
  poll: new Loop('Asking for news', steps.poll),
  actions: new Loop('Sending actions', steps.actions),
  bills: new Loop('Sending bills', steps.bills),
  shifts: new Loop('Sending shifts', steps.shifts),
  menu: new Loop('Keeping one menu', steps.menu),
  tickets: new Loop('Sending support tickets', steps.tickets),
};

export function startSync(): void {
  for (const loop of Object.values(loops)) loop.start();
}

export function stopSync(): void {
  for (const loop of Object.values(loops)) loop.stop();
}

/** After something was put in the outbox. */
export function wakeSync(): void {
  loops.actions.wake();
  loops.bills.wake();
  loops.shifts.wake();
  loops.menu.wake();
  loops.tickets.wake();
}

/** After connecting: forget what the last connection said, and start at once. */
export function restartSync(): void {
  news = NO_NEWS;
  etag = null;
  storeReadAt = 0;
  restartMenu();
  setDisconnected(false);
  for (const loop of Object.values(loops)) {
    loop.reset();
    loop.wake();
  }
}

import { GrammyError, type Api } from 'grammy';
import { getMonthView } from '../services/month-view.js';
import { currentMonthKey, APP_TIME_ZONE } from '../integrations/month-key.js';
import { getState, setState } from '../db/app-state.js';
import { formatDashboard, decideAlerts, formatAlert, type MonthView } from './report-view.js';

// Keeps the month visible without anyone asking for /report: a pinned
// "dashboard" message per user, edited in place, and an alert when a category
// reaches 70% of its plan or uses it up. Refreshed (debounced) after every
// change. Best-effort: a failure only logs, never affects the save itself.

const DEBOUNCE_MS = 1500;

let api: Api | null = null;
let userIds: number[] = [];
let timer: NodeJS.Timeout | undefined;
let chain: Promise<void> = Promise.resolve();

export function initBudgetViews(botApi: Api, allowedUserIds: number[]): void {
  api = botApi;
  userIds = allowedUserIds;
}

const reason = (error: unknown): unknown => (error instanceof Error ? error.message : error);

// Debounced so one action that writes several rows gives a single refresh;
// chained so two refreshes never interleave their stored-state updates.
export function scheduleBudgetRefresh(): void {
  if (!api) {
    return;
  }
  clearTimeout(timer);
  timer = setTimeout(() => {
    chain = chain.then(refresh).catch((error: unknown) => {
      console.error('Budget views refresh failed:', reason(error));
    });
  }, DEBOUNCE_MS);
}

async function refresh(): Promise<void> {
  const view = await getMonthView();
  const month = currentMonthKey();
  // Independent: a problem with alerts must not freeze the dashboard.
  await sendAlerts(view, month).catch((error: unknown) => {
    console.error('Failed to process budget alerts:', reason(error));
  });
  await updateDashboards(view, month);
}

const ALERTS_READY_KEY = 'alerts:ready';

async function sendAlerts(view: MonthView, month: string): Promise<void> {
  const stateKey = `alerts:${month}`;
  const announced = (await getState<Record<string, number>>(stateKey)) ?? {};
  const { alerts, levels } = decideAlerts(view.rows, announced);

  // Record first: a repeated alert on every later change would be worse than
  // one missed alert.
  if (JSON.stringify(levels) !== JSON.stringify(announced)) {
    await setState(stateKey, levels);
  }

  // The very first run only remembers where things stand, so switching the
  // feature on mid-month doesn't send a burst about old spending.
  if (!(await getState<boolean>(ALERTS_READY_KEY))) {
    await setState(ALERTS_READY_KEY, true);
    return;
  }
  if (alerts.length === 0) {
    return;
  }

  const text = alerts.map(formatAlert).join('\n');
  for (const userId of userIds) {
    try {
      await api?.sendMessage(userId, text);
    } catch (error) {
      console.error(`Failed to send budget alert to ${userId}:`, reason(error));
    }
  }
}

interface DashboardState {
  messageId: number;
  month: string;
}

function nowLabel(): string {
  return new Date()
    .toLocaleString('ru-RU', {
      timeZone: APP_TIME_ZONE,
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
    .replace(',', '');
}

async function updateDashboards(view: MonthView, month: string): Promise<void> {
  const text = formatDashboard(view, nowLabel());
  for (const userId of userIds) {
    try {
      await updateDashboard(userId, month, text);
    } catch (error) {
      console.error(`Failed to update dashboard for ${userId}:`, reason(error));
    }
  }
}

async function updateDashboard(userId: number, month: string, text: string): Promise<void> {
  if (!api) {
    return;
  }
  const stateKey = `dashboard:${userId}`;
  const state = await getState<DashboardState>(stateKey);

  if (state && state.month === month) {
    try {
      await api.editMessageText(userId, state.messageId, text);
      return;
    } catch (error) {
      if (!(error instanceof GrammyError)) {
        throw error; // network trouble: keep the existing message, retry next time
      }
      if (error.description.includes('message is not modified')) {
        return;
      }
      if (error.error_code !== 400) {
        throw error; // rate limit, bot blocked, ... -- a new message won't help
      }
      // The message was deleted or can't be edited any more: start a new one.
    }
  }

  const message = await api.sendMessage(userId, text, { disable_notification: true });
  await setState(stateKey, { messageId: message.message_id, month } satisfies DashboardState);

  // A new month gets a new dashboard; the old one stays in the history as
  // that month's final picture.
  if (state) {
    await api.unpinChatMessage(userId, state.messageId).catch(() => undefined);
  }
  await api.pinChatMessage(userId, message.message_id, { disable_notification: true });
}

import { GrammyError, type Api } from 'grammy';
import { getMonthlyReport, type MonthlyReport } from '../services/report.js';
import {
  sheetWritesSettled,
  takePlanRaises,
  type PlanRaiseRecord,
} from '../integrations/google-sheets.js';
import { currentMonthKey, APP_TIME_ZONE } from '../integrations/month-key.js';
import { getState, setState } from '../db/app-state.js';
import { formatDashboard, decideAlerts, formatAlert, alertKey } from './report-view.js';

// Keeps the month visible without anyone asking for /report: a pinned
// "dashboard" message per user, edited in place, and a one-time alert when a
// category reaches 70% of its plan or uses it up. Refreshed (debounced) after
// every change. Everything here is best-effort: a failure only logs and never
// affects the save that triggered it.

const DEBOUNCE_MS = 1500;

let api: Api | null = null;
let userIds: number[] = [];
let timer: NodeJS.Timeout | undefined;
let chain: Promise<void> = Promise.resolve();

export function initBudgetViews(botApi: Api, allowedUserIds: number[]): void {
  api = botApi;
  userIds = allowedUserIds;
}

// Debounced so one user action that writes several rows (an income plus its
// auto-investment, a receipt) produces a single refresh; chained so two
// refreshes never interleave their read-modify-write of the stored state.
export function scheduleBudgetRefresh(): void {
  if (!api) {
    return;
  }
  clearTimeout(timer);
  timer = setTimeout(() => {
    chain = chain.then(refresh).catch((error: unknown) => {
      console.error('Budget views refresh failed:', error instanceof Error ? error.message : error);
    });
  }, DEBOUNCE_MS);
}

async function refresh(): Promise<void> {
  // The plan figures come from the Sheet, so wait for in-flight Sheet writes
  // (and the plan raise that follows them) before reading.
  await sheetWritesSettled();
  const report = await getMonthlyReport();
  const month = currentMonthKey();

  await sendAlerts(report, month, takePlanRaises());
  await updateDashboards(report, month);
}

async function sendAlerts(
  report: MonthlyReport,
  month: string,
  raises: PlanRaiseRecord[],
): Promise<void> {
  const stateKey = `alerts:${month}`;
  const announced = (await getState<Record<string, number>>(stateKey)) ?? {};
  const alerts = decideAlerts(report.budgetRows, announced);
  if (alerts.length === 0) {
    return;
  }

  // Record first: if sending fails halfway, a repeated alert on every later
  // change would be worse than one missed alert.
  for (const alert of alerts) {
    announced[alertKey(alert.name)] = alert.level;
  }
  await setState(stateKey, announced);

  const text = alerts
    .map((alert) =>
      formatAlert(
        alert,
        raises.find((r) => alertKey(r.name) === alertKey(alert.name)),
      ),
    )
    .join('\n');

  for (const userId of userIds) {
    try {
      await api?.sendMessage(userId, text);
    } catch (error) {
      console.error(
        `Failed to send budget alert to ${userId}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
}

interface DashboardState {
  messageId: number;
  month: string;
}

function nowLabel(): string {
  return new Date().toLocaleString('ru-RU', {
    timeZone: APP_TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function updateDashboards(report: MonthlyReport, month: string): Promise<void> {
  const text = formatDashboard({
    monthLabel: report.monthLabel,
    dayOfMonth: report.dayOfMonth,
    daysInMonth: report.daysInMonth,
    income: report.income,
    goal: report.goal,
    rows: report.budgetRows,
    updatedAt: nowLabel().replace(',', ''),
  });

  for (const userId of userIds) {
    try {
      await updateDashboard(userId, month, text);
    } catch (error) {
      console.error(
        `Failed to update dashboard for ${userId}:`,
        error instanceof Error ? error.message : error,
      );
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
      if (error instanceof GrammyError && error.description.includes('message is not modified')) {
        return;
      }
      // The message was deleted or can no longer be edited: start a new one.
    }
  }

  const message = await api.sendMessage(userId, text, { disable_notification: true });
  await setState(stateKey, { messageId: message.message_id, month } satisfies DashboardState);

  // A new month gets a new dashboard; last month's is unpinned but stays in
  // the chat history as that month's final picture.
  if (state) {
    await api.unpinChatMessage(userId, state.messageId).catch(() => undefined);
  }
  await api.pinChatMessage(userId, message.message_id, { disable_notification: true });
}

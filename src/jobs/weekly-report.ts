import { bot } from '../bot/bot.js';
import { env } from '../config/env.js';
import { getWeeklyReport, getMonthlyReport } from '../services/report.js';
import { truncateForTelegram } from '../bot/format.js';
import { formatWeeklyReport } from '../bot/report-view.js';
import { msUntilNextSunday } from './weekly-report-schedule.js';

// Process-local time. The Docker image sets TZ=Europe/Podgorica, so this is
// 10:00 Montenegro time regardless of the host VPS's own timezone.
const SEND_HOUR = 10;

async function sendWeeklyReport(): Promise<void> {
  let report;
  try {
    report = await getWeeklyReport();
  } catch (error) {
    console.error('Failed to build weekly report:', error);
    return;
  }

  // Best-effort: the month-so-far block is a bonus in this weekly digest,
  // not its purpose -- a failure here shouldn't block the weekly numbers the
  // user actually waits for every Sunday.
  let month;
  try {
    const monthly = await getMonthlyReport();
    month = {
      rows: monthly.budgetRows,
      dayOfMonth: monthly.dayOfMonth,
      daysInMonth: monthly.daysInMonth,
    };
  } catch (error) {
    console.error('Failed to build the month block for the weekly report:', error);
  }

  const text = truncateForTelegram(
    formatWeeklyReport({
      weekStart: report.weekStart,
      weekEnd: report.weekEnd,
      income: report.income,
      totalExpenses: report.totalExpenses,
      expensesByCategory: report.expensesByCategory,
      month,
    }),
  );

  for (const userId of env.ALLOWED_USER_IDS) {
    try {
      await bot.api.sendMessage(userId, text);
    } catch (error) {
      console.error(`Failed to send weekly report to ${userId}:`, error);
    }
  }
}

export function startWeeklyReportJob(): void {
  const scheduleNext = () => {
    const delay = msUntilNextSunday(SEND_HOUR, new Date());
    setTimeout(() => {
      void sendWeeklyReport().finally(scheduleNext);
    }, delay);
  };

  scheduleNext();
}

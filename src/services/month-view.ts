import { getMonthlyReport } from './report.js';
import { getBalanceSummary } from './monthly-balance.js';
import type { MonthView } from '../bot/report-view.js';

// Everything the budget views need about the current month, in one read.
export async function getMonthView(): Promise<MonthView> {
  const now = new Date();
  const [report, balance] = await Promise.all([
    getMonthlyReport(),
    getBalanceSummary(now.getFullYear(), now.getMonth() + 1),
  ]);

  return {
    monthLabel: report.monthLabel,
    dayOfMonth: now.getDate(),
    daysInMonth: new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate(),
    income: report.income,
    goal: report.goal,
    rows: report.budgetRows,
    incomeGoals: report.incomeGoals,
    balance: {
      starting: balance.startingBalance,
      current: balance.endingBalance,
      needsPrompt: balance.needsPrompt,
    },
  };
}

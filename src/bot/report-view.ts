import { APP_TIME_ZONE } from '../integrations/month-key.js';
import { CURRENCY, whole } from './money.js';

// Pure rendering of everything that shows the budget: /report, the pinned
// dashboard, the weekly digest, per-entry status lines, alerts and AI-agent
// answers. Free of Telegram/DB calls so the layout is unit-tested directly.
// A category's plan is the monthly goal set through /categories; it is never
// changed by the bot, so overspending shows as a real "134%".

export interface BudgetRow {
  name: string;
  spent: number;
  plan: number | null; // null = no goal set for this category
  runRate: number | null; // month projection, only for everyday categories
}

export interface IncomeGoalRow {
  name: string;
  total: number;
  goal: number;
}

const key = (name: string): string => name.trim().toLowerCase();
const hasPlan = (row: BudgetRow): boolean => row.plan !== null && row.plan > 0;

// Spending that accrues steadily, where "at this pace" means something. Rent-
// like categories are paid in a few large chunks, so a projection misleads.
const PACE_CATEGORIES = new Set(
  ['Продукты и БХ', 'Кафе и рестораны', 'Красота и гигиена', 'Бытовая химия', 'Другое'].map(key),
);

export function usesPace(categoryName: string): boolean {
  return PACE_CATEGORIES.has(key(categoryName));
}

function percentOf(row: BudgetRow): number | null {
  return row.plan !== null && row.plan > 0 ? (row.spent / row.plan) * 100 : null;
}

export interface BudgetRowInput {
  categories: { name: string; plan: number | null }[];
  spentByCategory: { name: string; total: number }[];
  projectMonth: (spent: number) => number;
}

// Every category that has spending or a plan, so a budgeted category with
// nothing spent yet is still visible.
export function buildBudgetRows(input: BudgetRowInput): BudgetRow[] {
  const spent = new Map(input.spentByCategory.map((c) => [key(c.name), c.total]));
  const known = new Map(input.categories.map((c) => [key(c.name), c]));
  for (const c of input.spentByCategory) {
    if (!known.has(key(c.name))) {
      known.set(key(c.name), { name: c.name, plan: null });
    }
  }

  const rows: BudgetRow[] = [];
  for (const [k, category] of known) {
    const row: BudgetRow = {
      name: category.name,
      spent: spent.get(k) ?? 0,
      plan: category.plan,
      runRate: usesPace(category.name) ? input.projectMonth(spent.get(k) ?? 0) : null,
    };
    if (row.spent > 0 || hasPlan(row)) {
      rows.push(row);
    }
  }
  return sortBudgetRows(rows);
}

// Highest share of the plan first, then spending without a plan (nothing to
// judge it against), then untouched budgets.
export function sortBudgetRows(rows: BudgetRow[]): BudgetRow[] {
  const rank = (r: BudgetRow): number => (r.spent <= 0 ? -2 : (percentOf(r) ?? -1));
  return [...rows].sort(
    (a, b) => rank(b) - rank(a) || b.spent - a.spent || a.name.localeCompare(b.name, 'ru'),
  );
}

export function statusIcon(row: BudgetRow): string {
  if (row.spent <= 0) {
    return '⚪';
  }
  const percent = percentOf(row);
  if (percent === null) {
    return '▫️';
  }
  if (percent >= 99.5) {
    return '🔴';
  }
  return percent >= 70 ? '🟡' : '🟢';
}

const BAR_SEGMENTS = 10;

export function progressBar(part: number, total: number): string {
  const ratio = total > 0 ? Math.min(Math.max(part / total, 0), 1) : 0;
  let filled = Math.round(ratio * BAR_SEGMENTS);
  if (filled === 0 && ratio > 0) {
    filled = 1;
  }
  return '▰'.repeat(filled) + '▱'.repeat(BAR_SEGMENTS - filled);
}

const outOf = (part: number, total: number): string =>
  `${whole(part)} из ${whole(total)} ${CURRENCY} · ${Math.round((part / total) * 100)}%`;

export function formatBudgetRow(row: BudgetRow): string {
  const icon = statusIcon(row);
  if (row.plan === null || row.plan <= 0) {
    return `${icon} ${row.name} — ${whole(row.spent)} ${CURRENCY} · без плана`;
  }
  let line = `${icon} ${row.name} — ${outOf(row.spent, row.plan)}`;
  if (row.runRate !== null && row.spent < row.plan && row.runRate > row.plan) {
    line += ` · темп ~${whole(row.runRate)} ${CURRENCY}`;
  }
  return line;
}

export interface BudgetTotals {
  totalSpent: number;
  totalPlan: number;
}

export function summarizeRows(rows: BudgetRow[]): BudgetTotals {
  return {
    totalSpent: rows.reduce((sum, r) => sum + r.spent, 0),
    totalPlan: rows.reduce((sum, r) => sum + (r.plan ?? 0), 0),
  };
}

function planLeftLine({ totalSpent, totalPlan }: BudgetTotals): string {
  const left = totalPlan - totalSpent;
  return left >= 0
    ? `Осталось по плану до конца месяца: ${whole(left)} ${CURRENCY}`
    : `План месяца превышен на ${whole(-left)} ${CURRENCY}`;
}

function expenseLines(totals: BudgetTotals): string[] {
  return totals.totalPlan > 0
    ? [
        `💸 Расходы: ${outOf(totals.totalSpent, totals.totalPlan)}`,
        progressBar(totals.totalSpent, totals.totalPlan),
      ]
    : [`💸 Расходы: ${whole(totals.totalSpent)} ${CURRENCY}`];
}

export interface BalanceView {
  starting: number;
  current: number;
  needsPrompt: boolean; // the starting balance was never entered
}

export interface MonthView {
  monthLabel: string;
  dayOfMonth: number;
  daysInMonth: number;
  income: number;
  goal: number;
  rows: BudgetRow[];
  incomeGoals: IncomeGoalRow[];
  balance: BalanceView;
}

const monthHeader = (v: { monthLabel: string; dayOfMonth: number; daysInMonth: number }): string =>
  `📊 ${v.monthLabel} · день ${v.dayOfMonth} из ${v.daysInMonth}`;

function monthSummaryLines(view: MonthView): string[] {
  const lines = [monthHeader(view), ''];
  lines.push(
    view.balance.needsPrompt
      ? '🏦 На начало месяца: не задано — укажи в /balance'
      : `🏦 На начало месяца: ${whole(view.balance.starting)} ${CURRENCY}`,
  );
  if (view.goal > 0) {
    lines.push(`💰 Доход: ${outOf(view.income, view.goal)}`, progressBar(view.income, view.goal));
  } else {
    lines.push(`💰 Доход: ${whole(view.income)} ${CURRENCY} (цель не задана — /setgoal сумма)`);
  }
  lines.push(...expenseLines(summarizeRows(view.rows)));
  lines.push(`🏦 Сейчас: ${whole(view.balance.current)} ${CURRENCY}`);
  return lines;
}

export function formatMonthlyReport(view: MonthView): string {
  const lines = monthSummaryLines(view);
  const totals = summarizeRows(view.rows);

  lines.push('');
  if (view.rows.length === 0) {
    lines.push('Расходов за этот месяц пока нет.');
  } else {
    lines.push('Категории — потрачено из плана:', ...view.rows.map(formatBudgetRow));
  }

  if (view.incomeGoals.length > 0) {
    lines.push('', '🎯 Цели по доходам:');
    for (const g of view.incomeGoals) {
      lines.push(`${g.total >= g.goal ? '✅' : '➕'} ${g.name} — ${outOf(g.total, g.goal)}`);
    }
  }

  if (totals.totalPlan > 0) {
    lines.push('', planLeftLine(totals));
    lines.push('🟢 до 70% · 🟡 70–99% · 🔴 план исчерпан · ⚪ трат нет');
  }
  lines.push('План категории меняется в /categories (кнопка 🎯)');
  return lines.join('\n');
}

const MAX_NAMES_PER_LINE = 4;

function nameList(items: string[]): string {
  const hidden = items.length - MAX_NAMES_PER_LINE;
  const shown = items.slice(0, MAX_NAMES_PER_LINE).join(' · ');
  return hidden > 0 ? `${shown} · +${hidden}` : shown;
}

// The pinned message: the month at a glance, edited in place after every
// change instead of being requested with /report.
export function formatDashboard(view: MonthView, updatedAt: string): string {
  const totals = summarizeRows(view.rows);
  const lines = [monthHeader(view), ...expenseLines(totals)];
  lines.push(
    view.goal > 0
      ? `💰 Доход: ${outOf(view.income, view.goal)}`
      : `💰 Доход: ${whole(view.income)} ${CURRENCY}`,
  );
  lines.push(`🏦 Сейчас: ${whole(view.balance.current)} ${CURRENCY}`);

  const named = (icon: string): string[] =>
    view.rows
      .filter((r) => statusIcon(r) === icon)
      .map((r) => `${r.name} ${Math.round(percentOf(r) ?? 0)}%`);
  const red = named('🔴');
  const yellow = named('🟡');
  if (red.length > 0) {
    lines.push(`🔴 ${nameList(red)}`);
  }
  if (yellow.length > 0) {
    lines.push(`🟡 ${nameList(yellow)}`);
  }
  if (totals.totalPlan > 0) {
    if (red.length === 0 && yellow.length === 0) {
      lines.push('🟢 Все категории в пределах плана');
    }
    lines.push(planLeftLine(totals));
  }
  lines.push(`Обновлено ${updatedAt} · подробно: /report`);
  return lines.join('\n');
}

const MAX_STATUS_LINES = 6;

// Appended to a saved entry's confirmation: where its categories now stand.
export function formatCategoryStatusLines(rows: BudgetRow[], names: (string | null)[]): string[] {
  const wanted = new Set(names.filter((n): n is string => Boolean(n)).map(key));
  return rows
    .filter((r) => wanted.has(key(r.name)))
    .slice(0, MAX_STATUS_LINES)
    .map(formatBudgetRow);
}

// --- threshold alerts -------------------------------------------------------

export type AlertLevel = 0 | 70 | 100;

export function alertLevel(row: BudgetRow): AlertLevel {
  const percent = percentOf(row);
  if (percent === null || percent < 70) {
    return 0;
  }
  return percent >= 99.5 ? 100 : 70;
}

export interface AlertDecision {
  alerts: BudgetRow[];
  levels: Record<string, number>; // what to remember, by lower-cased name
}

// A category is announced once per level. The remembered level follows the
// category back down (goal raised, entry deleted), so crossing the line
// again later is announced again.
export function decideAlerts(rows: BudgetRow[], announced: Record<string, number>): AlertDecision {
  const alerts: BudgetRow[] = [];
  const levels: Record<string, number> = {};
  for (const row of rows) {
    const level = alertLevel(row);
    if (level > (announced[key(row.name)] ?? 0)) {
      alerts.push(row);
    }
    if (level > 0) {
      levels[key(row.name)] = level;
    }
  }
  return { alerts, levels };
}

export function formatAlert(row: BudgetRow): string {
  const plan = row.plan ?? 0;
  if (alertLevel(row) === 70) {
    return `🟡 ${row.name}: потрачено ${Math.round(percentOf(row) ?? 0)}% плана (${whole(row.spent)} из ${whole(plan)} ${CURRENCY})`;
  }
  const over = Math.round(row.spent - plan);
  return over > 0
    ? `🔴 ${row.name}: план превышен на ${whole(over)} ${CURRENCY} (${whole(row.spent)} из ${whole(plan)} ${CURRENCY})`
    : `🔴 ${row.name}: план исчерпан (${whole(row.spent)} из ${whole(plan)} ${CURRENCY})`;
}

// --- weekly digest and AI-agent answers -------------------------------------

function dayAndMonth(date: Date, timeZone: string): { day: string; month: string } {
  const parts = new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric',
    month: 'long',
    timeZone,
  }).formatToParts(date);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return { day: get('day'), month: get('month') };
}

// "7–13 декабря", or "30 ноября – 6 декабря" across a month boundary.
// `weekEnd` is exclusive (the next Monday 00:00).
export function formatWeekLabel(
  weekStart: string,
  weekEnd: string,
  timeZone: string = APP_TIME_ZONE,
): string {
  const first = dayAndMonth(new Date(weekStart), timeZone);
  const last = dayAndMonth(new Date(new Date(weekEnd).getTime() - 1), timeZone);
  return first.month === last.month
    ? `${first.day}–${last.day} ${last.month}`
    : `${first.day} ${first.month} – ${last.day} ${last.month}`;
}

export interface WeekView {
  weekStart: string;
  weekEnd: string;
  income: number;
  totalExpenses: number;
  expensesByCategory: { name: string; total: number }[];
}

function weekTotals(week: Pick<WeekView, 'income' | 'totalExpenses'>): string[] {
  const balance = week.income - week.totalExpenses;
  return [
    `💰 Доход: ${whole(week.income)} ${CURRENCY}`,
    `💸 Расходы: ${whole(week.totalExpenses)} ${CURRENCY}`,
    balance >= 0
      ? `🟢 Доходов больше расходов на ${whole(balance)} ${CURRENCY}`
      : `🔴 Расходов больше доходов на ${whole(-balance)} ${CURRENCY}`,
  ];
}

// `month` is absent if it couldn't be built -- the weekly numbers still go out.
export function formatWeeklyReport(week: WeekView, month?: MonthView): string {
  const lines = [
    `🗓 Итоги недели · ${formatWeekLabel(week.weekStart, week.weekEnd)}`,
    '',
    ...weekTotals(week),
    '',
  ];

  if (week.expensesByCategory.length === 0) {
    lines.push('На этой неделе расходов не было.');
  } else {
    const monthRows = new Map((month?.rows ?? []).map((r) => [key(r.name), r]));
    lines.push(month ? 'За неделю → за месяц из плана:' : 'Расходы за неделю:');
    for (const c of [...week.expensesByCategory].sort((a, b) => b.total - a.total)) {
      const weekly = `${c.name} — ${whole(c.total)} ${CURRENCY}`;
      const row = monthRows.get(key(c.name));
      if (!row) {
        lines.push(`➖ ${weekly}`);
      } else if (row.plan === null || row.plan <= 0) {
        lines.push(`${statusIcon(row)} ${weekly} → ${whole(row.spent)} ${CURRENCY} · без плана`);
      } else {
        lines.push(`${statusIcon(row)} ${weekly} → ${outOf(row.spent, row.plan)}`);
      }
    }
  }

  if (month) {
    const totals = summarizeRows(month.rows);
    lines.push('', monthHeader(month), ...expenseLines(totals));
    if (totals.totalPlan > 0) {
      lines.push(planLeftLine(totals));
    }
    lines.push(`🏦 Сейчас: ${whole(month.balance.current)} ${CURRENCY}`);
  }
  return lines.join('\n');
}

export function formatMonthAnswer(view: MonthView, categoryName: string | null): string {
  if (categoryName) {
    const row = view.rows.find((r) => key(r.name) === key(categoryName));
    if (!row) {
      return `⚪ ${categoryName} — в этом месяце трат нет`;
    }
    const lines = [formatBudgetRow(row)];
    if (row.plan !== null && row.plan > row.spent) {
      lines.push(`Осталось по плану: ${whole(row.plan - row.spent)} ${CURRENCY}`);
    }
    return lines.join('\n');
  }

  const totals = summarizeRows(view.rows);
  const lines = monthSummaryLines(view);
  lines.push('');
  if (totals.totalPlan > 0) {
    lines.push(planLeftLine(totals));
  }
  lines.push('Подробно по категориям: /report');
  return lines.join('\n');
}

export function formatWeekAnswer(week: WeekView, categoryName: string | null): string {
  if (categoryName) {
    const match = week.expensesByCategory.find((c) => key(c.name) === key(categoryName));
    return match
      ? `➖ ${match.name} за эту неделю: ${whole(match.total)} ${CURRENCY}`
      : `⚪ ${categoryName} — на этой неделе трат нет`;
  }
  return ['🗓 Эта неделя', ...weekTotals(week)].join('\n');
}

import { APP_TIME_ZONE } from '../integrations/month-key.js';

// Pure rendering of the monthly /report: one line per category with what was
// spent out of its plan, a traffic-light status, and two progress bars on
// top. Kept free of Telegram/DB calls so the layout is unit-tested directly.
// Plain text on purpose (no parse mode, no monospace): aligned columns need a
// code block, and a 40-character row wraps on a phone.

export interface BudgetRow {
  name: string;
  spent: number;
  plan: number | null; // null = no planned budget known for this category
  runRate: number | null; // month projection, only for everyday categories
}

export interface BudgetRowInput {
  expenseCategoryNames: string[];
  spentByCategory: { name: string; total: number }[];
  plannedBudgets: Map<string, number>; // keyed by lower-cased category name
  runRateFor: (name: string, spent: number) => number | null;
}

const key = (name: string): string => name.trim().toLowerCase();

// Every category that has spending or a plan -- so a budgeted category with
// nothing spent yet is still visible instead of silently missing.
export function buildBudgetRows(input: BudgetRowInput): BudgetRow[] {
  const spent = new Map(input.spentByCategory.map((c) => [key(c.name), c]));
  const names = new Map<string, string>();
  for (const name of input.expenseCategoryNames) {
    names.set(key(name), name);
  }
  for (const c of input.spentByCategory) {
    if (!names.has(key(c.name))) {
      names.set(key(c.name), c.name);
    }
  }

  const rows: BudgetRow[] = [];
  for (const [k, name] of names) {
    const total = spent.get(k)?.total ?? 0;
    const plan = input.plannedBudgets.get(k) ?? null;
    if (total <= 0 && !(plan !== null && plan > 0)) {
      continue;
    }
    rows.push({ name, spent: total, plan, runRate: input.runRateFor(name, total) });
  }
  return sortBudgetRows(rows);
}

function percentOf(row: BudgetRow): number | null {
  return row.plan !== null && row.plan > 0 ? (row.spent / row.plan) * 100 : null;
}

// Worst first: over/at plan, then by share of plan used; unplanned spending
// counts as over plan; untouched budgets go last.
export function sortBudgetRows(rows: BudgetRow[]): BudgetRow[] {
  const rank = (r: BudgetRow): number => {
    if (r.spent <= 0) {
      return -1;
    }
    return percentOf(r) ?? Number.POSITIVE_INFINITY;
  };
  return [...rows].sort(
    (a, b) => rank(b) - rank(a) || b.spent - a.spent || a.name.localeCompare(b.name, 'ru'),
  );
}

export function statusIcon(row: BudgetRow): string {
  if (row.spent <= 0) {
    return '⚪';
  }
  const percent = percentOf(row);
  if (percent === null || percent >= 99.5) {
    return '🔴';
  }
  return percent >= 70 ? '🟡' : '🟢';
}

const BAR_SEGMENTS = 10;

export function progressBar(part: number, whole: number): string {
  const ratio = whole > 0 ? Math.min(Math.max(part / whole, 0), 1) : 0;
  let filled = Math.round(ratio * BAR_SEGMENTS);
  if (filled === 0 && ratio > 0) {
    filled = 1;
  }
  return '▰'.repeat(filled) + '▱'.repeat(BAR_SEGMENTS - filled);
}

const euros = (amount: number): string => String(Math.round(amount));

export function formatBudgetRow(row: BudgetRow): string {
  const icon = statusIcon(row);
  const percent = percentOf(row);
  if (percent === null) {
    return `${icon} ${row.name} — ${euros(row.spent)} € · без плана`;
  }
  let line = `${icon} ${row.name} — ${euros(row.spent)} из ${euros(row.plan ?? 0)} € · ${Math.round(percent)}%`;
  // Everyday categories: warn when the current pace would blow the plan.
  if (row.runRate !== null && row.plan !== null && row.spent < row.plan && row.runRate > row.plan) {
    line += ` · темп ~${euros(row.runRate)} €`;
  }
  return line;
}

export interface MonthlyReportView {
  monthLabel: string;
  dayOfMonth: number;
  daysInMonth: number;
  income: number;
  goal: number;
  rows: BudgetRow[];
}

function balanceLine(income: number, spent: number): string {
  const balance = income - spent;
  return balance >= 0
    ? `🟢 Остаток: ${euros(balance)} € (доход − расходы)`
    : `🔴 Перерасход: ${euros(-balance)} € (расходы больше дохода)`;
}

// Header + income/expense lines with their bars + balance: the top block
// shared by /report and the AI agent's "how is the month going" answer.
function monthSummaryLines(view: MonthlyReportView): string[] {
  const { totalSpent, totalPlan } = summarizeRows(view.rows);
  const lines = [`📊 ${view.monthLabel} · день ${view.dayOfMonth} из ${view.daysInMonth}`, ''];

  if (view.goal > 0) {
    const percent = Math.round((view.income / view.goal) * 100);
    lines.push(`💰 Доход: ${euros(view.income)} из ${euros(view.goal)} € · ${percent}%`);
    lines.push(progressBar(view.income, view.goal));
  } else {
    lines.push(`💰 Доход: ${euros(view.income)} € (цель не задана — /setgoal сумма)`);
  }

  if (totalPlan > 0) {
    const percent = Math.round((totalSpent / totalPlan) * 100);
    lines.push(`💸 Расходы: ${euros(totalSpent)} из ${euros(totalPlan)} € · ${percent}%`);
    lines.push(progressBar(totalSpent, totalPlan));
  } else {
    lines.push(`💸 Расходы: ${euros(totalSpent)} €`);
  }

  lines.push(balanceLine(view.income, totalSpent));
  return lines;
}

export function formatMonthlyReport(view: MonthlyReportView): string {
  const { totalSpent, totalPlan } = summarizeRows(view.rows);
  const lines = monthSummaryLines(view);

  lines.push('');
  if (view.rows.length === 0) {
    lines.push('Расходов за этот месяц пока нет.');
    return lines.join('\n');
  }

  lines.push('Категории — потрачено из плана:');
  for (const row of view.rows) {
    lines.push(formatBudgetRow(row));
  }

  lines.push('', `Осталось по плану до конца месяца: ${euros(totalPlan - totalSpent)} €`);
  lines.push('🟢 до 70% · 🟡 70–99% · 🔴 план исчерпан · ⚪ трат нет');
  return lines.join('\n');
}

// --- always-on visibility: dashboard, per-entry status, threshold alerts ----

export interface BudgetTotals {
  totalSpent: number;
  totalPlan: number;
}

// A category with no plan (or already over it) is planned at what it cost.
export function summarizeRows(rows: BudgetRow[]): BudgetTotals {
  return {
    totalSpent: rows.reduce((sum, r) => sum + r.spent, 0),
    totalPlan: rows.reduce((sum, r) => sum + Math.max(r.plan ?? 0, r.spent), 0),
  };
}

const MAX_NAMES_PER_LINE = 4;

function nameList(items: string[]): string {
  const shown = items.slice(0, MAX_NAMES_PER_LINE).join(' · ');
  const hidden = items.length - MAX_NAMES_PER_LINE;
  return hidden > 0 ? `${shown} · +${hidden}` : shown;
}

export interface DashboardView extends MonthlyReportView {
  updatedAt: string; // already formatted, e.g. "10.12 14:32"
}

// The pinned message at the top of each chat: the month at a glance, edited
// in place after every change instead of being requested with /report.
export function formatDashboard(view: DashboardView): string {
  const { totalSpent, totalPlan } = summarizeRows(view.rows);
  const lines = [`📊 ${view.monthLabel} · день ${view.dayOfMonth} из ${view.daysInMonth}`];

  if (totalPlan > 0) {
    lines.push(
      `💸 Расходы: ${euros(totalSpent)} из ${euros(totalPlan)} € · ${Math.round((totalSpent / totalPlan) * 100)}%`,
    );
    lines.push(progressBar(totalSpent, totalPlan));
  } else {
    lines.push(`💸 Расходы: ${euros(totalSpent)} €`);
  }

  lines.push(
    view.goal > 0
      ? `💰 Доход: ${euros(view.income)} из ${euros(view.goal)} € · ${Math.round((view.income / view.goal) * 100)}%`
      : `💰 Доход: ${euros(view.income)} €`,
  );

  const red = view.rows.filter((r) => statusIcon(r) === '🔴').map((r) => r.name);
  const yellow = view.rows
    .filter((r) => statusIcon(r) === '🟡')
    .map((r) => `${r.name} ${Math.round(percentOf(r) ?? 0)}%`);
  if (red.length > 0) {
    lines.push(`🔴 ${nameList(red)}`);
  }
  if (yellow.length > 0) {
    lines.push(`🟡 ${nameList(yellow)}`);
  }
  if (red.length === 0 && yellow.length === 0) {
    lines.push('🟢 Все категории в пределах плана');
  }

  lines.push(`Осталось по плану: ${euros(totalPlan - totalSpent)} €`);
  lines.push(`Обновлено ${view.updatedAt} · подробно: /report`);
  return lines.join('\n');
}

const MAX_STATUS_LINES = 6;

// Appended to the confirmation of a saved entry: where its category now
// stands, so every purchase shows how it moved the budget.
export function formatCategoryStatusLines(
  rows: BudgetRow[],
  categoryNames: (string | null)[],
): string[] {
  const wanted = new Set(categoryNames.filter((n): n is string => Boolean(n)).map(key));
  return rows
    .filter((r) => wanted.has(key(r.name)))
    .slice(0, MAX_STATUS_LINES)
    .map(formatBudgetRow);
}

export type AlertLevel = 0 | 70 | 100;

export function alertLevel(row: BudgetRow): AlertLevel {
  if (row.spent <= 0) {
    return 0;
  }
  const percent = percentOf(row);
  if (percent === null || percent >= 99.5) {
    return 100;
  }
  return percent >= 70 ? 70 : 0;
}

export interface BudgetAlert {
  name: string;
  level: 70 | 100;
  row: BudgetRow;
}

// A category alerts once per level per month: only when it reaches a level
// higher than the one already announced (stored by lower-cased name).
export function decideAlerts(rows: BudgetRow[], announced: Record<string, number>): BudgetAlert[] {
  const alerts: BudgetAlert[] = [];
  for (const row of rows) {
    const level = alertLevel(row);
    if (level !== 0 && level > (announced[key(row.name)] ?? 0)) {
      alerts.push({ name: row.name, level, row });
    }
  }
  return alerts;
}

export function alertKey(name: string): string {
  return key(name);
}

export interface PlanRaise {
  name: string;
  from: number;
  to: number;
}

// `raise` is the plan change the Sheet sync just made for this category (the
// plan is raised to actual spending once exceeded), so the alert can still
// say what the original plan was.
export function formatAlert(alert: BudgetAlert, raise?: PlanRaise): string {
  const { row } = alert;
  if (alert.level === 70) {
    return `🟡 ${row.name}: потрачено ${Math.round(percentOf(row) ?? 0)}% плана (${euros(row.spent)} из ${euros(row.plan ?? 0)} €)`;
  }
  if (raise && raise.to - raise.from >= 0.005) {
    const was = raise.from > 0 ? `план был ${euros(raise.from)} €` : 'плана не было';
    return `🔴 ${row.name}: план исчерпан — потрачено ${euros(row.spent)} €, ${was}. План поднят до ${euros(raise.to)} €.`;
  }
  return `🔴 ${row.name}: план исчерпан (${euros(row.spent)} из ${euros(row.plan ?? row.spent)} €)`;
}

// --- weekly digest and AI-agent answers, in the same visual language --------

function dayAndMonth(date: Date, timeZone: string): { day: string; month: string } {
  const parts = new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric',
    month: 'long',
    timeZone,
  }).formatToParts(date);
  return {
    day: parts.find((p) => p.type === 'day')?.value ?? '',
    month: parts.find((p) => p.type === 'month')?.value ?? '',
  };
}

// "7–13 декабря", or "30 ноября – 6 декабря" across a month boundary.
// `weekEnd` is exclusive (the next Monday 00:00), as the week range is stored.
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

export interface WeeklyReportView {
  weekStart: string;
  weekEnd: string;
  income: number;
  totalExpenses: number;
  expensesByCategory: { name: string; total: number }[];
  // The month so far; absent if it couldn't be built (the weekly numbers
  // must still go out).
  month?: { rows: BudgetRow[]; dayOfMonth: number; daysInMonth: number };
}

export function formatWeeklyReport(view: WeeklyReportView): string {
  const lines = [`🗓 Итоги недели · ${formatWeekLabel(view.weekStart, view.weekEnd)}`, ''];
  lines.push(`💰 Доход: ${euros(view.income)} €`);
  lines.push(`💸 Расходы: ${euros(view.totalExpenses)} €`);
  lines.push(balanceLine(view.income, view.totalExpenses));
  lines.push('');

  if (view.expensesByCategory.length === 0) {
    lines.push('На этой неделе расходов не было.');
  } else {
    const monthRows = new Map((view.month?.rows ?? []).map((r) => [key(r.name), r]));
    lines.push(view.month ? 'За неделю → за месяц из плана:' : 'Расходы за неделю:');
    const sorted = [...view.expensesByCategory].sort((a, b) => b.total - a.total);
    for (const category of sorted) {
      const monthRow = monthRows.get(key(category.name));
      if (!monthRow) {
        lines.push(`➖ ${category.name} — ${euros(category.total)} €`);
        continue;
      }
      const percent = percentOf(monthRow);
      const monthPart =
        percent === null
          ? `${euros(monthRow.spent)} € · без плана`
          : `${euros(monthRow.spent)} из ${euros(monthRow.plan ?? 0)} € · ${Math.round(percent)}%`;
      lines.push(
        `${statusIcon(monthRow)} ${category.name} — ${euros(category.total)} € → ${monthPart}`,
      );
    }
  }

  if (view.month) {
    const { totalSpent, totalPlan } = summarizeRows(view.month.rows);
    lines.push('', `📊 Месяц · день ${view.month.dayOfMonth} из ${view.month.daysInMonth}`);
    if (totalPlan > 0) {
      lines.push(
        `💸 Расходы: ${euros(totalSpent)} из ${euros(totalPlan)} € · ${Math.round((totalSpent / totalPlan) * 100)}%`,
      );
      lines.push(progressBar(totalSpent, totalPlan));
      lines.push(`Осталось по плану до конца месяца: ${euros(totalPlan - totalSpent)} €`);
    } else {
      lines.push(`💸 Расходы: ${euros(totalSpent)} €`);
    }
  }

  return lines.join('\n');
}

// AI-agent answer to "how much did I spend [on X] this month".
export function formatMonthAnswer(view: MonthlyReportView, categoryName: string | null): string {
  if (categoryName) {
    const match = view.rows.find((r) => key(r.name) === key(categoryName));
    if (!match) {
      return `⚪ ${categoryName} — в этом месяце трат нет`;
    }
    const lines = [formatBudgetRow(match)];
    if (match.plan !== null && match.plan > match.spent) {
      lines.push(`Осталось по плану: ${euros(match.plan - match.spent)} €`);
    }
    return lines.join('\n');
  }

  const { totalSpent, totalPlan } = summarizeRows(view.rows);
  const lines = monthSummaryLines(view);
  if (totalPlan > 0) {
    lines.push('', `Осталось по плану до конца месяца: ${euros(totalPlan - totalSpent)} €`);
  }
  lines.push('Подробно по категориям: /report');
  return lines.join('\n');
}

// AI-agent answer to "how much did I spend [on X] this week".
export function formatWeekAnswer(
  week: {
    income: number;
    totalExpenses: number;
    expensesByCategory: { name: string; total: number }[];
  },
  categoryName: string | null,
): string {
  if (categoryName) {
    const match = week.expensesByCategory.find((c) => key(c.name) === key(categoryName));
    return match
      ? `➖ ${match.name} за эту неделю: ${euros(match.total)} €`
      : `⚪ ${categoryName} — на этой неделе трат нет`;
  }
  return [
    '🗓 Эта неделя',
    `💰 Доход: ${euros(week.income)} €`,
    `💸 Расходы: ${euros(week.totalExpenses)} €`,
    balanceLine(week.income, week.totalExpenses),
  ].join('\n');
}

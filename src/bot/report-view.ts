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

export function formatMonthlyReport(view: MonthlyReportView): string {
  const totalSpent = view.rows.reduce((sum, r) => sum + r.spent, 0);
  // A category with no plan (or already over it) is planned at what it cost.
  const totalPlan = view.rows.reduce((sum, r) => sum + Math.max(r.plan ?? 0, r.spent), 0);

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

  const balance = view.income - totalSpent;
  lines.push(
    balance >= 0
      ? `🟢 Остаток: ${euros(balance)} € (доход − расходы)`
      : `🔴 Перерасход: ${euros(-balance)} € (расходы больше дохода)`,
  );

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

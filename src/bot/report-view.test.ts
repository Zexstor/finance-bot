import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBudgetRows,
  sortBudgetRows,
  statusIcon,
  progressBar,
  formatBudgetRow,
  formatMonthlyReport,
  type BudgetRow,
} from './report-view.js';

const row = (
  name: string,
  spent: number,
  plan: number | null,
  runRate: number | null = null,
): BudgetRow => ({
  name,
  spent,
  plan,
  runRate,
});

test('buildBudgetRows: a budgeted category with no spending is still listed', () => {
  const rows = buildBudgetRows({
    expenseCategoryNames: ['Подарки', 'Транспорт', 'Одежда'],
    spentByCategory: [{ name: 'Транспорт', total: 482 }],
    plannedBudgets: new Map([
      ['подарки', 80],
      ['транспорт', 580],
      ['одежда', 0],
    ]),
    runRateFor: () => null,
  });
  assert.deepEqual(
    rows.map((r) => [r.name, r.spent, r.plan]),
    [
      ['Транспорт', 482, 580],
      ['Подарки', 0, 80],
    ],
  );
});

test('buildBudgetRows: matches plan names case-insensitively and keeps unknown spending', () => {
  const rows = buildBudgetRows({
    expenseCategoryNames: ['Красота и Гигиена'],
    spentByCategory: [
      { name: 'Красота и Гигиена', total: 36 },
      { name: 'Без категории', total: 5 },
    ],
    plannedBudgets: new Map([['красота и гигиена', 120]]),
    runRateFor: () => null,
  });
  assert.equal(rows.find((r) => r.name === 'Красота и Гигиена')?.plan, 120);
  assert.equal(rows.find((r) => r.name === 'Без категории')?.plan, null);
});

test('sortBudgetRows: worst first, untouched budgets last', () => {
  const sorted = sortBudgetRows([
    row('Кафе', 122, 700),
    row('Подарки', 0, 80),
    row('Для дома', 201, 201),
    row('Без плана', 10, null),
    row('Транспорт', 482, 580),
  ]);
  assert.deepEqual(
    sorted.map((r) => r.name),
    ['Без плана', 'Для дома', 'Транспорт', 'Кафе', 'Подарки'],
  );
});

test('statusIcon: thresholds', () => {
  assert.equal(statusIcon(row('a', 0, 80)), '⚪');
  assert.equal(statusIcon(row('a', 69, 100)), '🟢');
  assert.equal(statusIcon(row('a', 70, 100)), '🟡');
  assert.equal(statusIcon(row('a', 99, 100)), '🟡');
  assert.equal(statusIcon(row('a', 100, 100)), '🔴');
  assert.equal(statusIcon(row('a', 150, 100)), '🔴');
  assert.equal(statusIcon(row('a', 5, null)), '🔴');
  assert.equal(statusIcon(row('a', 5, 0)), '🔴');
});

test('progressBar: always 10 segments, clamped, never empty once something is spent', () => {
  assert.equal(progressBar(0, 100), '▱▱▱▱▱▱▱▱▱▱');
  assert.equal(progressBar(1, 100), '▰▱▱▱▱▱▱▱▱▱');
  assert.equal(progressBar(56, 100), '▰▰▰▰▰▰▱▱▱▱');
  assert.equal(progressBar(250, 100), '▰▰▰▰▰▰▰▰▰▰');
  assert.equal(progressBar(50, 0), '▱▱▱▱▱▱▱▱▱▱');
});

test('formatBudgetRow: spent out of plan in whole euros', () => {
  assert.equal(formatBudgetRow(row('Транспорт', 482, 580)), '🟡 Транспорт — 482 из 580 € · 83%');
  assert.equal(formatBudgetRow(row('Для дома', 201.2, 201.2)), '🔴 Для дома — 201 из 201 € · 100%');
  assert.equal(formatBudgetRow(row('Подарки', 0, 80)), '⚪ Подарки — 0 из 80 € · 0%');
  assert.equal(
    formatBudgetRow(row('Без категории', 5.4, null)),
    '🔴 Без категории — 5 € · без плана',
  );
});

test('formatBudgetRow: pace warning only when the pace would exceed an unspent plan', () => {
  assert.equal(
    formatBudgetRow(row('Продукты и БХ', 305, 400, 915)),
    '🟡 Продукты и БХ — 305 из 400 € · 76% · темп ~915 €',
  );
  assert.equal(formatBudgetRow(row('Кафе', 122, 700, 366)), '🟢 Кафе — 122 из 700 € · 17%');
  assert.equal(formatBudgetRow(row('Кафе', 700, 700, 2100)), '🔴 Кафе — 700 из 700 € · 100%');
});

test('formatMonthlyReport: header, both bars, balance, rows and what is left', () => {
  const text = formatMonthlyReport({
    monthLabel: 'декабрь 2026 г.',
    dayOfMonth: 10,
    daysInMonth: 31,
    income: 550,
    goal: 3000,
    rows: [row('Для дома', 201, 201), row('Транспорт', 482, 580), row('Подарки', 0, 80)],
  });
  const lines = text.split('\n');
  assert.equal(lines[0], '📊 декабрь 2026 г. · день 10 из 31');
  assert.ok(lines.includes('💰 Доход: 550 из 3000 € · 18%'));
  assert.ok(lines.includes('💸 Расходы: 683 из 861 € · 79%'));
  assert.ok(lines.includes('🔴 Перерасход: 133 € (расходы больше дохода)'));
  assert.ok(lines.includes('🟡 Транспорт — 482 из 580 € · 83%'));
  assert.ok(lines.includes('Осталось по плану до конца месяца: 178 €'));
});

test('formatMonthlyReport: no goal and no spending', () => {
  const text = formatMonthlyReport({
    monthLabel: 'январь 2027 г.',
    dayOfMonth: 1,
    daysInMonth: 31,
    income: 0,
    goal: 0,
    rows: [],
  });
  assert.ok(text.includes('цель не задана'));
  assert.ok(text.includes('Расходов за этот месяц пока нет.'));
});

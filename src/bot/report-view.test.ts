import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBudgetRows,
  sortBudgetRows,
  statusIcon,
  progressBar,
  formatBudgetRow,
  formatMonthlyReport,
  formatDashboard,
  formatCategoryStatusLines,
  alertLevel,
  decideAlerts,
  formatAlert,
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

test('formatDashboard: month at a glance with red and yellow categories', () => {
  const text = formatDashboard({
    monthLabel: 'декабрь 2026 г.',
    dayOfMonth: 10,
    daysInMonth: 31,
    income: 550,
    goal: 2856,
    updatedAt: '10.12 14:32',
    rows: [
      row('Для дома', 201, 201),
      row('Аптека', 107, 107),
      row('Одежда', 58, 58),
      row('Связь', 29, 29),
      row('Лизе и Паше', 200, 200),
      row('Транспорт', 482, 580),
      row('Кафе', 122, 700),
    ],
  });
  assert.deepEqual(text.split('\n'), [
    '📊 декабрь 2026 г. · день 10 из 31',
    '💸 Расходы: 1199 из 1875 € · 64%',
    '▰▰▰▰▰▰▱▱▱▱',
    '💰 Доход: 550 из 2856 € · 19%',
    '🔴 Для дома · Аптека · Одежда · Связь · +1',
    '🟡 Транспорт 83%',
    'Осталось по плану: 676 €',
    'Обновлено 10.12 14:32 · подробно: /report',
  ]);
});

test('formatDashboard: all good and no income goal', () => {
  const text = formatDashboard({
    monthLabel: 'январь 2027 г.',
    dayOfMonth: 2,
    daysInMonth: 31,
    income: 0,
    goal: 0,
    updatedAt: '02.01 09:00',
    rows: [row('Кафе', 20, 700)],
  });
  assert.ok(text.includes('🟢 Все категории в пределах плана'));
  assert.ok(text.includes('💰 Доход: 0 €'));
});

test('formatCategoryStatusLines: only the touched categories, case-insensitive, no duplicates', () => {
  const rows = [row('Кафе и рестораны', 147, 700), row('Транспорт', 482, 580)];
  assert.deepEqual(
    formatCategoryStatusLines(rows, ['кафе и рестораны', 'Кафе и рестораны', null, 'Нет такой']),
    ['🟢 Кафе и рестораны — 147 из 700 € · 21%'],
  );
  assert.deepEqual(formatCategoryStatusLines(rows, []), []);
});

test('alertLevel: 0 below 70%, 70 from 70%, 100 when the plan is used up or missing', () => {
  assert.equal(alertLevel(row('a', 0, 100)), 0);
  assert.equal(alertLevel(row('a', 69, 100)), 0);
  assert.equal(alertLevel(row('a', 70, 100)), 70);
  assert.equal(alertLevel(row('a', 100, 100)), 100);
  assert.equal(alertLevel(row('a', 5, null)), 100);
});

test('decideAlerts: each level is announced once per category', () => {
  const rows = [row('Транспорт', 482, 580), row('Для дома', 201, 201), row('Кафе', 122, 700)];
  assert.deepEqual(
    decideAlerts(rows, {}).map((a) => [a.name, a.level]),
    [
      ['Транспорт', 70],
      ['Для дома', 100],
    ],
  );
  // 70 already announced for transport, 100 for home: nothing new.
  assert.deepEqual(decideAlerts(rows, { транспорт: 70, 'для дома': 100 }), []);
  // Home had only its 70 announced: the 100 still fires.
  assert.deepEqual(
    decideAlerts(rows, { транспорт: 70, 'для дома': 70 }).map((a) => [a.name, a.level]),
    [['Для дома', 100]],
  );
});

test('formatAlert: 70% warning, plan used up, and plan raised from the original', () => {
  const [transport] = decideAlerts([row('Транспорт', 482, 580)], {});
  assert.equal(formatAlert(transport), '🟡 Транспорт: потрачено 83% плана (482 из 580 €)');

  const [home] = decideAlerts([row('Для дома', 201, 201)], {});
  assert.equal(formatAlert(home), '🔴 Для дома: план исчерпан (201 из 201 €)');
  assert.equal(
    formatAlert(home, { name: 'Для дома', from: 100, to: 201 }),
    '🔴 Для дома: план исчерпан — потрачено 201 €, план был 100 €. План поднят до 201 €.',
  );

  const [clothes] = decideAlerts([row('Одежда', 58, 58)], {});
  assert.equal(
    formatAlert(clothes, { name: 'Одежда', from: 0, to: 58 }),
    '🔴 Одежда: план исчерпан — потрачено 58 €, плана не было. План поднят до 58 €.',
  );
});

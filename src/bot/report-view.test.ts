import { test } from 'node:test';
import assert from 'node:assert/strict';
import { whole } from './money.js';
import {
  buildBudgetRows,
  sortBudgetRows,
  statusIcon,
  progressBar,
  formatBudgetRow,
  formatMonthlyReport,
  formatDashboard,
  formatCategoryStatusLines,
  decideAlerts,
  formatAlert,
  formatWeekLabel,
  formatWeeklyReport,
  formatMonthAnswer,
  formatWeekAnswer,
  type BudgetRow,
  type MonthView,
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

const view = (over: Partial<MonthView> = {}): MonthView => ({
  monthLabel: 'декабрь 2026 г.',
  dayOfMonth: 16,
  daysInMonth: 31,
  income: 1200,
  goal: 2000,
  rows: [
    row('Транспорт', 107, 80),
    row('Продукты и БХ', 240, 300),
    row('Кафе', 45, 100),
    row('Подарки', 0, 50),
  ],
  incomeGoals: [{ name: 'Зарплата', total: 1200, goal: 1500 }],
  balance: { starting: 500, current: 1308, needsPrompt: false },
  ...over,
});

test('whole: groups thousands and keeps the sign', () => {
  assert.equal(whole(614650.4), '614 650');
  assert.equal(whole(999), '999');
  assert.equal(whole(-1200), '−1 200');
  assert.equal(whole(-0.3), '0');
});

test('buildBudgetRows: budgeted categories show with no spending; plans are never raised', () => {
  const rows = buildBudgetRows({
    categories: [
      { name: 'Подарки', plan: 50 },
      { name: 'Транспорт', plan: 80 },
      { name: 'Одежда', plan: null },
    ],
    spentByCategory: [
      { name: 'Транспорт', total: 107 },
      { name: 'Без категории', total: 5 },
    ],
    projectMonth: (spent) => spent * 2,
  });
  assert.deepEqual(rows, [
    row('Транспорт', 107, 80),
    row('Без категории', 5, null),
    row('Подарки', 0, 50),
  ]);
});

test('buildBudgetRows: only everyday categories get a projection', () => {
  const rows = buildBudgetRows({
    categories: [
      { name: 'Продукты и БХ', plan: 300 },
      { name: 'Транспорт', plan: 80 },
    ],
    spentByCategory: [
      { name: 'Продукты и БХ', total: 100 },
      { name: 'Транспорт', total: 10 },
    ],
    projectMonth: () => 500,
  });
  assert.equal(rows.find((r) => r.name === 'Продукты и БХ')?.runRate, 500);
  assert.equal(rows.find((r) => r.name === 'Транспорт')?.runRate, null);
});

test('sortBudgetRows: most overspent first, then no plan, untouched last', () => {
  const names = sortBudgetRows([
    row('a', 0, 50),
    row('b', 900, null),
    row('c', 45, 100),
    row('d', 107, 80),
  ]).map((r) => r.name);
  assert.deepEqual(names, ['d', 'c', 'b', 'a']);
});

test('statusIcon: thresholds; spending without a plan is neutral, not red', () => {
  assert.equal(statusIcon(row('a', 0, 80)), '⚪');
  assert.equal(statusIcon(row('a', 69, 100)), '🟢');
  assert.equal(statusIcon(row('a', 70, 100)), '🟡');
  assert.equal(statusIcon(row('a', 100, 100)), '🔴');
  assert.equal(statusIcon(row('a', 5, null)), '▫️');
});

test('progressBar: ten segments, clamped', () => {
  assert.equal(progressBar(0, 100), '▱▱▱▱▱▱▱▱▱▱');
  assert.equal(progressBar(1, 100), '▰▱▱▱▱▱▱▱▱▱');
  assert.equal(progressBar(250, 100), '▰▰▰▰▰▰▰▰▰▰');
});

test('formatBudgetRow: real overspend, pace warning, no plan', () => {
  assert.equal(formatBudgetRow(row('Транспорт', 107, 80)), '🔴 Транспорт — 107 из 80 € · 134%');
  assert.equal(
    formatBudgetRow(row('Продукты', 240, 300, 450)),
    '🟡 Продукты — 240 из 300 € · 80% · темп ~450 €',
  );
  assert.equal(formatBudgetRow(row('Одежда', 5000, null)), '▫️ Одежда — 5 000 € · без плана');
});

test('formatMonthlyReport: full layout', () => {
  assert.deepEqual(formatMonthlyReport(view()).split('\n'), [
    '📊 декабрь 2026 г. · день 16 из 31',
    '',
    '🏦 На начало месяца: 500 €',
    '💰 Доход: 1 200 из 2 000 € · 60%',
    '▰▰▰▰▰▰▱▱▱▱',
    '💸 Расходы: 392 из 530 € · 74%',
    '▰▰▰▰▰▰▰▱▱▱',
    '🏦 Сейчас: 1 308 €',
    '',
    'Категории — потрачено из плана:',
    '🔴 Транспорт — 107 из 80 € · 134%',
    '🟡 Продукты и БХ — 240 из 300 € · 80%',
    '🟢 Кафе — 45 из 100 € · 45%',
    '⚪ Подарки — 0 из 50 € · 0%',
    '',
    '🎯 Цели по доходам:',
    '➕ Зарплата — 1 200 из 1 500 € · 80%',
    '',
    'Осталось по плану до конца месяца: 138 €',
    '🟢 до 70% · 🟡 70–99% · 🔴 план исчерпан · ⚪ трат нет',
    'План категории меняется в /categories (кнопка 🎯)',
  ]);
});

test('formatMonthlyReport: empty month, nothing set up yet', () => {
  const text = formatMonthlyReport(
    view({
      income: 0,
      goal: 0,
      rows: [],
      incomeGoals: [],
      balance: { starting: 0, current: 0, needsPrompt: true },
    }),
  );
  assert.ok(text.includes('На начало месяца: не задано — укажи в /balance'));
  assert.ok(text.includes('Расходов за этот месяц пока нет.'));
  assert.ok(!text.includes('🎯 Цели по доходам'));
});

test('formatDashboard: compact view, and a month over its plan', () => {
  assert.deepEqual(formatDashboard(view(), '16.12 14:32').split('\n'), [
    '📊 декабрь 2026 г. · день 16 из 31',
    '💸 Расходы: 392 из 530 € · 74%',
    '▰▰▰▰▰▰▰▱▱▱',
    '💰 Доход: 1 200 из 2 000 € · 60%',
    '🏦 Сейчас: 1 308 €',
    '🔴 Транспорт 134%',
    '🟡 Продукты и БХ 80%',
    'Осталось по плану до конца месяца: 138 €',
    'Обновлено 16.12 14:32 · подробно: /report',
  ]);
  assert.ok(
    formatDashboard(view({ rows: [row('Кафе', 130, 100)] }), 'x').includes(
      'План месяца превышен на 30 €',
    ),
  );
});

test('formatCategoryStatusLines: only touched categories, once', () => {
  assert.deepEqual(formatCategoryStatusLines(view().rows, ['кафе', 'Кафе', null, 'нет такой']), [
    '🟢 Кафе — 45 из 100 € · 45%',
  ]);
});

test('decideAlerts: once per level, again after dropping back, never without a plan', () => {
  const names = (rows: BudgetRow[], seen: Record<string, number>) =>
    decideAlerts(rows, seen).alerts.map((r) => r.name);
  const rows = [row('Транспорт', 107, 80), row('Кафе', 75, 100), row('Одежда', 999, null)];
  assert.deepEqual(names(rows, {}), ['Транспорт', 'Кафе']);

  const { levels } = decideAlerts(rows, {});
  assert.deepEqual(levels, { транспорт: 100, кафе: 70 });
  assert.deepEqual(names(rows, levels), []);
  assert.deepEqual(names([row('Кафе', 100, 100)], levels), ['Кафе']);

  // Plan raised to 200: forgotten, so reaching 70% of the new plan alerts.
  const lowered = decideAlerts([row('Кафе', 75, 200)], levels).levels;
  assert.deepEqual(lowered, {});
  assert.deepEqual(names([row('Кафе', 150, 200)], lowered), ['Кафе']);
});

test('formatAlert: near the limit, exactly used up, exceeded', () => {
  assert.equal(formatAlert(row('Кафе', 75, 100)), '🟡 Кафе: потрачено 75% плана (75 из 100 €)');
  assert.equal(formatAlert(row('Кафе', 100, 100)), '🔴 Кафе: план исчерпан (100 из 100 €)');
  assert.equal(
    formatAlert(row('Транспорт', 107, 80)),
    '🔴 Транспорт: план превышен на 27 € (107 из 80 €)',
  );
});

const week = {
  weekStart: '2026-12-06T23:00:00Z',
  weekEnd: '2026-12-13T23:00:00Z',
  income: 550,
  totalExpenses: 60,
  expensesByCategory: [
    { name: 'Кафе', total: 20 },
    { name: 'Транспорт', total: 40 },
  ],
};

test('formatWeekLabel: one month and across a boundary', () => {
  const tz = 'Europe/Podgorica';
  assert.equal(formatWeekLabel(week.weekStart, week.weekEnd, tz), '7–13 декабря');
  assert.equal(
    formatWeekLabel('2026-11-29T23:00:00Z', '2026-12-06T23:00:00Z', tz),
    '30 ноября – 6 декабря',
  );
});

test('formatWeeklyReport: week next to month, and without the month block', () => {
  const text = formatWeeklyReport(week, view());
  assert.ok(
    text.includes('🔴 Транспорт — 40 € → 107 из 80 € · 134%\n🟢 Кафе — 20 € → 45 из 100 € · 45%'),
  );
  assert.ok(text.includes('🟢 Доходов больше расходов на 490 €'));
  assert.ok(text.endsWith('🏦 Сейчас: 1 308 €'));

  const alone = formatWeeklyReport(week);
  assert.ok(alone.includes('Расходы за неделю:\n➖ Транспорт — 40 €'));
  assert.ok(!alone.includes('📊'));
});

test('agent answers: category, missing category, summaries', () => {
  assert.equal(
    formatMonthAnswer(view(), 'кафе'),
    '🟢 Кафе — 45 из 100 € · 45%\nОсталось по плану: 55 €',
  );
  assert.equal(formatMonthAnswer(view(), 'Транспорт'), '🔴 Транспорт — 107 из 80 € · 134%');
  assert.equal(formatMonthAnswer(view(), 'Одежда'), '⚪ Одежда — в этом месяце трат нет');
  assert.ok(formatMonthAnswer(view(), null).endsWith('Подробно по категориям: /report'));
  assert.equal(formatWeekAnswer(week, 'Кафе'), '➖ Кафе за эту неделю: 20 €');
  assert.ok(formatWeekAnswer(week, null).startsWith('🗓 Эта неделя\n💰 Доход: 550 €'));
});

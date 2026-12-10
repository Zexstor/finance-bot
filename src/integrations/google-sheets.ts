import { JWT } from 'google-auth-library';
import { GoogleSpreadsheet, GoogleSpreadsheetWorksheet } from 'google-spreadsheet';
import { env } from '../config/env.js';
import { getSheetIdForMonth } from '../db/monthly-sheets.js';
import { monthKey, currentMonthKey } from './month-key.js';
import {
  columnsFor,
  toSheetsSerial,
  buildTemplateRowValues,
  findAppendRow,
  plannedRaises,
  type TemplateRowInput,
  type TemplateColumns,
} from './sheet-row.js';

const SHEET_TITLE = 'Транзакции';
const SUMMARY_SHEET_TITLE = 'Сводка';
const FIRST_DATA_ROW = 4; // 0-indexed; matches where the template's own example rows start
const MAX_ROW = 999;
const DATE_FORMAT = { type: 'DATE' as const, pattern: 'DD.MM.YYYY' };

// Each calendar month is a separate spreadsheet now, so docs and worksheets
// are cached per spreadsheet id instead of as a single global.
let cachedJwt: JWT | null = null;
const docCache = new Map<string, GoogleSpreadsheet>();
const sheetCache = new Map<string, GoogleSpreadsheetWorksheet>(); // key: `${spreadsheetId}:${title}`

function isConfigured(): boolean {
  return Boolean(env.GOOGLE_SERVICE_ACCOUNT_EMAIL && env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY);
}

function getJwt(): JWT {
  if (!cachedJwt) {
    cachedJwt = new JWT({
      email: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      // .env stores the key with literal "\n" escapes; Google's SDK needs real newlines.
      key: env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY?.replace(/\\n/g, '\n'),
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });
  }
  return cachedJwt;
}

// Resolves which spreadsheet a given month writes to. Returns null when no
// sheet has been registered for that month -- the caller then skips the sync
// (the DB still has the data) rather than writing into the wrong month.
async function resolveSheetId(month: string): Promise<string | null> {
  return getSheetIdForMonth(month);
}

async function getDoc(spreadsheetId: string): Promise<GoogleSpreadsheet> {
  const cached = docCache.get(spreadsheetId);
  if (cached) {
    return cached;
  }

  const doc = new GoogleSpreadsheet(spreadsheetId, getJwt());
  await doc.loadInfo();
  docCache.set(spreadsheetId, doc);
  return doc;
}

async function getSheetByTitle(spreadsheetId: string, title: string): Promise<GoogleSpreadsheetWorksheet> {
  const cacheKey = `${spreadsheetId}:${title}`;
  const cached = sheetCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const doc = await getDoc(spreadsheetId);
  const sheet = doc.sheetsByTitle[title];
  if (!sheet) {
    throw new Error(`Sheet tab "${title}" not found in spreadsheet ${spreadsheetId}`);
  }

  sheetCache.set(cacheKey, sheet);
  return sheet;
}

function isCellEmpty(sheet: GoogleSpreadsheetWorksheet, row: number, col: number): boolean {
  const value = sheet.getCell(row, col).value;
  return value === null || value === '';
}

// A row counts as used if ANY of its four cells has data. The user's real
// template already has at least one row with data in amount/description but
// no date (manually entered, date left blank) -- checking the date column
// alone would have treated that row as free and overwritten their entry.
// New rows go after the last used row (see findAppendRow), never into a gap.
async function findAppendStartRow(
  sheet: GoogleSpreadsheetWorksheet,
  cols: TemplateColumns,
  count: number,
): Promise<number> {
  await sheet.loadCells({
    startRowIndex: FIRST_DATA_ROW,
    endRowIndex: MAX_ROW,
    startColumnIndex: cols.date,
    endColumnIndex: cols.category + 1,
  });

  const isRowUsed = (r: number): boolean =>
    [cols.date, cols.amount, cols.description, cols.category].some((c) => !isCellEmpty(sheet, r, c));

  const start = findAppendRow(isRowUsed, FIRST_DATA_ROW, MAX_ROW, count);
  if (start === null) {
    throw new Error('No room left after the last row in the budget template (sheet is full)');
  }
  return start;
}

export type RowWithDate = TemplateRowInput & { createdAt: string };

function writeRowCells(sheet: GoogleSpreadsheetWorksheet, targetRow: number, cols: TemplateColumns, row: RowWithDate): void {
  const values = buildTemplateRowValues(row);
  const dateCell = sheet.getCell(targetRow, cols.date);
  dateCell.value = toSheetsSerial(new Date(row.createdAt));
  dateCell.numberFormat = DATE_FORMAT;
  sheet.getCell(targetRow, cols.amount).value = values.amount;
  sheet.getCell(targetRow, cols.description).value = values.description;
  sheet.getCell(targetRow, cols.category).value = values.category;
}

export async function appendTransactionRow(row: RowWithDate): Promise<void> {
  return appendTransactionRows([row]);
}

// Writes every row grouped by (month, type): the month picks the spreadsheet,
// the type picks the column block. One scan-for-empty-row per block and one
// save per spreadsheet, instead of a round trip per item. A receipt with many
// line items awaited sequentially (needed to avoid the "multiple items race
// to the same empty row" bug) was slow enough to blow past Telegram's
// callback-query validity window, so the save stays batched.
export function appendTransactionRows(rows: RowWithDate[]): Promise<void> {
  return track(appendTransactionRowsUntracked(rows));
}

async function appendTransactionRowsUntracked(rows: RowWithDate[]): Promise<void> {
  if (!isConfigured() || rows.length === 0) {
    return;
  }

  const byMonth = new Map<string, RowWithDate[]>();
  for (const row of rows) {
    const month = monthKey(new Date(row.createdAt));
    const group = byMonth.get(month) ?? [];
    group.push(row);
    byMonth.set(month, group);
  }

  for (const [month, monthRows] of byMonth) {
    const spreadsheetId = await resolveSheetId(month);
    if (!spreadsheetId) {
      console.warn(
        `No Google Sheet registered for month ${month}; skipped ${monthRows.length} row(s) in the sheet (the database still has them).`,
      );
      continue;
    }

    try {
      const sheet = await getSheetByTitle(spreadsheetId, SHEET_TITLE);

      const byType = new Map<RowWithDate['type'], RowWithDate[]>();
      for (const row of monthRows) {
        const group = byType.get(row.type) ?? [];
        group.push(row);
        byType.set(row.type, group);
      }

      for (const [, group] of byType) {
        const cols = columnsFor(group[0].type);
        const startRow = await findAppendStartRow(sheet, cols, group.length);
        group.forEach((row, i) => writeRowCells(sheet, startRow + i, cols, row));
      }

      await sheet.saveUpdatedCells();
      await raisePlannedToActual(spreadsheetId);
    } catch (error) {
      // Don't log the raw error object: google-auth-library errors embed the
      // outgoing request, including the live Authorization bearer token.
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed to append rows to Google Sheet for ${month}:`, message);
    }
  }
}

// The template has no hidden transaction-id column, so a specific row can
// only be located by matching description + amount within its type block.
// Returns null (and touches nothing) unless the match is unique -- editing
// or clearing the wrong row of a shared family spreadsheet on a guess is
// worse than leaving one row stale.
async function findUniqueRow(
  sheet: GoogleSpreadsheetWorksheet,
  cols: TemplateColumns,
  description: string,
  amount: number,
): Promise<number | null> {
  // Loads the whole row (date..category), not just amount/description --
  // deleteTransactionFromSheet also clears the date and category cells of
  // the matched row, and google-spreadsheet throws "This cell has not been
  // loaded yet" for any cell outside whatever range was last loaded.
  await sheet.loadCells({
    startRowIndex: FIRST_DATA_ROW,
    endRowIndex: MAX_ROW,
    startColumnIndex: cols.date,
    endColumnIndex: cols.category + 1,
  });

  const normalizedTarget = description.trim().toLowerCase();
  const matches: number[] = [];

  for (let r = FIRST_DATA_ROW; r < MAX_ROW; r++) {
    const amountValue = sheet.getCell(r, cols.amount).value;
    const descValue = sheet.getCell(r, cols.description).value;

    if (
      typeof amountValue === 'number' &&
      Math.abs(amountValue - amount) < 0.005 &&
      typeof descValue === 'string' &&
      descValue.trim().toLowerCase() === normalizedTarget
    ) {
      matches.push(r);
    }
  }

  return matches.length === 1 ? matches[0] : null;
}

export interface SheetRowMatch {
  month: string; // which month's spreadsheet the row lives in
  type: RowWithDate['type'];
  amount: number;
  description: string;
}

export interface SheetRowEdits {
  amount?: number;
  description?: string;
  categoryName?: string;
}

export function updateTransactionInSheet(match: SheetRowMatch, edits: SheetRowEdits): Promise<void> {
  return track(updateTransactionInSheetUntracked(match, edits));
}

async function updateTransactionInSheetUntracked(match: SheetRowMatch, edits: SheetRowEdits): Promise<void> {
  if (!isConfigured()) {
    return;
  }

  const spreadsheetId = await resolveSheetId(match.month);
  if (!spreadsheetId) {
    console.warn(`updateTransactionInSheet: no sheet registered for month ${match.month}; skipped.`);
    return;
  }

  try {
    const sheet = await getSheetByTitle(spreadsheetId, SHEET_TITLE);
    const cols = columnsFor(match.type);
    const row = await findUniqueRow(sheet, cols, match.description, match.amount);

    if (row === null) {
      console.error('updateTransactionInSheet: could not uniquely locate the row (not found or ambiguous)');
      return;
    }

    if (edits.amount !== undefined) {
      sheet.getCell(row, cols.amount).value = edits.amount;
    }
    if (edits.description !== undefined) {
      sheet.getCell(row, cols.description).value = edits.description;
    }
    if (edits.categoryName !== undefined) {
      sheet.getCell(row, cols.category).value = edits.categoryName;
    }

    await sheet.saveUpdatedCells();
    await raisePlannedToActual(spreadsheetId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Failed to update row in Google Sheet:', message);
  }
}

// The "Сводка" tab's expense block (template layout: name in column B,
// "Предполагаемые"/planned budget in column D) is where the user manually
// sets a fixed monthly budget per category -- used as the forecast for
// categories that don't scale linearly with days elapsed (rent-like
// categories such as "Подарки" or "Инвестиции"), instead of a computed
// run-rate. Scanned over a wide row range rather than a hardcoded row list
// so adding/removing a category row in the template doesn't silently break
// this; non-numeric/non-string junk rows (section headers, totals) are
// filtered out by the type checks below, and anything that doesn't match a
// real category name is simply never looked up.
const SUMMARY_SCAN_START_ROW = 20;
const SUMMARY_SCAN_END_ROW = 100;
const SUMMARY_NAME_COL = 1;
const SUMMARY_PLANNED_COL = 3;
const SUMMARY_ACTUAL_COL = 4;

export async function getPlannedCategoryBudgets(month: string = currentMonthKey()): Promise<Map<string, number>> {
  const budgets = new Map<string, number>();

  if (!isConfigured()) {
    return budgets;
  }

  const spreadsheetId = await resolveSheetId(month);
  if (!spreadsheetId) {
    console.warn(`getPlannedCategoryBudgets: no sheet registered for month ${month}; returning empty budgets.`);
    return budgets;
  }

  try {
    const sheet = await getSheetByTitle(spreadsheetId, SUMMARY_SHEET_TITLE);
    await sheet.loadCells({
      startRowIndex: SUMMARY_SCAN_START_ROW,
      endRowIndex: SUMMARY_SCAN_END_ROW,
      startColumnIndex: SUMMARY_NAME_COL,
      endColumnIndex: SUMMARY_PLANNED_COL + 1,
    });

    for (let r = SUMMARY_SCAN_START_ROW; r < SUMMARY_SCAN_END_ROW; r++) {
      const name = sheet.getCell(r, SUMMARY_NAME_COL).value;
      const planned = sheet.getCell(r, SUMMARY_PLANNED_COL).value;
      if (typeof name === 'string' && name.trim() && typeof planned === 'number') {
        // Normalized key: matched case-insensitively by the caller, since
        // category names aren't guaranteed to match the Sheet's casing
        // exactly (e.g. DB "Красота и Гигиена" vs Sheet "Красота и гигиена").
        budgets.set(name.trim().toLowerCase(), planned);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Failed to read planned category budgets from Google Sheet:', message);
  }

  return budgets;
}

export interface PlanRaiseRecord {
  name: string;
  from: number;
  to: number;
}

// Plan raises made since the last take, so the budget alerts can still tell
// the user what the plan was before it was raised to actual spending.
const recentPlanRaises: PlanRaiseRecord[] = [];

export function takePlanRaises(): PlanRaiseRecord[] {
  return recentPlanRaises.splice(0, recentPlanRaises.length);
}

// Several callers fire Sheet writes without awaiting them (the reply to the
// user shouldn't wait for Google). Anything that needs the Sheet to be up to
// date first -- the pinned dashboard, the alerts -- awaits this instead.
const pendingWrites = new Set<Promise<unknown>>();

function track<T>(write: Promise<T>): Promise<T> {
  pendingWrites.add(write);
  void write.finally(() => pendingWrites.delete(write)).catch(() => undefined);
  return write;
}

export async function sheetWritesSettled(): Promise<void> {
  while (pendingWrites.size > 0) {
    await Promise.allSettled([...pendingWrites]);
  }
}

// When a category's spending passes its planned budget, the plan in the
// month's Summary tab is raised to the actual amount, so the planned total
// shows what the month is really going to cost (the user's explicit choice
// over keeping the original plan). Runs after every write that can increase
// a category's total. Best-effort: a failure only logs.
async function raisePlannedToActual(spreadsheetId: string): Promise<void> {
  try {
    const sheet = await getSheetByTitle(spreadsheetId, SUMMARY_SHEET_TITLE);
    // A fresh load, so the "actual" formulas reflect the row just written.
    await sheet.loadCells({
      startRowIndex: SUMMARY_SCAN_START_ROW,
      endRowIndex: SUMMARY_SCAN_END_ROW,
      startColumnIndex: SUMMARY_NAME_COL,
      endColumnIndex: SUMMARY_ACTUAL_COL + 1,
    });

    const rows = [];
    const names = new Map<number, string>();
    for (let r = SUMMARY_SCAN_START_ROW; r < SUMMARY_SCAN_END_ROW; r++) {
      const name = sheet.getCell(r, SUMMARY_NAME_COL).value;
      if (typeof name !== 'string' || !name.trim()) {
        continue;
      }
      const plannedCell = sheet.getCell(r, SUMMARY_PLANNED_COL);
      rows.push({
        row: r,
        planned: plannedCell.value,
        plannedIsFormula: Boolean(plannedCell.formula),
        actual: sheet.getCell(r, SUMMARY_ACTUAL_COL).value,
      });
      names.set(r, name.trim());
    }

    const raises = plannedRaises(rows);
    if (raises.length === 0) {
      return;
    }
    const applied: PlanRaiseRecord[] = [];
    for (const { row, value } of raises) {
      const cell = sheet.getCell(row, SUMMARY_PLANNED_COL);
      applied.push({ name: names.get(row) ?? '', from: Number(cell.value) || 0, to: value });
      cell.value = value;
    }
    await sheet.saveUpdatedCells();
    recentPlanRaises.push(...applied);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Failed to raise planned budgets in Google Sheet:', message);
  }
}

export function deleteTransactionFromSheet(match: SheetRowMatch): Promise<void> {
  return track(deleteTransactionFromSheetUntracked(match));
}

async function deleteTransactionFromSheetUntracked(match: SheetRowMatch): Promise<void> {
  if (!isConfigured()) {
    return;
  }

  const spreadsheetId = await resolveSheetId(match.month);
  if (!spreadsheetId) {
    console.warn(`deleteTransactionFromSheet: no sheet registered for month ${match.month}; skipped.`);
    return;
  }

  try {
    const sheet = await getSheetByTitle(spreadsheetId, SHEET_TITLE);
    const cols = columnsFor(match.type);
    const row = await findUniqueRow(sheet, cols, match.description, match.amount);

    if (row === null) {
      console.error('deleteTransactionFromSheet: could not uniquely locate the row (not found or ambiguous)');
      return;
    }

    for (const col of [cols.date, cols.amount, cols.description, cols.category]) {
      sheet.getCell(row, col).value = '';
    }

    await sheet.saveUpdatedCells();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Failed to clear row in Google Sheet:', message);
  }
}

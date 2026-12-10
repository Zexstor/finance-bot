import { Bot, InlineKeyboard, type Context } from 'grammy';
import { env } from '../config/env.js';
import { accessControl } from './access-control.js';
import { ensureUser } from '../db/users.js';
import { getCategories, addCategory, deleteCategory } from '../db/categories.js';
import { classifyTransactions } from '../ai/classify-transaction.js';
import { classifyReceipt, ReceiptTruncatedError } from '../ai/classify-receipt.js';
import { classifyAgentIntent } from '../ai/classify-agent-intent.js';
import { transcribeVoice } from '../ai/transcribe-voice.js';
import { downloadTelegramFile } from './download-telegram-file.js';
import { setPending, takePending } from './pending-clarifications.js';
import { setPendingCategoryType, takePendingCategoryType } from './pending-category-input.js';
import { setPendingReceipt, takePendingReceipt, hasPendingReceipt } from './pending-receipts.js';
import { setPendingBatch, takePendingBatch } from './pending-batch.js';
import { setPendingAgentAction, takePendingAgentAction } from './pending-agent-action.js';
import { uploadReceiptImage, deleteReceiptImage } from '../db/storage.js';
import { saveReceipt } from '../db/receipts.js';
import type { Category, TransactionType, TransactionSource } from '../types/db.js';
import {
  recordTransaction,
  listRecentTransactions,
  deleteLastTransaction,
  updateTransaction,
  deleteTransactionById,
  type TransactionListItem,
  type TransactionUpdate,
} from '../services/transactions.js';
import {
  getMonthlyReport,
  getMonthlyBalance,
  getWeeklyReport,
  setMonthlyGoal,
  type MonthlyReport,
} from '../services/report.js';
import { isSumMismatched } from '../ai/receipt-logic.js';
import { truncateForTelegram, formatBalanceLine } from './format.js';
import {
  appendTransactionRow,
  appendTransactionRows,
  updateTransactionInSheet,
  deleteTransactionFromSheet,
  type SheetRowMatch,
  type SheetRowEdits,
  type RowWithDate,
} from '../integrations/google-sheets.js';
import { monthKey, dateStringToInstant, APP_TIME_ZONE } from '../integrations/month-key.js';
import { locateRemovedRow } from '../integrations/sheet-row.js';
import { registerTransactionEditor } from './transaction-editor.js';
import { formatMonthlyReport, formatCategoryStatusLines, formatMonthAnswer, formatWeekAnswer } from './report-view.js';
import { initBudgetViews, scheduleBudgetRefresh } from './budget-views.js';
import { autoInvestReminder, autoInvestDeleteReminder } from './edit-logic.js';
import { calculateAutoInvestment, AUTO_INVEST_CATEGORY_NAME, AUTO_INVEST_NOTE } from '../services/auto-investment-logic.js';

export const bot = new Bot(env.TELEGRAM_BOT_TOKEN);

bot.catch((error) => {
  console.error('Unhandled bot error:', error);
});

// --- user-named transaction dates ------------------------------------------
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// The AI returns "YYYY-MM-DD" when the user named a date, else null. Anything
// not well-formed is ignored (falls back to "now").
function occurredAtFromDate(date: string | null): Date | undefined {
  return date && DATE_RE.test(date) ? dateStringToInstant(date) : undefined;
}

function createdAtIso(occurredAt?: Date): string {
  return (occurredAt ?? new Date()).toISOString();
}

// Confirmation suffix shown only when the user backdated the operation, so
// they can see the bot filed it under the date they meant.
function dateSuffix(occurredAt?: Date): string {
  if (!occurredAt) {
    return '';
  }
  const d = occurredAt.toLocaleDateString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: APP_TIME_ZONE,
  });
  return ` 📅 ${d}`;
}

bot.use(accessControl);

// Pinned dashboard + budget alerts (see budget-views.ts).
initBudgetViews(bot.api, env.ALLOWED_USER_IDS);

// /list editor (registered before the generic text and callback handlers so
// its typed-reply step and its buttons are seen first).
registerTransactionEditor(bot, { notifyOtherUsers });

bot.command('start', async (ctx) => {
  await ctx.reply('Привет! Бот учёта финансов запущен.');
});

bot.command('report', async (ctx) => {
  let report: MonthlyReport;

  try {
    report = await getMonthlyReport();
  } catch (error) {
    console.error('Failed to build report:', error);
    await ctx.reply('Не получилось построить отчёт, попробуй ещё раз.');
    return;
  }

  await replyText(
    ctx,
    formatMonthlyReport({
      monthLabel: report.monthLabel,
      dayOfMonth: report.dayOfMonth,
      daysInMonth: report.daysInMonth,
      income: report.income,
      goal: report.goal,
      rows: report.budgetRows,
    }),
  );
});

bot.command('setgoal', async (ctx) => {
  const amount = Number(ctx.match.trim().replace(',', '.'));

  if (!ctx.match.trim() || !Number.isFinite(amount) || amount <= 0) {
    await ctx.reply('Укажи сумму цели, например: /setgoal 2000');
    return;
  }

  try {
    await setMonthlyGoal(amount);
  } catch (error) {
    console.error('Failed to set monthly goal:', error);
    await ctx.reply('Не получилось сохранить цель, попробуй ещё раз.');
    return;
  }

  await ctx.reply(`✅ Цель на месяц: ${amount.toFixed(2)} €`);
});

bot.command('undo', async (ctx) => {
  if (!ctx.from) {
    return;
  }

  let removed;

  try {
    removed = await deleteLastTransaction();
  } catch (error) {
    console.error('Failed to undo last transaction:', error);
    await ctx.reply('Не получилось отменить, попробуй ещё раз.');
    return;
  }

  if (!removed) {
    await ctx.reply('Пока нечего отменять.');
    return;
  }

  // Same best-effort Sheet cleanup as an agent delete: without it the undone
  // row stayed in the Google Sheet and the Sheet's totals drifted from the
  // bot's. If the row can't be uniquely located this only logs.
  await deleteTransactionFromSheet(locateRemovedRow(removed));

  const icon = removed.type === 'income' ? '➕' : '➖';
  const label = removed.type === 'income' ? 'доход' : 'расход';
  const undoText = `↩️ Удалил последний ${label}: ${icon} ${removed.amount.toFixed(2)} € — ${removed.description || 'без заметки'} (${removed.authorName})`;
  await ctx.reply(undoText);
  void notifyOtherUsers(ctx, `👤 ${ctx.from.first_name}:\n${undoText}`);
});

bot.command('categories', async (ctx) => {
  let categories: Category[];

  try {
    categories = await getCategories();
  } catch (error) {
    console.error('Failed to load categories:', error);
    await ctx.reply('Не получилось получить категории, попробуй ещё раз.');
    return;
  }

  await ctx.reply('Категории. Нажми на категорию, чтобы удалить её, или добавь новую:', {
    reply_markup: buildCategoriesKeyboard(categories),
  });
});

bot.on('message:text', async (ctx) => {
  const text = ctx.message.text;

  if (text.startsWith('/')) {
    return;
  }

  const pendingCategoryType = takePendingCategoryType(ctx.from.id);

  if (pendingCategoryType) {
    const name = text.trim().slice(0, 40);

    if (!name) {
      await ctx.reply('Название не может быть пустым. Набери /categories и попробуй ещё раз.');
      return;
    }

    let result;
    try {
      result = await addCategory(name, pendingCategoryType);
    } catch (error) {
      console.error('Failed to add category:', error);
      await ctx.reply('Не получилось сохранить категорию, попробуй ещё раз.');
      return;
    }

    if (!result.ok) {
      await ctx.reply('Такая категория уже есть.');
      return;
    }

    const typeLabel = pendingCategoryType === 'income' ? 'доходная' : 'расходная';
    await ctx.reply(`✅ Добавлена ${typeLabel} категория «${result.category.name}».`);
    return;
  }

  await handleTransactionText(ctx, text, 'text');
});

bot.on('message:voice', async (ctx) => {
  let audioBuffer: Buffer;
  try {
    audioBuffer = await downloadTelegramFile(ctx, ctx.message.voice.file_id);
  } catch (error) {
    console.error('Failed to download voice message:', error);
    await ctx.reply('Не получилось скачать голосовое, попробуй ещё раз.');
    return;
  }

  let text: string;
  try {
    text = await transcribeVoice(audioBuffer);
  } catch (error) {
    console.error('Voice transcription failed:', error);
    await ctx.reply('Не получилось распознать голосовое, попробуй ещё раз.');
    return;
  }

  await ctx.reply(`🎤 Распознал: «${text}»`);
  await handleTransactionText(ctx, text, 'voice');
});

bot.on('message:photo', async (ctx) => {
  // A second photo arriving before the first one is confirmed/cancelled
  // used to silently overwrite the pending receipt -- the user would tap
  // "Сохранить" on what they thought was receipt #1, but actually save
  // receipt #2's data, with #1 lost entirely. Refuse instead.
  if (hasPendingReceipt(ctx.from.id)) {
    await ctx.reply(
      'У тебя уже есть неподтверждённый чек — сначала нажми «Сохранить» или «Отмена» на нём, потом присылай следующий.',
    );
    return;
  }

  try {
    await ensureUser(ctx.from.id, ctx.from.first_name);
  } catch (error) {
    console.error('Failed to ensure user:', error);
    await ctx.reply('Не получилось обработать сообщение, попробуй ещё раз.');
    return;
  }

  const photos = ctx.message.photo;
  const largestPhoto = photos[photos.length - 1];

  let imageBuffer: Buffer;
  try {
    imageBuffer = await downloadTelegramFile(ctx, largestPhoto.file_id);
  } catch (error) {
    console.error('Failed to download receipt photo:', error);
    await ctx.reply('Не получилось скачать фото, попробуй ещё раз.');
    return;
  }

  let categories: Category[];
  try {
    categories = await getCategories();
  } catch (error) {
    console.error('Failed to load categories:', error);
    await ctx.reply('Не получилось обработать чек, попробуй ещё раз.');
    return;
  }

  const expenseCategories = categories.filter((c) => c.type === 'expense');

  let parsed;
  try {
    parsed = await classifyReceipt(imageBuffer, expenseCategories);
  } catch (error) {
    console.error('Receipt classification failed:', error);
    if (error instanceof ReceiptTruncatedError) {
      await ctx.reply(
        'Чек оказался слишком сложным для распознавания — ответ ИИ не поместился в лимит. ' +
          'Попробуй переснять при хорошем освещении и без бликов, сфотографировать по частям, ' +
          'или ввести позиции текстом вручную.',
      );
    } else {
      await ctx.reply('Не получилось распознать чек, попробуй ещё раз.');
    }
    return;
  }

  if (parsed.items.length === 0) {
    await ctx.reply('Не похоже на чек — не нашёл ни одной позиции.');
    return;
  }

  const items = parsed.items.map((item) => {
    const matched = expenseCategories.find((c) => c.name === item.category);
    return {
      name: item.name,
      amount: item.amount,
      categoryId: matched?.id ?? null,
      categoryName: matched?.name ?? null,
    };
  });

  setPendingReceipt(ctx.from.id, {
    imageBuffer,
    storeName: parsed.store,
    totalAmount: parsed.total,
    items,
  });

  const itemsSum = items.reduce((sum, item) => sum + item.amount, 0);
  const lines = [`🧾 Чек: ${parsed.store ?? 'не определён'}`];
  if (parsed.total !== null) {
    lines.push(`Итого на чеке: ${parsed.total.toFixed(2)} €`);
  }
  lines.push('');
  for (const item of items) {
    lines.push(`➖ ${item.name} — ${item.amount.toFixed(2)} € — ${item.categoryName ?? 'Без категории'}`);
  }
  lines.push('', `Сумма позиций: ${itemsSum.toFixed(2)} €`);

  const sumMismatch = isSumMismatched(itemsSum, parsed.total);
  if (sumMismatch) {
    lines.push(
      '',
      '⚠️ Сумма позиций не совпадает с итогом чека — ИИ мог ошибиться при чтении фото. ' +
        'Проверь числа внимательно. Если что-то не так — жми «Отмена» и впиши операции текстом вручную.',
    );
  } else if (parsed.lowConfidence) {
    lines.push(
      '',
      '⚠️ ИИ дважды прочитал чек по-разному (хотя суммы совпали) — есть риск, что позиции ' +
        'перепутаны местами. Сверь каждую позицию с чеком перед тем как сохранять.',
    );
  }

  const keyboard = new InlineKeyboard().text('✅ Сохранить', 'receipt:confirm').row().text('❌ Отмена', 'receipt:cancel');

  await replyText(ctx, lines.join('\n'), { reply_markup: keyboard });
});

async function handleTransactionText(ctx: Context, text: string, source: TransactionSource): Promise<void> {
  if (!ctx.from) {
    return;
  }

  try {
    await ensureUser(ctx.from.id, ctx.from.first_name);
  } catch (error) {
    console.error('Failed to ensure user:', error);
    await ctx.reply('Не получилось обработать сообщение, попробуй ещё раз.');
    return;
  }

  let categories;
  try {
    categories = await getCategories();
  } catch (error) {
    console.error('Failed to load categories:', error);
    await ctx.reply('Не получилось обработать сообщение, попробуй ещё раз.');
    return;
  }

  let transactions;
  try {
    transactions = await classifyTransactions(text, categories);
  } catch (error) {
    console.error('AI classification failed:', error);
    await ctx.reply('Не получилось обработать сообщение, попробуй ещё раз.');
    return;
  }

  if (transactions.length === 0) {
    await handleAgentFallback(ctx, text, categories);
    return;
  }

  if (transactions.some((t) => t.currency !== 'EUR')) {
    await ctx.reply('Пиши суммы в евро, попробуй ещё раз.');
    return;
  }

  if (transactions.length === 1) {
    const result = transactions[0];
    const sameTypeCategories = categories.filter((c) => c.type === result.type);
    const matchedCategory = result.category
      ? sameTypeCategories.find((c) => c.name === result.category)
      : undefined;

    if (!matchedCategory) {
      setPending(ctx.from.id, {
        type: result.type,
        amount: result.amount,
        note: result.note,
        source,
        categories: sameTypeCategories.map((c) => ({ id: c.id, name: c.name })),
        date: result.date,
      });

      const keyboard = new InlineKeyboard();
      for (const category of sameTypeCategories) {
        keyboard.text(category.name, `cat:${category.id}`).row();
      }
      keyboard.text('Без категории', 'cat:none').row();
      keyboard.text('Отмена', 'cat:cancel');

      const label = result.type === 'income' ? 'Доход' : 'Расход';
      await ctx.reply(
        `Не уверен с категорией. ${label}: ${result.amount.toFixed(2)} € — ${result.note || 'без заметки'}. Выбери категорию:`,
        { reply_markup: keyboard },
      );
      return;
    }

    const occurredAt = occurredAtFromDate(result.date);

    try {
      await recordTransaction(ctx.from.id, result.type, result.amount, result.note, matchedCategory.id, source, occurredAt);
    } catch (error) {
      console.error('Failed to record transaction:', error);
      await ctx.reply('Не получилось сохранить, попробуй ещё раз.');
      return;
    }

    void appendTransactionRow({
      type: result.type,
      amount: result.amount,
      categoryName: matchedCategory.name,
      note: result.note,
      createdAt: createdAtIso(occurredAt),
    });

    const icon = result.type === 'income' ? '➕' : '➖';
    const label = result.type === 'income' ? 'Доход' : 'Расход';
    // Auto-invest (if any) must be recorded before the balance is computed,
    // otherwise "Остаток" shown in this same message doesn't yet reflect the
    // money the line right below it says was just moved to investments.
    const investSuffix =
      result.type === 'income' ? await autoInvestFromIncome(ctx, result.amount, categories, source, occurredAt) : '';
    const balanceSuffix = await getStatusSuffix(result.type === 'expense' ? [matchedCategory.name] : []);
    const confirmText = `${icon} ${label}: ${result.amount.toFixed(2)} € — ${matchedCategory.name} (${result.note || 'без заметки'})${dateSuffix(occurredAt)}${balanceSuffix}${investSuffix}`;
    await ctx.reply(confirmText);
    void notifyOtherUsers(ctx, `👤 ${ctx.from.first_name} записал:\n${confirmText}`);
    return;
  }

  const resolvedItems = transactions.map((t) => {
    const sameTypeCategories = categories.filter((c) => c.type === t.type);
    const matched = t.category ? sameTypeCategories.find((c) => c.name === t.category) : undefined;
    return {
      type: t.type,
      amount: t.amount,
      note: t.note,
      categoryId: matched?.id ?? null,
      categoryName: matched?.name ?? null,
      date: t.date,
    };
  });

  setPendingBatch(ctx.from.id, { items: resolvedItems, source });

  const lines = ['Нашёл несколько операций:'];
  for (const item of resolvedItems) {
    const icon = item.type === 'income' ? '➕' : '➖';
    const label = item.categoryName ?? 'Без категории';
    lines.push(`${icon} ${item.amount.toFixed(2)} € — ${label} (${item.note || 'без заметки'})`);
  }
  lines.push('', 'Сохранить всё?');

  const keyboard = new InlineKeyboard().text('✅ Сохранить всё', 'batch:confirm').row().text('❌ Отмена', 'batch:cancel');
  await replyText(ctx, lines.join('\n'), { reply_markup: keyboard });
}

const CANT_PARSE_MESSAGE = 'Не понял, это про деньги? Опиши операцию и сумму, например: кофе 3.5';

function formatTargetSummary(t: TransactionListItem): string {
  const icon = t.type === 'income' ? '➕' : '➖';
  return `${icon} ${t.amount.toFixed(2)} € — ${t.categoryName ?? 'без категории'} (${t.description || 'без заметки'})`;
}

// Runs when the text classifier found no transaction in the message at all.
// Rather than always answering "не понял", ask a second AI call whether this
// is actually a correction to a recent entry, a delete request, or a
// question about spending -- the kind of thing a real assistant, not just a
// parser, should be able to handle.
async function handleAgentFallback(ctx: Context, text: string, categories: Category[]): Promise<void> {
  if (!ctx.from) {
    return;
  }

  let recent: TransactionListItem[];
  try {
    recent = await listRecentTransactions(20);
  } catch (error) {
    console.error('Failed to load recent transactions for agent intent:', error);
    await ctx.reply(CANT_PARSE_MESSAGE);
    return;
  }

  let intent;
  try {
    intent = await classifyAgentIntent(text, categories, recent);
  } catch (error) {
    console.error('Agent intent classification failed:', error);
    await ctx.reply(CANT_PARSE_MESSAGE);
    return;
  }

  if (intent.intent === 'unclear') {
    await ctx.reply(CANT_PARSE_MESSAGE);
    return;
  }

  if (intent.intent === 'query') {
    const period = intent.queryPeriod ?? 'month';
    try {
      const answer =
        period === 'week'
          ? await getWeeklyReport().then((r) => formatWeekAnswer(r, intent.queryCategory))
          : await getMonthlyReport().then((r) =>
              formatMonthAnswer(
                {
                  monthLabel: r.monthLabel,
                  dayOfMonth: r.dayOfMonth,
                  daysInMonth: r.daysInMonth,
                  income: r.income,
                  goal: r.goal,
                  rows: r.budgetRows,
                },
                intent.queryCategory,
              ),
            );
      await replyText(ctx, answer);
    } catch (error) {
      console.error('Failed to answer agent query:', error);
      await ctx.reply('Не получилось посчитать, попробуй ещё раз.');
    }
    return;
  }

  // edit or delete: must refer to one of the transactions we actually
  // showed the AI, not something it invented.
  const target = recent.find((t) => t.id === intent.transactionId);
  if (!target) {
    await ctx.reply('Не понял, какую именно операцию ты имеешь в виду — посмотри /list и уточни.');
    return;
  }

  const original = {
    type: target.type,
    amount: target.amount,
    description: target.description,
    createdAt: target.created_at,
  };

  if (intent.intent === 'delete') {
    const summary = formatTargetSummary(target);
    setPendingAgentAction(ctx.from.id, {
      kind: 'delete',
      transactionId: target.id,
      patch: null,
      sheetEdits: null,
      summary,
      original,
    });
    const keyboard = new InlineKeyboard().text('✅ Удалить', 'agent:confirm').row().text('❌ Отмена', 'agent:cancel');
    await ctx.reply(`Удалить операцию?\n${summary}`, { reply_markup: keyboard });
    return;
  }

  // edit
  if (!intent.editField || intent.editValue === null) {
    await ctx.reply('Не понял, что именно исправить — уточни поле и новое значение.');
    return;
  }

  let patch: TransactionUpdate;
  let sheetEdits: SheetRowEdits;
  let changeDescription: string;

  if (intent.editField === 'category') {
    const sameTypeCategories = categories.filter((c) => c.type === target.type);
    const matched = sameTypeCategories.find((c) => c.name.toLowerCase() === intent.editValue?.toLowerCase());
    if (!matched) {
      await ctx.reply(`Не нашёл категорию «${intent.editValue}» среди доступных — посмотри /categories.`);
      return;
    }
    patch = { categoryId: matched.id };
    sheetEdits = { categoryName: matched.name };
    changeDescription = `категория → «${matched.name}»`;
  } else if (intent.editField === 'amount') {
    const newAmount = Number(intent.editValue.replace(',', '.'));
    if (!Number.isFinite(newAmount) || newAmount <= 0) {
      await ctx.reply('Не понял новую сумму.');
      return;
    }
    patch = { amount: newAmount };
    sheetEdits = { amount: newAmount };
    changeDescription = `сумма → ${newAmount.toFixed(2)} €`;
  } else {
    patch = { note: intent.editValue };
    sheetEdits = { description: intent.editValue };
    changeDescription = `заметка → «${intent.editValue}»`;
  }

  const summary = formatTargetSummary(target);
  setPendingAgentAction(ctx.from.id, {
    kind: 'edit',
    transactionId: target.id,
    patch,
    sheetEdits,
    summary: `${summary}\n${changeDescription}`,
    original,
  });

  const keyboard = new InlineKeyboard().text('✅ Исправить', 'agent:confirm').row().text('❌ Отмена', 'agent:cancel');
  await ctx.reply(`Исправить операцию?\n${summary}\n${changeDescription}`, { reply_markup: keyboard });
}

bot.on('callback_query:data', async (ctx) => {
  const data = ctx.callbackQuery.data;

  if (data === 'noop') {
    await ctx.answerCallbackQuery();
    return;
  }

  if (data.startsWith('delcat:')) {
    const id = Number(data.replace('delcat:', ''));

    let result;
    try {
      result = await deleteCategory(id);
    } catch (error) {
      console.error('Failed to delete category:', error);
      await ctx.answerCallbackQuery({ text: 'Не получилось удалить.' });
      return;
    }

    if (!result.ok) {
      await ctx.answerCallbackQuery({ text: 'Нельзя удалить — используется в операциях.', show_alert: true });
      return;
    }

    await ctx.answerCallbackQuery({ text: 'Удалено' });

    try {
      const categories = await getCategories();
      await ctx.editMessageReplyMarkup({ reply_markup: buildCategoriesKeyboard(categories) });
    } catch (error) {
      console.error('Failed to refresh categories keyboard:', error);
    }
    return;
  }

  if (data.startsWith('addcat:')) {
    const type = data.replace('addcat:', '') as TransactionType;
    setPendingCategoryType(ctx.from.id, type);
    await ctx.answerCallbackQuery();
    const typeLabel = type === 'income' ? 'доходной' : 'расходной';
    await ctx.reply(`Напиши название новой ${typeLabel} категории:`);
    return;
  }

  if (data === 'receipt:cancel') {
    takePendingReceipt(ctx.from.id);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText('Отменено.');
    return;
  }

  if (data === 'receipt:confirm') {
    const pendingReceipt = takePendingReceipt(ctx.from.id);

    if (!pendingReceipt) {
      await ctx.answerCallbackQuery({ text: 'Это предложение устарело.' });
      return;
    }

    // Acknowledge the callback immediately, before any slow work. Telegram
    // invalidates a callback query after a short window; previously this was
    // called only at the very end, after upload + DB save + a Sheets API
    // round trip per line item -- a receipt with enough items could blow
    // past that window, so answerCallbackQuery itself failed with "query is
    // too old" and the user never saw any confirmation, even though the
    // save had already gone through.
    await ctx.answerCallbackQuery({ text: 'Сохраняю...' });

    const imagePath = `${ctx.from.id}/${Date.now()}.jpg`;

    try {
      await uploadReceiptImage(imagePath, pendingReceipt.imageBuffer);
    } catch (error) {
      console.error('Failed to upload receipt image:', error);
      await ctx.editMessageText('Не получилось сохранить чек, попробуй ещё раз.');
      return;
    }

    try {
      await saveReceipt(
        ctx.from.id,
        pendingReceipt.storeName,
        pendingReceipt.totalAmount,
        imagePath,
        pendingReceipt.items.map((item) => ({
          name: item.name,
          amount: item.amount,
          categoryId: item.categoryId,
        })),
      );
    } catch (error) {
      console.error('Failed to save receipt:', error);
      await deleteReceiptImage(imagePath).catch((cleanupError) => {
        console.error('Failed to clean up orphaned receipt image:', cleanupError);
      });
      await ctx.editMessageText('Не получилось сохранить чек, попробуй ещё раз.');
      return;
    }

    const receiptCreatedAt = new Date().toISOString();
    await appendTransactionRows(
      pendingReceipt.items.map((item) => ({
        type: 'expense',
        amount: item.amount,
        categoryName: item.categoryName,
        note: item.name,
        createdAt: receiptCreatedAt,
      })),
    );

    const receiptBalanceSuffix = await getStatusSuffix(pendingReceipt.items.map((item) => item.categoryName));
    await ctx.editMessageText(`✅ Чек сохранён.${receiptBalanceSuffix}`);

    const receiptItemLines = pendingReceipt.items.map(
      (item) => `➖ ${item.name} — ${item.amount.toFixed(2)} € — ${item.categoryName ?? 'Без категории'}`,
    );
    const storeLabel = pendingReceipt.storeName ? ` (${pendingReceipt.storeName})` : '';
    void notifyOtherUsers(
      ctx,
      [`👤 ${ctx.from.first_name} сохранил чек${storeLabel}:`, ...receiptItemLines].join('\n'),
    );
    return;
  }

  if (data === 'agent:cancel') {
    takePendingAgentAction(ctx.from.id);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText('Отменено.');
    return;
  }

  if (data === 'agent:confirm') {
    const action = takePendingAgentAction(ctx.from.id);

    if (!action) {
      await ctx.answerCallbackQuery({ text: 'Это предложение устарело.' });
      return;
    }

    // Ack before the DB work, consistent with the receipt/batch handlers.
    await ctx.answerCallbackQuery({ text: 'Готово' });

    try {
      if (action.kind === 'delete') {
        await deleteTransactionById(action.transactionId);
      } else if (action.patch) {
        await updateTransaction(action.transactionId, action.patch);
      }
    } catch (error) {
      console.error('Failed to apply agent action:', error);
      await ctx.editMessageText('Не получилось применить изменение, попробуй ещё раз.');
      return;
    }

    const sheetMatch: SheetRowMatch = {
      month: monthKey(new Date(action.original.createdAt)),
      type: action.original.type,
      amount: action.original.amount,
      description: action.original.description ?? '',
    };

    // Best-effort: the DB is already the source of truth and the edit/delete
    // above already succeeded. If the Sheet row can't be uniquely located
    // (edited again meanwhile, or a duplicate description+amount elsewhere)
    // this just logs and leaves the Sheet row stale rather than failing the
    // whole confirmation the user is waiting on.
    if (action.kind === 'delete') {
      await deleteTransactionFromSheet(sheetMatch);
    } else if (action.sheetEdits) {
      await updateTransactionInSheet(sheetMatch, action.sheetEdits);
    }

    const label = action.kind === 'delete' ? '🗑 Удалено' : '✏️ Исправлено';
    const agentConfirmText = `${label}:\n${action.summary}`;
    await ctx.editMessageText(agentConfirmText);
    void notifyOtherUsers(ctx, `👤 ${ctx.from.first_name}:\n${agentConfirmText}`);

    // Same reminder as the /list editor: an income's auto-investment entry is
    // never adjusted automatically (no stored link between the two).
    const reminder =
      action.kind === 'delete'
        ? autoInvestDeleteReminder(action.original.type, action.original.amount)
        : action.patch?.amount !== undefined
          ? autoInvestReminder(action.original.type, action.original.amount, action.patch.amount)
          : null;
    if (reminder) {
      await ctx.reply(reminder);
    }
    return;
  }

  if (data === 'batch:cancel') {
    takePendingBatch(ctx.from.id);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText('Отменено.');
    return;
  }

  if (data === 'batch:confirm') {
    const batch = takePendingBatch(ctx.from.id);

    if (!batch) {
      await ctx.answerCallbackQuery({ text: 'Это предложение устарело.' });
      return;
    }

    // See the matching comment in the receipt branch above: ack before the
    // slow work, not after.
    await ctx.answerCallbackQuery({ text: 'Сохраняю...' });

    let investCategory: Category | undefined;
    try {
      investCategory = findInvestmentCategory(await getCategories());
    } catch (error) {
      console.error('Failed to load categories for auto-investment:', error);
    }

    let totalInvested = 0;
    const investRows: RowWithDate[] = [];

    try {
      for (const item of batch.items) {
        const occurredAt = occurredAtFromDate(item.date);
        await recordTransaction(ctx.from.id, item.type, item.amount, item.note, item.categoryId, batch.source, occurredAt);

        if (item.type === 'income' && investCategory) {
          const investAmount = calculateAutoInvestment(item.amount);
          if (investAmount > 0) {
            // The auto-investment expense inherits the income's date so it
            // lands in the same month.
            await recordTransaction(ctx.from.id, 'expense', investAmount, AUTO_INVEST_NOTE, investCategory.id, batch.source, occurredAt);
            investRows.push({
              type: 'expense',
              amount: investAmount,
              categoryName: investCategory.name,
              note: AUTO_INVEST_NOTE,
              createdAt: createdAtIso(occurredAt),
            });
            totalInvested += investAmount;
          }
        }
      }
    } catch (error) {
      console.error('Failed to save batch:', error);
      await ctx.editMessageText('Не получилось сохранить, попробуй ещё раз.');
      return;
    }

    await appendTransactionRows([
      ...batch.items.map((item) => ({
        type: item.type,
        amount: item.amount,
        categoryName: item.categoryName,
        note: item.note,
        createdAt: createdAtIso(occurredAtFromDate(item.date)),
      })),
      ...investRows,
    ]);

    const batchBalanceSuffix = await getStatusSuffix(
      batch.items.filter((item) => item.type === 'expense').map((item) => item.categoryName),
    );
    const investSuffix =
      totalInvested > 0 ? `\n💰 Автоматически отложено на инвестиции: ${totalInvested.toFixed(2)} €` : '';
    await ctx.editMessageText(`✅ Сохранено операций: ${batch.items.length}.${batchBalanceSuffix}${investSuffix}`);

    const batchItemLines = batch.items.map((item) => {
      const itemIcon = item.type === 'income' ? '➕' : '➖';
      const itemLabel = item.categoryName ?? 'Без категории';
      return `${itemIcon} ${item.amount.toFixed(2)} € — ${itemLabel} (${item.note || 'без заметки'})`;
    });
    void notifyOtherUsers(ctx, [`👤 ${ctx.from.first_name} записал:`, ...batchItemLines].join('\n'));
    return;
  }

  const pendingEntry = takePending(ctx.from.id);

  if (!pendingEntry) {
    await ctx.answerCallbackQuery({ text: 'Это предложение устарело.' });
    return;
  }

  if (data === 'cat:cancel') {
    await ctx.answerCallbackQuery();
    await ctx.editMessageText('Отменено.');
    return;
  }

  let categoryId: number | null = null;
  let categoryName = 'Без категории';

  if (data !== 'cat:none') {
    const id = Number(data.replace('cat:', ''));
    const found = pendingEntry.categories.find((c) => c.id === id);
    if (found) {
      categoryId = found.id;
      categoryName = found.name;
    }
  }

  const clarifyOccurredAt = occurredAtFromDate(pendingEntry.date);

  try {
    await recordTransaction(
      ctx.from.id,
      pendingEntry.type,
      pendingEntry.amount,
      pendingEntry.note,
      categoryId,
      pendingEntry.source,
      clarifyOccurredAt,
    );
  } catch (error) {
    console.error('Failed to record transaction after clarification:', error);
    await ctx.answerCallbackQuery({ text: 'Не получилось сохранить.' });
    return;
  }

  void appendTransactionRow({
    type: pendingEntry.type,
    amount: pendingEntry.amount,
    categoryName,
    note: pendingEntry.note,
    createdAt: createdAtIso(clarifyOccurredAt),
  });

  // pendingEntry.categories only holds categories of the matching type (the
  // ones offered as buttons), which excludes "Инвестиции" for an income
  // entry -- fetch the full list instead of relying on that subset.
  let investSuffix = '';
  if (pendingEntry.type === 'income') {
    try {
      investSuffix = await autoInvestFromIncome(
        ctx,
        pendingEntry.amount,
        await getCategories(),
        pendingEntry.source,
        clarifyOccurredAt,
      );
    } catch (error) {
      console.error('Failed to load categories for auto-investment:', error);
    }
  }

  const clarifyBalanceSuffix = await getStatusSuffix(pendingEntry.type === 'expense' ? [categoryName] : []);
  await ctx.answerCallbackQuery();
  const icon = pendingEntry.type === 'income' ? '➕' : '➖';
  const label = pendingEntry.type === 'income' ? 'Доход' : 'Расход';
  const clarifyConfirmText = `${icon} ${label}: ${pendingEntry.amount.toFixed(2)} € — ${categoryName} (${pendingEntry.note || 'без заметки'})${dateSuffix(clarifyOccurredAt)}${clarifyBalanceSuffix}${investSuffix}`;
  await ctx.editMessageText(clarifyConfirmText);
  void notifyOtherUsers(ctx, `👤 ${ctx.from.first_name} записал:\n${clarifyConfirmText}`);
});

function buildCategoriesKeyboard(categories: Category[]): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  const expense = categories.filter((c) => c.type === 'expense');
  const income = categories.filter((c) => c.type === 'income');

  keyboard.text('— Расходы —', 'noop').row();
  for (const category of expense) {
    keyboard.text(`🗑 ${category.name}`, `delcat:${category.id}`).row();
  }
  keyboard.text('➕ Добавить расходную', 'addcat:expense').row();

  keyboard.text('— Доходы —', 'noop').row();
  for (const category of income) {
    keyboard.text(`🗑 ${category.name}`, `delcat:${category.id}`).row();
  }
  keyboard.text('➕ Добавить доходную', 'addcat:income');

  return keyboard;
}

async function replyText(
  ctx: Context,
  text: string,
  extra?: Parameters<Context['reply']>[1],
): Promise<void> {
  const safeText = truncateForTelegram(text);

  try {
    await ctx.reply(safeText, extra);
  } catch (error) {
    console.error('Failed to send reply:', error);
  }
}

// Balance line plus, for the expense categories just touched, where each now
// stands against its plan -- so every saved entry shows how it moved the
// budget. Falls back to the balance line alone if the report can't be built.
async function getStatusSuffix(categoryNames: (string | null)[]): Promise<string> {
  try {
    const report = await getMonthlyReport();
    const statusLines = formatCategoryStatusLines(report.budgetRows, categoryNames);
    const balanceLine = formatBalanceLine(report.income - report.totalExpenses);
    return `\n\n${[...statusLines, balanceLine].join('\n')}`;
  } catch (error) {
    console.error('Failed to build status suffix:', error);
    return getBalanceSuffix();
  }
}

async function getBalanceSuffix(): Promise<string> {
  try {
    const balance = await getMonthlyBalance();
    return `\n\n${formatBalanceLine(balance)}`;
  } catch (error) {
    console.error('Failed to fetch monthly balance:', error);
    return '';
  }
}

// Both family members use this bot independently, in their own private
// chats -- without this, neither one sees what the other just recorded, so
// they end up asking each other "did you already log that?" and
// occasionally double-entering the same purchase. Mirrors every successful
// save to the other allowed user(s), best-effort (a delivery failure here
// must never roll back or block the save that already happened).
async function notifyOtherUsers(ctx: Context, text: string): Promise<void> {
  // Every successful change (save, edit, delete, undo) announces itself
  // through here, which makes it the one place to refresh the pinned
  // dashboard and check the budget alerts.
  scheduleBudgetRefresh();

  if (!ctx.from) {
    return;
  }

  const authorId = ctx.from.id;
  for (const userId of env.ALLOWED_USER_IDS) {
    if (userId === authorId) {
      continue;
    }
    try {
      await bot.api.sendMessage(userId, truncateForTelegram(text));
    } catch (error) {
      console.error(`Failed to notify user ${userId}:`, error);
    }
  }
}

function findInvestmentCategory(categories: Category[]): Category | undefined {
  return categories.find((c) => c.type === 'expense' && c.name === AUTO_INVEST_CATEGORY_NAME);
}

// Every income transaction automatically skims a fixed share straight into
// "Инвестиции" -- the user wants saving/investing to happen by default
// rather than depend on remembering to do it by hand. Silently does
// nothing (just logs) if that category was renamed/deleted, rather than
// blocking the income transaction the user is actually waiting on.
async function autoInvestFromIncome(
  ctx: Context,
  incomeAmount: number,
  categories: Category[],
  source: TransactionSource,
  occurredAt?: Date,
): Promise<string> {
  if (!ctx.from) {
    return '';
  }

  const investAmount = calculateAutoInvestment(incomeAmount);
  if (investAmount <= 0) {
    return '';
  }

  const investCategory = findInvestmentCategory(categories);
  if (!investCategory) {
    console.error(`Auto-investment skipped: category "${AUTO_INVEST_CATEGORY_NAME}" not found`);
    return '';
  }

  try {
    await recordTransaction(ctx.from.id, 'expense', investAmount, AUTO_INVEST_NOTE, investCategory.id, source, occurredAt);
  } catch (error) {
    console.error('Failed to record auto-investment transaction:', error);
    return '';
  }

  void appendTransactionRow({
    type: 'expense',
    amount: investAmount,
    categoryName: investCategory.name,
    note: AUTO_INVEST_NOTE,
    createdAt: createdAtIso(occurredAt),
  });

  return `\n💰 Автоматически отложено на инвестиции: ${investAmount.toFixed(2)} €`;
}

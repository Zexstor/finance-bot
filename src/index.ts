import './config/install-log-redaction.js';
import { bot } from './bot/bot.js';
import { startReceiptCleanupJob } from './jobs/expire-receipts.js';
import { startWeeklyReportJob } from './jobs/weekly-report.js';
import { scheduleBudgetRefresh } from './bot/budget-views.js';

// Not essential (the menu is already set from earlier runs), so a network
// hiccup here must not stop the bot from starting.
try {
  await bot.api.setMyCommands([
    { command: 'start', description: 'Запустить бота' },
    { command: 'list', description: 'Последние 20 операций — изменить или удалить' },
    { command: 'report', description: 'Отчёт за месяц' },
    { command: 'balance', description: 'Остаток за месяц' },
    { command: 'setgoal', description: 'Задать цель по доходу' },
    { command: 'undo', description: 'Отменить последнюю операцию' },
    { command: 'categories', description: 'Добавить/удалить категории' },
  ]);
} catch (error) {
  console.error('Failed to set the bot command menu:', error);
}

startReceiptCleanupJob();
startWeeklyReportJob();
bot.start();
// Bring the pinned dashboards up to date right after a (re)start.
scheduleBudgetRefresh();
console.log('finance-bot: bot started');

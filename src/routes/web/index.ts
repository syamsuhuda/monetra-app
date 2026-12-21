import { Hono } from 'hono';
import { requireWebAuth } from '../../services/authService';
import type { Env } from '../../types/env';
import { webBackupRoutes } from './backup';
import { webBudgetRoutes } from './budgets';
import { webChatDomainRoutes } from './chat';
import { webDashboardRoutes } from './dashboard';
import { webDebtRoutes } from './debts';
import { webExportRoutes } from './export';
import { webPaymentAccountRoutes } from './paymentAccounts';
import { webReconciliationRoutes } from './reconciliations';
import { webRecurringBillRoutes } from './recurringBills';
import { webSyncRoutes } from './sync';
import { webTransactionRoutes } from './transactions';
import { webWalletRoutes } from './wallets';

export const webRoutes = new Hono<{ Bindings: Env }>();

// Protect all /api/v1/web/* endpoints with HMAC-SHA256 Bearer token middleware
webRoutes.use('/web/*', requireWebAuth);

// Mount all Web PWA domain sub-routers under /web
webRoutes.route('/web', webBackupRoutes);
webRoutes.route('/web', webChatDomainRoutes);
webRoutes.route('/web', webTransactionRoutes);
webRoutes.route('/web', webDashboardRoutes);
webRoutes.route('/web', webBudgetRoutes);
webRoutes.route('/web', webDebtRoutes);
webRoutes.route('/web', webExportRoutes);
webRoutes.route('/web', webPaymentAccountRoutes);
webRoutes.route('/web', webReconciliationRoutes);
webRoutes.route('/web', webRecurringBillRoutes);
webRoutes.route('/web', webSyncRoutes);
webRoutes.route('/web', webWalletRoutes);

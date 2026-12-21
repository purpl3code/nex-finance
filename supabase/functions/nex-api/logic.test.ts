// Testes da lógica pura da API (sem Supabase real).
// Rodar:  node --test supabase/functions/nex-api/logic.test.ts
// (Node >= 22 executa TypeScript com type stripping; a lógica não usa
// sintaxe TS não-apagável de propósito.)

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  accountBalances,
  addMonthsClamped,
  ApiError,
  cardInvoice,
  cardUsedLimit,
  cloneData,
  confirmPendingPurchase,
  createCardTransaction,
  createRecurring,
  createTransaction,
  type Ctx,
  deleteCardTransaction,
  deleteTransaction,
  dismissPendingPurchase,
  type Json,
  monthlySummary,
  nextOccurrence,
  normalizeData,
  payDebt,
  payInvoice,
  splitInstallments,
} from "./logic.ts";

let seq = 0;
const ctx: Ctx = {
  now: Date.parse("2026-12-21T12:00:00Z"),
  today: "2026-12-21",
  newId: () => `id-${++seq}`,
};

function baseData(): Json {
  return normalizeData({
    version: 14,
    categories: [
      { id: "cat_food", name: "Alimentação", emoji: "🛒", group: "Essencial", kind: "expense" },
      { id: "cat_invoice_payment", name: "Pagamento de Fatura", emoji: "💳", group: "Essencial", kind: "expense", isSystem: true },
      { id: "cat_debt", name: "Dívidas", emoji: "🧾", group: "Essencial", kind: "expense" },
      { id: "inc_salary", name: "Salário", emoji: "💰", group: "Renda", kind: "income" },
    ],
    accounts: [
      { id: "acc_bank", name: "Conta Corrente", type: "bank", initialBalance: 1000, isDefault: true, createdAt: 1 },
    ],
    creditCards: [
      { id: "card1", name: "Nubank", limit: 5000, closingDay: 28, dueDay: 5, createdAt: 1 },
    ],
    transactions: [],
    creditCardTransactions: [],
    creditCardInvoices: [],
    transfers: [],
    recurringRules: [],
    budgets: [],
    pendingPurchases: [],
    goals: [],
    debts: [],
  });
}

test("parcelas: centavos exatos, ajuste na última", () => {
  assert.deepEqual(splitInstallments(100, 3), [33.33, 33.33, 33.34]);
  assert.deepEqual(splitInstallments(1200, 3), [400, 400, 400]);
  assert.deepEqual(splitInstallments(0.05, 2), [0.02, 0.03]);
  const parts = splitInstallments(999.99, 7);
  assert.equal(Math.round(parts.reduce((s, p) => s + p, 0) * 100), 99999);
});

test("addMonthsClamped: clamp de fim de mês igual ao date-fns", () => {
  assert.equal(addMonthsClamped("2026-01-31", 1), "2026-02-28");
  assert.equal(addMonthsClamped("2026-12-15", 2), "2027-02-15");
  assert.equal(addMonthsClamped("2024-01-31", 1), "2024-02-29");
});

test("compra parcelada gera N parcelas mensais somando o total", () => {
  const data = baseData();
  const { result } = createCardTransaction(data, {
    card_name: "Nubank", amount: 100, date: "2026-12-21",
    category_id: "cat_food", description: "Mercado", installments: 3,
  }, ctx);
  assert.equal(result.card_transactions.length, 3);
  assert.deepEqual(result.card_transactions.map((t: Json) => t.amount), [33.33, 33.33, 33.34]);
  assert.deepEqual(
    result.card_transactions.map((t: Json) => t.date),
    ["2026-12-21", "2027-01-21", "2027-02-21"],
  );
  assert.deepEqual(
    result.card_transactions.map((t: Json) => t.installment),
    [{ current: 1, total: 3 }, { current: 2, total: 3 }, { current: 3, total: 3 }],
  );
});

test("fatura: janela de fechamento com dueDay < closingDay", () => {
  const data = baseData();
  // Cartão fecha dia 28, vence dia 5: fatura de jan/2027 (venc 05/01)
  // fecha 28/12/2026 e cobre (28/11, 28/12].
  data.creditCardTransactions = [
    { id: "a", cardId: "card1", amount: 100, date: "2026-11-28", categoryId: "cat_food", installment: { current: 1, total: 1 }, createdAt: 1 },
    { id: "b", cardId: "card1", amount: 200, date: "2026-11-29", categoryId: "cat_food", installment: { current: 1, total: 1 }, createdAt: 2 },
    { id: "c", cardId: "card1", amount: 300, date: "2026-12-28", categoryId: "cat_food", installment: { current: 1, total: 1 }, createdAt: 3 },
    { id: "d", cardId: "card1", amount: 400, date: "2026-12-29", categoryId: "cat_food", installment: { current: 1, total: 1 }, createdAt: 4 },
    { id: "e", cardId: "card1", amount: -50, date: "2026-12-10", categoryId: "cat_food", installment: { current: 1, total: 1 }, type: "refund", createdAt: 5 },
  ];
  const inv = cardInvoice(data, data.creditCards[0], 0, 2027);
  assert.equal(inv.closingDate, "2026-12-28");
  assert.equal(inv.dueDate, "2027-01-05");
  assert.equal(inv.amount, 450); // 200 + 300 - 50 (estorno abate)
  assert.equal(inv.month, 1); // API 1-12
  assert.deepEqual(inv.transactions.map((t: Json) => t.id), ["b", "e", "c"]);
});

test("pagar fatura cria cat_invoice_payment com linkedInvoiceId e marca paga; excluir reabre", () => {
  const data = baseData();
  data.creditCardTransactions = [
    { id: "b", cardId: "card1", amount: 928.91, date: "2026-12-10", categoryId: "cat_food", installment: { current: 1, total: 1 }, createdAt: 2 },
  ];
  const { result } = payInvoice(data, "card1", { account_id: "acc_bank", month: 1, year: 2027 }, ctx);
  assert.equal(result.invoice.isPaid, true);
  assert.equal(result.payment_transaction.categoryId, "cat_invoice_payment");
  assert.equal(result.payment_transaction.amount, 928.91);
  assert.equal(result.payment_transaction.linkedInvoiceId, "card1_2027_0");
  assert.equal(result.payment_transaction.description, "Fatura Cartão - Venc 05/01/2027");
  assert.equal(data.creditCardInvoices[0].month, 0); // documento guarda 0-11
  assert.equal(cardUsedLimit(data, "card1"), 0);

  // Pagar de novo: 409
  assert.throws(
    () => payInvoice(cloneData(data), "card1", { account_id: "acc_bank", month: 1, year: 2027 }, ctx),
    (err: any) => err instanceof ApiError && err.code === "invoice_already_paid",
  );

  // Excluir o pagamento reabre a fatura (regra do app)
  const del = deleteTransaction(data, result.payment_transaction.id, ctx);
  assert.equal(del.result.reopened_invoice_id, "card1_2027_0");
  assert.equal(data.creditCardInvoices[0].isPaid, false);
});

test("summary sem dupla contagem de fatura", () => {
  const data = baseData();
  data.transactions = [
    { id: "t1", type: "income", amount: 3000, date: "2026-12-05", categoryId: "inc_salary", accountId: "acc_bank", createdAt: 1 },
    { id: "t2", type: "expense", amount: 500, date: "2026-12-10", categoryId: "cat_food", accountId: "acc_bank", createdAt: 2 },
    { id: "t3", type: "expense", amount: 928.91, date: "2026-12-15", categoryId: "cat_invoice_payment", accountId: "acc_bank", createdAt: 3, linkedInvoiceId: "x" },
  ];
  data.creditCardTransactions = [
    { id: "c1", cardId: "card1", amount: 928.91, date: "2026-12-02", categoryId: "cat_food", installment: { current: 1, total: 1 }, createdAt: 4 },
  ];
  const summary = monthlySummary(data, 11, 2026, ctx);
  assert.equal(summary.income, 3000);
  assert.equal(summary.direct_expenses, 500); // sem o pagamento da fatura
  assert.equal(summary.card_expenses, 928.91);
  assert.equal(summary.total_spent, 1428.91);
  assert.equal(summary.month_balance, 1571.09);
  assert.equal(summary.accounts_total_balance, 1000 + 3000 - 500 - 928.91);
  assert.equal(summary.top_categories[0].category_id, "cat_food");
  assert.equal(summary.top_categories[0].amount, 1428.91);
});

test("saldos: initialBalance ± transações ± transferências", () => {
  const data = baseData();
  data.accounts.push({ id: "acc2", name: "Poupança", type: "bank", initialBalance: 0, createdAt: 1 });
  data.transactions = [
    { id: "t1", type: "expense", amount: 100, date: "2026-12-01", categoryId: "cat_food", accountId: "acc_bank", createdAt: 1 },
  ];
  data.transfers = [
    { id: "tr1", fromAccountId: "acc_bank", toAccountId: "acc2", amount: 200, date: "2026-12-02", createdAt: 2 },
  ];
  assert.deepEqual(accountBalances(data), { acc_bank: 700, acc2: 200 });
});

test("recorrência em cartão + próxima ocorrência", () => {
  const data = baseData();
  const { result } = createRecurring(data, {
    type: "expense", amount: 39, category_id: "cat_food", card_name: "Nubank",
    description: "Nubank Croma", frequency: "monthly", interval: 1,
    day_of_month: 6, start_date: "2026-12-06",
  }, ctx);
  assert.equal(result.recurring_rule.accountId, "card1");
  assert.equal(result.next_occurrence, "2027-01-06"); // hoje = 21/12
  assert.equal(
    nextOccurrence({ ...result.recurring_rule, isActive: false }, ctx),
    null,
  );
  // Semanal: próxima segunda (dayOfWeek=1) a partir de 21/12/2026 (segunda)
  const weekly = {
    isActive: true, frequency: "weekly", dayOfWeek: 1,
    startDate: "2026-12-01",
  };
  assert.equal(nextOccurrence(weekly, ctx), "2026-12-21");
});

test("pending: confirmar compra parcelada usa generatedKey notif_; dismiss e dupla confirmação", () => {
  const data = baseData();
  data.pendingPurchases = [{
    id: "p1", amount: 100, merchant: "Loja X", date: "2026-12-20",
    sourceApp: "com.nu.production", rawText: "...", status: "pending",
    dedupeKey: "loja x|10000|2026-12-20|expense",
    installments: { current: 1, total: 3 },
    suggestedCategoryId: "cat_food", detectedAt: 1,
    kind: "purchase", direction: "expense",
  }];
  const { result } = confirmPendingPurchase(data, "p1", { card_id: "card1" }, ctx);
  assert.equal(result.pending_purchase.status, "confirmed");
  assert.equal(result.card_transactions.length, 3);
  // Valor da notificação é o da parcela: total = 300 em 3x de 100.
  assert.deepEqual(result.card_transactions.map((t: Json) => t.amount), [100, 100, 100]);
  assert.equal(result.card_transactions[0].generatedKey, "notif_loja x|10000|2026-12-20|expense");
  assert.throws(
    () => confirmPendingPurchase(data, "p1", { card_id: "card1" }, ctx),
    (err: any) => err.code === "pending_not_pending",
  );

  data.pendingPurchases.push({
    id: "p2", amount: 42.9, merchant: "IFood", date: "2026-12-21",
    sourceApp: "com.nu.production", rawText: "...", status: "pending",
    dedupeKey: "ifood|4290|2026-12-21|expense", detectedAt: 2,
    kind: "purchase", direction: "expense",
  });
  const dismissed = dismissPendingPurchase(data, "p2", ctx);
  assert.equal(dismissed.result.pending_purchase.status, "dismissed");
});

test("pending Pix recebido vira entrada na conta padrão", () => {
  const data = baseData();
  data.pendingPurchases = [{
    id: "p3", amount: 250, merchant: "Maria", date: "2026-12-21",
    sourceApp: "com.nu.production", rawText: "...", status: "pending",
    dedupeKey: "maria|25000|2026-12-21|income",
    suggestedCategoryId: "inc_salary", detectedAt: 3,
    kind: "pix", direction: "income",
  }];
  const { result } = confirmPendingPurchase(data, "p3", {}, ctx);
  assert.equal(result.transaction.type, "income");
  assert.equal(result.transaction.accountId, "acc_bank");
  assert.equal(result.transaction.description, "Pix recebido de Maria");
});

test("validações: categoria com kind errado, amount inválido, nome ambíguo", () => {
  const data = baseData();
  assert.throws(
    () => createTransaction(data, { type: "income", amount: 10, category_id: "cat_food", account_id: "acc_bank" }, ctx),
    (err: any) => err.status === 422,
  );
  assert.throws(
    () => createTransaction(data, { type: "expense", amount: -5, category_id: "cat_food", account_id: "acc_bank" }, ctx),
    (err: any) => err.status === 422,
  );
  assert.throws(
    () => createTransaction(data, { type: "expense", amount: 10, category_name: "Inexistente", account_id: "acc_bank" }, ctx),
    (err: any) => err.code === "reference_not_found" && err.details.candidates.length > 0,
  );
});

test("excluir parcela remove estorno vinculado; scope=series remove a compra", () => {
  const data = baseData();
  createCardTransaction(data, {
    card_id: "card1", amount: 300, date: "2026-12-10",
    category_id: "cat_food", description: "Tênis", installments: 3,
  }, ctx);
  const first = data.creditCardTransactions.find((t: Json) => t.installment.current === 1);
  createCardTransaction(data, {
    card_id: "card1", type: "refund", amount: 100, date: "2026-12-15",
    original_transaction_id: first.id,
  }, ctx);
  assert.equal(data.creditCardTransactions.length, 4);

  const single = deleteCardTransaction(cloneData(data), first.id, null, ctx);
  assert.equal(single.result.deleted.length, 2); // parcela + estorno

  const series = deleteCardTransaction(data, first.id, "series", ctx);
  assert.equal(series.result.deleted.length, 4); // 3 parcelas + estorno
  assert.equal(data.creditCardTransactions.length, 0);
});

test("pagar dívida cria transação cat_debt e quita com teto", () => {
  const data = baseData();
  data.debts = [{
    id: "d1", title: "Empréstimo", totalAmount: 1000, paidAmount: 900,
    monthlyPayment: 200, startDate: "2026-01-01", isSettled: false, createdAt: 1,
  }];
  const { result } = payDebt(data, "d1", { amount: 200, account_id: "acc_bank" }, ctx);
  assert.equal(result.debt.paidAmount, 1000); // teto no total, igual ao app
  assert.equal(result.debt.isSettled, true);
  assert.equal(result.payment_transaction.categoryId, "cat_debt");
  assert.equal(result.payment_transaction.description, "Pgto Dívida - Empréstimo");
});

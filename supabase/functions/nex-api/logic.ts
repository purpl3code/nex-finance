// Lógica pura da API Nex Finance (sem dependências de Deno/Supabase).
//
// Este módulo replica, no servidor, as regras que hoje vivem no cliente
// (hooks/useFinance.ts e selectors/* do app, schema v14/v15). Ele é importado
// pela Edge Function (index.ts) e testado localmente com `node --test`
// (logic.test.ts), sem precisar de um Supabase real.
//
// Convenções:
// - O documento é o AppData do app (JSON único em public.user_data.data).
// - Entidades são devolvidas no formato nativo do app (camelCase), exatamente
//   como ficam gravadas — assim um DELETE devolve o objeto que pode ser
//   recriado idêntico. Campos calculados da API usam snake_case.
// - Meses na API são 1-12; dentro do documento, Budget/CreditCardInvoice
//   guardam mês 0-11 (igual ao app). A conversão acontece aqui/index.ts.
// - Valores em reais (number), datas "YYYY-MM-DD".

export type Json = Record<string, any>;

export interface Ctx {
  now: number; // epoch ms
  today: string; // YYYY-MM-DD (data "de hoje" para o servidor, em UTC)
  newId: () => string;
}

export class ApiError extends Error {
  status: number;
  code: string;
  details?: Json;
  constructor(status: number, code: string, message: string, details?: Json) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const SUPPORTED_SCHEMA_VERSIONS = [14, 15];
export const INVOICE_PAYMENT_CATEGORY = "cat_invoice_payment";

const COLLECTIONS = [
  "transactions", "categories", "accounts", "creditCards",
  "creditCardTransactions", "creditCardInvoices", "transfers",
  "recurringRules", "budgets", "pendingPurchases", "investmentAccounts",
  "assets", "positions", "investmentMovements", "goals", "debts",
] as const;

/** Garante que todas as coleções existam (documentos antigos podem não ter). */
export function normalizeData(raw: any): Json {
  const data: Json = raw && typeof raw === "object" ? raw : {};
  for (const key of COLLECTIONS) {
    if (!Array.isArray(data[key])) data[key] = [];
  }
  return data;
}

export function cloneData(data: Json): Json {
  return structuredClone(data);
}

// ---------------------------------------------------------------------------
// Datas e dinheiro
// ---------------------------------------------------------------------------

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function isValidDateStr(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m - 1)) return false;
  return true;
}

export function daysInMonth(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

export function fmtDate(year: number, month0: number, day: number): string {
  const d = Math.min(day, daysInMonth(year, month0));
  return `${year}-${String(month0 + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Soma meses a uma data YYYY-MM-DD com clamp de fim de mês
 * (31/01 + 1 mês = 28/02), igual ao addMonths do date-fns usado no app.
 */
export function addMonthsClamped(dateStr: string, months: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const total = (m - 1) + months;
  const year = y + Math.floor(total / 12);
  const month0 = ((total % 12) + 12) % 12;
  return fmtDate(year, month0, d);
}

/**
 * Divide um total em N parcelas em centavos exatos: as primeiras N-1 são
 * iguais e a última absorve o resto. Ex.: 100 em 3x = 33.33, 33.33, 33.34.
 *
 * DIVERGÊNCIA DOCUMENTADA do app: addCreditCardTransaction divide em float
 * sem ajustar (100/3 = 33.333...). A API corrige os centavos (decisão do
 * §7.5 da estratégia); parcelas criadas pela API somam exatamente o total.
 */
export function splitInstallments(total: number, n: number): number[] {
  const totalCents = Math.round(total * 100);
  const base = Math.floor(totalCents / n);
  const parts = Array.from({ length: n }, () => base);
  parts[n - 1] = totalCents - base * (n - 1);
  return parts.map((c) => c / 100);
}

// ---------------------------------------------------------------------------
// Validações de payload
// ---------------------------------------------------------------------------

function bad(message: string, details?: Json): ApiError {
  return new ApiError(422, "validation_error", message, details);
}

export function requireAmount(value: unknown, field = "amount"): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw bad(`"${field}" deve ser um número maior que zero.`);
  }
  if (value > 10_000_000) throw bad(`"${field}" acima do limite aceito.`);
  return round2(value);
}

export function optionalDescription(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw bad('"description" deve ser texto.');
  const trimmed = value.trim();
  if (trimmed.length > 200) throw bad('"description" deve ter no máximo 200 caracteres.');
  return trimmed || undefined;
}

export function requireDate(value: unknown, ctx: Ctx, field = "date", maxYears = 5): string {
  if (!isValidDateStr(value)) throw bad(`"${field}" deve ser uma data válida YYYY-MM-DD.`);
  const year = Number(value.slice(0, 4));
  const todayYear = Number(ctx.today.slice(0, 4));
  if (Math.abs(year - todayYear) > maxYears) {
    throw bad(`"${field}" fora do intervalo aceito (±${maxYears} anos).`);
  }
  return value;
}

export function requireType(value: unknown): "income" | "expense" {
  if (value !== "income" && value !== "expense") {
    throw bad('"type" deve ser "income" ou "expense".');
  }
  return value;
}

/** Mês 1-12 da API -> mês 0-11 interno, com validação. */
export function parseMonthYear(
  monthRaw: unknown,
  yearRaw: unknown,
  ctx: Ctx,
): { month0: number; year: number } {
  const todayMonth0 = Number(ctx.today.slice(5, 7)) - 1;
  const todayYear = Number(ctx.today.slice(0, 4));
  const month = monthRaw === undefined || monthRaw === null || monthRaw === ""
    ? todayMonth0 + 1
    : Number(monthRaw);
  const year = yearRaw === undefined || yearRaw === null || yearRaw === ""
    ? todayYear
    : Number(yearRaw);
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw bad('"month" deve ser um inteiro entre 1 e 12.');
  }
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw bad('"year" deve ser um ano válido.');
  }
  return { month0: month - 1, year };
}

// ---------------------------------------------------------------------------
// Resolução de referências (id ou nome)
// ---------------------------------------------------------------------------

function resolveByIdOrName(
  items: Json[],
  id: unknown,
  name: unknown,
  label: string,
): Json {
  if (typeof id === "string" && id) {
    const found = items.find((i) => i.id === id);
    if (!found) {
      throw new ApiError(422, "reference_not_found", `${label} não encontrado(a): ${id}`, {
        candidates: items.map((i) => ({ id: i.id, name: i.name ?? i.title })),
      });
    }
    return found;
  }
  if (typeof name === "string" && name.trim()) {
    const wanted = name.trim().toLowerCase();
    const matches = items.filter(
      (i) => String(i.name ?? i.title ?? "").trim().toLowerCase() === wanted,
    );
    if (matches.length === 1) return matches[0];
    if (matches.length === 0) {
      throw new ApiError(422, "reference_not_found", `${label} não encontrado(a): "${name}"`, {
        candidates: items.map((i) => ({ id: i.id, name: i.name ?? i.title })),
      });
    }
    throw new ApiError(422, "ambiguous_reference", `Mais de um(a) ${label} com o nome "${name}".`, {
      candidates: matches.map((i) => ({ id: i.id, name: i.name ?? i.title })),
    });
  }
  throw bad(`Informe o id ou o nome de ${label}.`);
}

export function resolveCategory(data: Json, body: Json, kind?: string): Json {
  const pool = kind
    ? data.categories.filter((c: Json) => c.kind === kind)
    : data.categories;
  const cat = resolveByIdOrName(pool, body.category_id, body.category_name, "categoria");
  if (kind && cat.kind !== kind) {
    throw bad(`A categoria "${cat.name}" é de ${cat.kind === "income" ? "entrada" : "saída"}, não combina com o tipo do lançamento.`);
  }
  if (cat.isArchived) throw bad(`A categoria "${cat.name}" está arquivada.`);
  return cat;
}

export function resolveAccount(data: Json, body: Json, prefix = ""): Json {
  return resolveByIdOrName(
    data.accounts,
    body[`${prefix}account_id`],
    body[`${prefix}account_name`],
    "conta",
  );
}

export function resolveCard(data: Json, body: Json): Json {
  return resolveByIdOrName(data.creditCards, body.card_id, body.card_name, "cartão");
}

function findOr404(items: Json[], id: string, label: string): Json {
  const found = items.find((i) => i.id === id);
  if (!found) throw new ApiError(404, "not_found", `${label} não encontrado(a).`);
  return found;
}

/** Marca updatedAt (schema v15) e tombstone em exclusões, quando aplicável. */
function touch(entity: Json, ctx: Ctx): void {
  entity.updatedAt = ctx.now;
}

function addTombstone(data: Json, id: string, ctx: Ctx): void {
  if (Array.isArray(data.deletedIds) || (data.version ?? 0) >= 15) {
    if (!Array.isArray(data.deletedIds)) data.deletedIds = [];
    data.deletedIds.push({ id, deletedAt: ctx.now });
  }
}

// ---------------------------------------------------------------------------
// Leituras calculadas (replicam selectors/index.ts, selectors/dashboard.ts
// e getCardInvoiceInfo/getCardTotalUsedLimit de hooks/useFinance.ts)
// ---------------------------------------------------------------------------

/** Saldos por conta: initialBalance ± transações ± transferências. */
export function accountBalances(data: Json): Record<string, number> {
  const balances: Record<string, number> = {};
  for (const acc of data.accounts) balances[acc.id] = acc.initialBalance || 0;
  for (const tx of data.transactions) {
    if (balances[tx.accountId] !== undefined) {
      balances[tx.accountId] += tx.type === "income" ? tx.amount : -tx.amount;
    }
  }
  for (const tr of data.transfers) {
    if (balances[tr.fromAccountId] !== undefined) balances[tr.fromAccountId] -= tr.amount;
    if (balances[tr.toAccountId] !== undefined) balances[tr.toAccountId] += tr.amount;
  }
  for (const k of Object.keys(balances)) balances[k] = round2(balances[k]);
  return balances;
}

function inMonth(dateStr: string, month0: number, year: number): boolean {
  return Number(dateStr.slice(0, 4)) === year &&
    Number(dateStr.slice(5, 7)) - 1 === month0;
}

/** Gasto por categoria no mês (direto sem fatura + cartão), igual ao spendingMap. */
export function categorySpending(data: Json, month0: number, year: number): Record<string, number> {
  const map: Record<string, number> = {};
  for (const tx of data.transactions) {
    if (tx.type === "expense" && tx.categoryId !== INVOICE_PAYMENT_CATEGORY &&
        inMonth(tx.date, month0, year)) {
      map[tx.categoryId] = (map[tx.categoryId] || 0) + tx.amount;
    }
  }
  for (const tx of data.creditCardTransactions) {
    if (inMonth(tx.date, month0, year)) {
      map[tx.categoryId] = (map[tx.categoryId] || 0) + tx.amount;
    }
  }
  for (const k of Object.keys(map)) map[k] = round2(map[k]);
  return map;
}

/**
 * Fatura de um cartão no mês de referência (mês do vencimento), replicando
 * getCardInvoiceInfo: janela (fechamento anterior, fechamento atual],
 * fechamento no mês anterior ao vencimento quando dueDay < closingDay.
 * Se já existe fatura gravada (paga), o amount/isPaid vêm dela — mas os itens
 * da janela são sempre calculados e devolvidos (o app omite nesse caso).
 */
export function cardInvoice(data: Json, card: Json, month0: number, year: number): Json {
  let closingMonth = month0, closingYear = year;
  if (card.dueDay < card.closingDay) {
    closingMonth--;
    if (closingMonth < 0) { closingMonth = 11; closingYear--; }
  }
  let prevMonth = closingMonth - 1, prevYear = closingYear;
  if (prevMonth < 0) { prevMonth = 11; prevYear--; }

  const closingDate = fmtDate(closingYear, closingMonth, card.closingDay);
  const prevClosingDate = fmtDate(prevYear, prevMonth, card.closingDay);
  const dueDate = fmtDate(year, month0, card.dueDay);

  const items = data.creditCardTransactions
    .filter((t: Json) => t.cardId === card.id && t.date > prevClosingDate && t.date <= closingDate)
    .sort((a: Json, b: Json) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
  const itemsTotal = round2(items.reduce((s: number, t: Json) => s + t.amount, 0));

  const stored = data.creditCardInvoices.find(
    (i: Json) => i.cardId === card.id && i.month === month0 && i.year === year,
  );

  return {
    id: stored?.id ?? `${card.id}_${year}_${month0}`,
    cardId: card.id,
    month: month0 + 1, // API: 1-12
    year,
    dueDate: stored?.dueDate ?? dueDate,
    closingDate: stored?.closingDate ?? closingDate,
    amount: round2(stored ? stored.amount : itemsTotal),
    items_total: itemsTotal,
    isPaid: stored ? !!stored.isPaid : false,
    paidAt: stored?.paidAt ?? null,
    transactions: items,
  };
}

/** Limite usado do cartão: compras - faturas pagas (getCardTotalUsedLimit). */
export function cardUsedLimit(data: Json, cardId: string): number {
  const purchases = data.creditCardTransactions
    .filter((t: Json) => t.cardId === cardId)
    .reduce((s: number, t: Json) => s + t.amount, 0);
  const paid = data.creditCardInvoices
    .filter((i: Json) => i.cardId === cardId && i.isPaid)
    .reduce((s: number, i: Json) => s + i.amount, 0);
  return round2(purchases - paid);
}

/** Fatura "atual" (aberta): menor fechamento >= hoje, varrendo meses vizinhos. */
export function currentInvoice(data: Json, card: Json, ctx: Ctx): Json {
  const baseMonth0 = Number(ctx.today.slice(5, 7)) - 1;
  const baseYear = Number(ctx.today.slice(0, 4));
  let best: Json | null = null;
  for (let offset = -1; offset <= 2; offset++) {
    const total = baseMonth0 + offset;
    const month0 = ((total % 12) + 12) % 12;
    const year = baseYear + Math.floor(total / 12);
    const inv = cardInvoice(data, card, month0, year);
    if (inv.closingDate >= ctx.today && (!best || inv.closingDate < best.closingDate)) {
      best = inv;
    }
  }
  return best!;
}

export function cardView(data: Json, card: Json, ctx: Ctx): Json {
  const used = cardUsedLimit(data, card.id);
  const invoice = currentInvoice(data, card, ctx);
  const { transactions: _items, ...invoiceSummary } = invoice;
  return {
    ...card,
    used_limit: used,
    available_limit: round2((card.limit || 0) - used),
    current_invoice: invoiceSummary,
  };
}

/**
 * Resumo do mês (getMonthlySummary): despesas diretas EXCLUEM
 * cat_invoice_payment para não contar a fatura duas vezes — o gasto do
 * cartão entra por card_expenses.
 */
export function monthlySummary(data: Json, month0: number, year: number, ctx: Ctx): Json {
  const totals = (m0: number, y: number) => {
    let income = 0, expenses = 0, cardExpenses = 0;
    for (const tx of data.transactions) {
      if (!inMonth(tx.date, m0, y)) continue;
      if (tx.type === "income") income += tx.amount;
      else if (tx.categoryId !== INVOICE_PAYMENT_CATEGORY) expenses += tx.amount;
    }
    for (const tx of data.creditCardTransactions) {
      if (inMonth(tx.date, m0, y)) cardExpenses += tx.amount;
    }
    return {
      income: round2(income),
      direct_expenses: round2(expenses),
      card_expenses: round2(cardExpenses),
      total_spent: round2(expenses + cardExpenses),
      month_balance: round2(income - expenses - cardExpenses),
    };
  };

  const current = totals(month0, year);
  const prevTotal = month0 - 1;
  const previous = totals(((prevTotal % 12) + 12) % 12, year + Math.floor(prevTotal / 12));

  const spending = categorySpending(data, month0, year);
  const topCategories = Object.entries(spending)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([categoryId, amount]) => ({
      category_id: categoryId,
      category_name: data.categories.find((c: Json) => c.id === categoryId)?.name ?? null,
      amount,
    }));

  const balances = accountBalances(data);
  const upcomingInvoices: Json[] = [];
  for (const card of data.creditCards) {
    const inv = currentInvoice(data, card, ctx);
    if (!inv.isPaid && inv.amount > 0) {
      upcomingInvoices.push({
        card_id: card.id,
        card_name: card.name,
        invoice_id: inv.id,
        amount: inv.amount,
        closing_date: inv.closingDate,
        due_date: inv.dueDate,
        month: inv.month,
        year: inv.year,
      });
    }
  }
  upcomingInvoices.sort((a, b) => a.due_date.localeCompare(b.due_date));

  return {
    month: month0 + 1,
    year,
    ...current,
    previous_month: previous,
    top_categories: topCategories,
    accounts_total_balance: round2(Object.values(balances).reduce((s, v) => s + v, 0)),
    upcoming_invoices: upcomingInvoices,
  };
}

/**
 * Próxima ocorrência de uma regra recorrente a partir de hoje (inclusive),
 * seguindo a semântica de geração do app (getRecurringPreview): mensal no
 * dayOfMonth (clamp), semanal no dayOfWeek. O app ignora interval > 1 na
 * geração; a API segue o app para não prometer o que ele não gera.
 */
export function nextOccurrence(rule: Json, ctx: Ctx): string | null {
  if (!rule.isActive) return null;
  const start = rule.startDate;
  const end = rule.endDate ?? null;
  const from = ctx.today > start ? ctx.today : start;
  if (end && end < from) return null;

  if (rule.frequency === "monthly") {
    let [y, m] = [Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1];
    for (let i = 0; i < 24; i++) {
      const candidate = fmtDate(y, m, rule.dayOfMonth || 1);
      if (candidate >= from && candidate >= start && (!end || candidate <= end)) {
        return candidate;
      }
      m++;
      if (m > 11) { m = 0; y++; }
    }
    return null;
  }
  // weekly
  const wantedDow = rule.dayOfWeek ?? 0;
  let cursor = from;
  for (let i = 0; i < 371; i++) {
    const [y, m, d] = cursor.split("-").map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (dow === wantedDow && cursor >= start && (!end || cursor <= end)) return cursor;
    const next = new Date(Date.UTC(y, m - 1, d + 1));
    cursor = next.toISOString().slice(0, 10);
    if (end && cursor > end) return null;
  }
  return null;
}

export function budgetViews(data: Json, month0: number, year: number): Json[] {
  const spending = categorySpending(data, month0, year);
  return data.budgets
    .filter((b: Json) => b.month === month0 && b.year === year)
    .map((b: Json) => {
      const spent = spending[b.categoryId] || 0;
      return {
        ...b,
        month: b.month + 1, // API: 1-12
        category_name: data.categories.find((c: Json) => c.id === b.categoryId)?.name ?? null,
        spent,
        remaining: round2(b.amountLimit - spent),
        percent_used: b.amountLimit > 0 ? round2((spent / b.amountLimit) * 100) : null,
      };
    });
}

// ---------------------------------------------------------------------------
// Mutações. Cada função recebe um clone do documento, altera e devolve
// { result, affectedIds }. O commit atômico (lock/CAS/snapshot) é da RPC.
// ---------------------------------------------------------------------------

export interface MutationResult {
  result: Json;
  affectedIds: string[];
  status?: number;
}

// --- Transações (conta) ---

export function createTransaction(data: Json, body: Json, ctx: Ctx): MutationResult {
  const type = requireType(body.type);
  if (body.category_id === INVOICE_PAYMENT_CATEGORY) {
    throw bad("Pagamento de fatura deve ser feito por POST /v1/cards/:id/invoice/pay.");
  }
  const category = resolveCategory(data, body, type);
  const account = resolveAccount(data, body);
  const tx: Json = {
    id: ctx.newId(),
    type,
    amount: requireAmount(body.amount),
    date: body.date === undefined ? ctx.today : requireDate(body.date, ctx),
    categoryId: category.id,
    accountId: account.id,
    createdAt: ctx.now,
  };
  const description = optionalDescription(body.description);
  if (description) tx.description = description;
  touch(tx, ctx);
  data.transactions.unshift(tx);
  return { result: { transaction: tx }, affectedIds: [tx.id], status: 201 };
}

export function patchTransaction(data: Json, id: string, body: Json, ctx: Ctx): MutationResult {
  const tx = findOr404(data.transactions, id, "Transação");
  const isInvoicePayment = tx.categoryId === INVOICE_PAYMENT_CATEGORY || !!tx.linkedInvoiceId;
  if (isInvoicePayment && body.allow_invoice_payment_edit !== true) {
    throw new ApiError(
      409,
      "invoice_payment_protected",
      "Transação de pagamento de fatura: editar desalinha a fatura. Envie allow_invoice_payment_edit=true para forçar, ou exclua para reabrir a fatura.",
    );
  }
  if (body.amount !== undefined) tx.amount = requireAmount(body.amount);
  if (body.date !== undefined) tx.date = requireDate(body.date, ctx);
  if (body.description !== undefined) {
    const d = optionalDescription(body.description);
    if (d) tx.description = d; else delete tx.description;
  }
  if (body.type !== undefined) tx.type = requireType(body.type);
  if (body.category_id !== undefined || body.category_name !== undefined) {
    tx.categoryId = resolveCategory(data, body, tx.type).id;
  } else if (body.type !== undefined) {
    // Tipo mudou sem trocar categoria: a categoria atual precisa combinar.
    const cat = data.categories.find((c: Json) => c.id === tx.categoryId);
    if (cat && cat.kind !== tx.type) {
      throw bad(`A categoria atual ("${cat.name}") não combina com o novo tipo; informe category_id/category_name.`);
    }
  }
  if (body.account_id !== undefined || body.account_name !== undefined) {
    tx.accountId = resolveAccount(data, body).id;
  }
  touch(tx, ctx);
  return { result: { transaction: tx }, affectedIds: [tx.id] };
}

export function deleteTransaction(data: Json, id: string, ctx: Ctx): MutationResult {
  const tx = findOr404(data.transactions, id, "Transação");
  // Replica deleteTransaction do app: excluir pagamento reabre a fatura.
  let reopenedInvoiceId: string | null = null;
  if (tx.linkedInvoiceId) {
    const inv = data.creditCardInvoices.find((i: Json) => i.id === tx.linkedInvoiceId);
    if (inv) {
      inv.isPaid = false;
      delete inv.paidAt;
      touch(inv, ctx);
      reopenedInvoiceId = inv.id;
    }
  } else if (tx.categoryId === INVOICE_PAYMENT_CATEGORY) {
    const matching = data.creditCardInvoices.find(
      (i: Json) => i.isPaid && i.amount === tx.amount,
    );
    if (matching) {
      matching.isPaid = false;
      delete matching.paidAt;
      touch(matching, ctx);
      reopenedInvoiceId = matching.id;
    }
  }
  data.transactions = data.transactions.filter((t: Json) => t.id !== id);
  addTombstone(data, id, ctx);
  return {
    result: { deleted: tx, reopened_invoice_id: reopenedInvoiceId },
    affectedIds: reopenedInvoiceId ? [id, reopenedInvoiceId] : [id],
  };
}

// --- Transações de cartão (compra parcelada / estorno) ---

export function createCardTransaction(data: Json, body: Json, ctx: Ctx): MutationResult {
  const card = resolveCard(data, body);
  const date = body.date === undefined ? ctx.today : requireDate(body.date, ctx);
  const description = optionalDescription(body.description);

  if (body.type === "refund") {
    // Estorno: amount positivo no payload, gravado negativo (igual ao app).
    let categoryId: string;
    let original: Json | undefined;
    if (body.original_transaction_id) {
      original = findOr404(data.creditCardTransactions, body.original_transaction_id, "Transação de cartão original");
      if (original.cardId !== card.id) throw bad("A transação original é de outro cartão.");
      categoryId = original.categoryId;
    } else {
      categoryId = resolveCategory(data, body, "expense").id;
    }
    const refund: Json = {
      id: ctx.newId(),
      cardId: card.id,
      amount: -requireAmount(body.amount),
      date,
      categoryId,
      description: description || `Estorno: ${original?.description ?? ""}`.trim(),
      installment: { current: 1, total: 1 },
      type: "refund",
      createdAt: ctx.now,
    };
    if (original) refund.originalTransactionId = original.id;
    touch(refund, ctx);
    data.creditCardTransactions.unshift(refund);
    return { result: { card_transaction: refund }, affectedIds: [refund.id], status: 201 };
  }

  const category = resolveCategory(data, body, "expense");
  const installments = body.installments === undefined ? 1 : Number(body.installments);
  if (!Number.isInteger(installments) || installments < 1 || installments > 48) {
    throw bad('"installments" deve ser um inteiro entre 1 e 48.');
  }
  const total = requireAmount(body.amount);
  const parts = splitInstallments(total, installments);
  const created: Json[] = parts.map((amount, i) => {
    const tx: Json = {
      id: ctx.newId(),
      cardId: card.id,
      amount,
      date: addMonthsClamped(date, i),
      categoryId: category.id,
      installment: { current: i + 1, total: installments },
      type: "purchase",
      createdAt: ctx.now + i, // igual ao app: base + i (agrupa a série)
    };
    if (description) tx.description = description;
    touch(tx, ctx);
    return tx;
  });
  data.creditCardTransactions.unshift(...created);
  return {
    result: { card_transactions: created, total, installments },
    affectedIds: created.map((t) => t.id),
    status: 201,
  };
}

export function patchCardTransaction(data: Json, id: string, body: Json, ctx: Ctx): MutationResult {
  const tx = findOr404(data.creditCardTransactions, id, "Transação de cartão");
  if (body.amount !== undefined) {
    const amount = requireAmount(body.amount);
    tx.amount = tx.type === "refund" ? -amount : amount;
  }
  if (body.date !== undefined) tx.date = requireDate(body.date, ctx);
  if (body.description !== undefined) {
    const d = optionalDescription(body.description);
    if (d) tx.description = d; else delete tx.description;
  }
  if (body.category_id !== undefined || body.category_name !== undefined) {
    tx.categoryId = resolveCategory(data, body, "expense").id;
  }
  touch(tx, ctx);
  return { result: { card_transaction: tx }, affectedIds: [tx.id] };
}

/**
 * Exclui uma parcela (e estornos vinculados, igual ao app).
 * scope=series tenta excluir a compra inteira: o app não guarda um id de
 * série, então agrupamos por cartão+descrição+categoria+total de parcelas e
 * createdAt consecutivo (base+i). É heurística documentada — confira o
 * retorno `deleted` (a API devolve tudo que removeu).
 */
export function deleteCardTransaction(
  data: Json,
  id: string,
  scope: string | null,
  ctx: Ctx,
): MutationResult {
  const tx = findOr404(data.creditCardTransactions, id, "Transação de cartão");
  let targets = [tx];
  if (scope === "series") {
    const total = tx.installment?.total ?? 1;
    if (total > 1) {
      targets = data.creditCardTransactions.filter((t: Json) =>
        t.cardId === tx.cardId &&
        t.categoryId === tx.categoryId &&
        (t.description ?? "") === (tx.description ?? "") &&
        t.installment?.total === total &&
        Math.abs(t.createdAt - tx.createdAt) < total
      );
    }
  } else if (scope !== null && scope !== "single") {
    throw bad('"scope" deve ser "single" ou "series".');
  }
  const targetIds = new Set(targets.map((t) => t.id));
  const refunds = data.creditCardTransactions.filter(
    (t: Json) => t.originalTransactionId && targetIds.has(t.originalTransactionId),
  );
  const removed = [...targets, ...refunds];
  const removedIds = new Set(removed.map((t) => t.id));
  data.creditCardTransactions = data.creditCardTransactions.filter(
    (t: Json) => !removedIds.has(t.id),
  );
  for (const rid of removedIds) addTombstone(data, rid, ctx);
  return { result: { deleted: removed }, affectedIds: [...removedIds] };
}

// --- Fatura: pagar / antecipar ---

/**
 * Replica payInvoice: cria despesa cat_invoice_payment com linkedInvoiceId e
 * grava a fatura como paga (amount gravado = total calculado da fatura,
 * mesmo se o valor pago da conta for parcial — igual ao app).
 */
export function payInvoice(data: Json, cardId: string, body: Json, ctx: Ctx): MutationResult {
  const card = findOr404(data.creditCards, cardId, "Cartão");
  const { month0, year } = body.month === undefined && body.year === undefined
    ? (() => {
        const inv = currentInvoice(data, card, ctx);
        return { month0: inv.month - 1, year: inv.year };
      })()
    : parseMonthYear(body.month, body.year, ctx);
  const invoice = cardInvoice(data, card, month0, year);
  if (invoice.isPaid) {
    throw new ApiError(409, "invoice_already_paid", "Esta fatura já está marcada como paga.");
  }
  const account = resolveAccount(data, body);
  const amountFromPositive = body.amount_from_positive_balance === undefined
    ? 0
    : Number(body.amount_from_positive_balance);
  if (!Number.isFinite(amountFromPositive) || amountFromPositive < 0) {
    throw bad('"amount_from_positive_balance" deve ser um número >= 0.');
  }
  if (amountFromPositive > (card.positiveBalance || 0)) {
    throw bad("Saldo positivo do cartão insuficiente para esse valor.");
  }
  const amount = body.amount === undefined
    ? round2(invoice.amount - amountFromPositive)
    : requireAmount(body.amount);
  const date = body.date === undefined ? ctx.today : requireDate(body.date, ctx);
  const [dy, dm, dd] = invoice.dueDate.split("-");
  const affected: string[] = [];
  let paymentTx: Json | null = null;

  if (amount > 0) {
    paymentTx = {
      id: ctx.newId(),
      type: "expense",
      amount,
      date,
      categoryId: INVOICE_PAYMENT_CATEGORY,
      accountId: account.id,
      description: `Fatura Cartão - Venc ${dd}/${dm}/${dy}`,
      createdAt: ctx.now,
      linkedInvoiceId: invoice.id,
    };
    touch(paymentTx, ctx);
    data.transactions.unshift(paymentTx);
    affected.push(paymentTx.id);
  }
  if (amountFromPositive > 0) {
    card.positiveBalance = round2(Math.max(0, (card.positiveBalance || 0) - amountFromPositive));
    touch(card, ctx);
  }
  const paidInvoice: Json = {
    id: invoice.id,
    cardId: card.id,
    month: month0, // documento guarda 0-11
    year,
    dueDate: invoice.dueDate,
    closingDate: invoice.closingDate,
    amount: invoice.amount,
    isPaid: true,
    paidAt: ctx.now,
  };
  touch(paidInvoice, ctx);
  data.creditCardInvoices = [
    ...data.creditCardInvoices.filter((i: Json) => i.id !== invoice.id),
    paidInvoice,
  ];
  affected.push(invoice.id);
  const { transactions: _items, ...invoiceOut } = invoice;
  return {
    result: {
      invoice: { ...invoiceOut, isPaid: true, paidAt: ctx.now },
      payment_transaction: paymentTx,
    },
    affectedIds: affected,
  };
}

/** Replica anticipatePayment (behavior credit|discount). */
export function anticipateInvoice(data: Json, cardId: string, body: Json, ctx: Ctx): MutationResult {
  const card = findOr404(data.creditCards, cardId, "Cartão");
  const account = resolveAccount(data, body);
  const amount = requireAmount(body.amount);
  const discount = body.discount === undefined ? 0 : Number(body.discount);
  if (!Number.isFinite(discount) || discount < 0) throw bad('"discount" deve ser >= 0.');
  const behavior = body.behavior ?? card.anticipationBehavior ?? "credit";
  if (behavior !== "credit" && behavior !== "discount") {
    throw bad('"behavior" deve ser "credit" ou "discount".');
  }
  const date = body.date === undefined ? ctx.today : requireDate(body.date, ctx);
  const tx: Json = {
    id: ctx.newId(),
    type: "expense",
    amount,
    date,
    categoryId: INVOICE_PAYMENT_CATEGORY,
    accountId: account.id,
    description: "Antecipação de Pagamento - Cartão",
    createdAt: ctx.now,
  };
  touch(tx, ctx);
  data.transactions.unshift(tx);
  const affected = [tx.id];
  let cardTx: Json | null = null;
  if (behavior === "credit") {
    card.positiveBalance = round2((card.positiveBalance || 0) + amount);
    touch(card, ctx);
  } else {
    cardTx = {
      id: ctx.newId(),
      cardId: card.id,
      amount: -round2(amount + discount),
      date,
      categoryId: INVOICE_PAYMENT_CATEGORY,
      description: `Antecipação de Pagamento${discount > 0 ? " (com desconto)" : ""}`,
      installment: { current: 1, total: 1 },
      type: "refund",
      createdAt: ctx.now,
    };
    touch(cardTx, ctx);
    data.creditCardTransactions.unshift(cardTx);
    affected.push(cardTx.id);
  }
  return {
    result: { payment_transaction: tx, card_transaction: cardTx, card: cardView(data, card, ctx) },
    affectedIds: affected,
  };
}

// --- Recorrências ---

function validateRecurringFields(data: Json, body: Json, base: Json, ctx: Ctx): Json {
  const rule = { ...base };
  if (body.type !== undefined) rule.type = requireType(body.type);
  if (body.amount !== undefined) rule.amount = requireAmount(body.amount);
  if (body.description !== undefined) {
    const d = optionalDescription(body.description);
    if (d) rule.description = d; else delete rule.description;
  }
  if (body.frequency !== undefined) {
    if (body.frequency !== "monthly" && body.frequency !== "weekly") {
      throw bad('"frequency" deve ser "monthly" ou "weekly".');
    }
    rule.frequency = body.frequency;
  }
  if (body.interval !== undefined) {
    const interval = Number(body.interval);
    if (!Number.isInteger(interval) || interval < 1 || interval > 12) {
      throw bad('"interval" deve ser um inteiro entre 1 e 12.');
    }
    rule.interval = interval;
  }
  if (body.day_of_month !== undefined) {
    const d = Number(body.day_of_month);
    if (!Number.isInteger(d) || d < 1 || d > 31) throw bad('"day_of_month" deve ser 1-31.');
    rule.dayOfMonth = d;
  }
  if (body.day_of_week !== undefined) {
    const d = Number(body.day_of_week);
    if (!Number.isInteger(d) || d < 0 || d > 6) throw bad('"day_of_week" deve ser 0-6 (0=domingo).');
    rule.dayOfWeek = d;
  }
  if (body.start_date !== undefined) rule.startDate = requireDate(body.start_date, ctx, "start_date", 10);
  if (body.end_date !== undefined) {
    if (body.end_date === null) delete rule.endDate;
    else rule.endDate = requireDate(body.end_date, ctx, "end_date", 10);
  }
  if (body.category_id !== undefined || body.category_name !== undefined) {
    rule.categoryId = resolveCategory(data, body, rule.type).id;
  }
  if (body.account_id !== undefined || body.account_name !== undefined ||
      body.card_id !== undefined || body.card_name !== undefined) {
    // accountId da regra pode ser conta OU cartão (igual ao app).
    if (body.card_id !== undefined || body.card_name !== undefined) {
      rule.accountId = resolveCard(data, body).id;
    } else {
      const target = [...data.accounts, ...data.creditCards].find(
        (i: Json) => i.id === body.account_id,
      );
      rule.accountId = target
        ? target.id
        : resolveByIdOrName(
            [...data.accounts, ...data.creditCards],
            body.account_id,
            body.account_name,
            "conta/cartão",
          ).id;
    }
  }
  // Consistência final
  const isCard = data.creditCards.some((c: Json) => c.id === rule.accountId);
  const isAccount = data.accounts.some((a: Json) => a.id === rule.accountId);
  if (!isCard && !isAccount) throw bad("A conta/cartão da recorrência não existe.");
  if (isCard && rule.type !== "expense") {
    throw bad("Recorrência em cartão só pode ser despesa (expense).");
  }
  const cat = data.categories.find((c: Json) => c.id === rule.categoryId);
  if (!cat) throw bad("A categoria da recorrência não existe.");
  if (cat.kind !== rule.type) throw bad("A categoria não combina com o tipo da recorrência.");
  if (rule.frequency === "monthly" && !rule.dayOfMonth) {
    rule.dayOfMonth = Number(rule.startDate.slice(8, 10));
  }
  if (rule.frequency === "weekly" && rule.dayOfWeek === undefined) {
    const [y, m, d] = rule.startDate.split("-").map(Number);
    rule.dayOfWeek = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  }
  if (rule.endDate && rule.endDate < rule.startDate) {
    throw bad('"end_date" não pode ser anterior a "start_date".');
  }
  return rule;
}

export function createRecurring(data: Json, body: Json, ctx: Ctx): MutationResult {
  const base: Json = {
    id: ctx.newId(),
    isActive: body.is_active === undefined ? true : !!body.is_active,
    type: requireType(body.type ?? "expense"),
    amount: requireAmount(body.amount),
    frequency: body.frequency ?? "monthly",
    interval: 1,
    startDate: body.start_date === undefined ? ctx.today : body.start_date,
    createdAt: ctx.now,
  };
  if (body.category_id === undefined && body.category_name === undefined) {
    throw bad("Informe category_id ou category_name.");
  }
  if (body.account_id === undefined && body.account_name === undefined &&
      body.card_id === undefined && body.card_name === undefined) {
    throw bad("Informe account_id/account_name ou card_id/card_name.");
  }
  const rule = validateRecurringFields(data, body, base, ctx);
  touch(rule, ctx);
  data.recurringRules.unshift(rule);
  return {
    result: { recurring_rule: rule, next_occurrence: nextOccurrence(rule, ctx) },
    affectedIds: [rule.id],
    status: 201,
  };
}

export function patchRecurring(data: Json, id: string, body: Json, ctx: Ctx): MutationResult {
  const index = data.recurringRules.findIndex((r: Json) => r.id === id);
  if (index < 0) throw new ApiError(404, "not_found", "Regra recorrente não encontrada.");
  const updated = validateRecurringFields(data, body, data.recurringRules[index], ctx);
  if (body.is_active !== undefined) updated.isActive = !!body.is_active;
  touch(updated, ctx);
  data.recurringRules[index] = updated;
  return {
    result: { recurring_rule: updated, next_occurrence: nextOccurrence(updated, ctx) },
    affectedIds: [id],
  };
}

export function toggleRecurring(data: Json, id: string, ctx: Ctx): MutationResult {
  const rule = findOr404(data.recurringRules, id, "Regra recorrente");
  rule.isActive = !rule.isActive;
  touch(rule, ctx);
  return {
    result: { recurring_rule: rule, next_occurrence: nextOccurrence(rule, ctx) },
    affectedIds: [id],
  };
}

export function deleteRecurring(data: Json, id: string, ctx: Ctx): MutationResult {
  const rule = findOr404(data.recurringRules, id, "Regra recorrente");
  // Igual ao app: ocorrências já geradas permanecem.
  data.recurringRules = data.recurringRules.filter((r: Json) => r.id !== id);
  addTombstone(data, id, ctx);
  return { result: { deleted: rule }, affectedIds: [id] };
}

// --- Transferências ---

export function createTransfer(data: Json, body: Json, ctx: Ctx): MutationResult {
  const from = resolveByIdOrName(data.accounts, body.from_account_id, body.from_account_name, "conta de origem");
  const to = resolveByIdOrName(data.accounts, body.to_account_id, body.to_account_name, "conta de destino");
  if (from.id === to.id) throw bad("Origem e destino devem ser contas diferentes.");
  const transfer: Json = {
    id: ctx.newId(),
    fromAccountId: from.id,
    toAccountId: to.id,
    amount: requireAmount(body.amount),
    date: body.date === undefined ? ctx.today : requireDate(body.date, ctx),
    createdAt: ctx.now,
  };
  const description = optionalDescription(body.description);
  if (description) transfer.description = description;
  touch(transfer, ctx);
  data.transfers.unshift(transfer);
  return { result: { transfer }, affectedIds: [transfer.id], status: 201 };
}

export function patchTransfer(data: Json, id: string, body: Json, ctx: Ctx): MutationResult {
  const transfer = findOr404(data.transfers, id, "Transferência");
  if (body.amount !== undefined) transfer.amount = requireAmount(body.amount);
  if (body.date !== undefined) transfer.date = requireDate(body.date, ctx);
  if (body.description !== undefined) {
    const d = optionalDescription(body.description);
    if (d) transfer.description = d; else delete transfer.description;
  }
  if (body.from_account_id !== undefined || body.from_account_name !== undefined) {
    transfer.fromAccountId = resolveByIdOrName(data.accounts, body.from_account_id, body.from_account_name, "conta de origem").id;
  }
  if (body.to_account_id !== undefined || body.to_account_name !== undefined) {
    transfer.toAccountId = resolveByIdOrName(data.accounts, body.to_account_id, body.to_account_name, "conta de destino").id;
  }
  if (transfer.fromAccountId === transfer.toAccountId) {
    throw bad("Origem e destino devem ser contas diferentes.");
  }
  touch(transfer, ctx);
  return { result: { transfer }, affectedIds: [id] };
}

export function deleteTransfer(data: Json, id: string, ctx: Ctx): MutationResult {
  const transfer = findOr404(data.transfers, id, "Transferência");
  data.transfers = data.transfers.filter((t: Json) => t.id !== id);
  addTombstone(data, id, ctx);
  return { result: { deleted: transfer }, affectedIds: [id] };
}

// --- Categorias ---

const CATEGORY_GROUPS = ["Essencial", "Estilo de Vida", "Investimentos e Dívidas", "Renda", "Personalizado"];

export function createCategory(data: Json, body: Json, ctx: Ctx): MutationResult {
  if (typeof body.name !== "string" || !body.name.trim()) throw bad('"name" é obrigatório.');
  if (body.name.trim().length > 60) throw bad('"name" deve ter no máximo 60 caracteres.');
  const kind = requireType(body.kind ?? body.type);
  const group = body.group ?? (kind === "income" ? "Renda" : "Personalizado");
  if (!CATEGORY_GROUPS.includes(group)) {
    throw bad(`"group" deve ser um de: ${CATEGORY_GROUPS.join(", ")}.`);
  }
  const duplicate = data.categories.some(
    (c: Json) => c.kind === kind && c.name.trim().toLowerCase() === body.name.trim().toLowerCase(),
  );
  if (duplicate) {
    throw new ApiError(409, "duplicate_category", `Já existe uma categoria "${body.name.trim()}" desse tipo.`);
  }
  const category: Json = {
    id: `cat_${ctx.newId()}`,
    name: body.name.trim(),
    emoji: typeof body.emoji === "string" && body.emoji ? body.emoji.slice(0, 8) : "🏷️",
    group,
    kind,
    isArchived: false,
    isSystem: false,
  };
  if (typeof body.color === "string") category.color = body.color;
  touch(category, ctx);
  data.categories.push(category);
  return { result: { category }, affectedIds: [category.id], status: 201 };
}

export function patchCategory(data: Json, id: string, body: Json, ctx: Ctx): MutationResult {
  const category = findOr404(data.categories, id, "Categoria");
  if (category.isSystem) {
    // Categoria de sistema sustenta regras do app (ex.: pagamento de fatura).
    if (body.name !== undefined && body.name !== category.name) {
      throw new ApiError(409, "system_category_protected", "Categoria de sistema não pode ser renomeada.");
    }
    if (body.kind !== undefined || body.type !== undefined) {
      throw new ApiError(409, "system_category_protected", "Categoria de sistema não pode mudar de tipo.");
    }
    if (body.is_archived === true) {
      throw new ApiError(409, "system_category_protected", "Categoria de sistema não pode ser arquivada.");
    }
  }
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim()) throw bad('"name" inválido.');
    category.name = body.name.trim();
  }
  if (body.emoji !== undefined && typeof body.emoji === "string") category.emoji = body.emoji.slice(0, 8);
  if (body.color !== undefined) category.color = body.color;
  if (body.group !== undefined) {
    if (!CATEGORY_GROUPS.includes(body.group)) throw bad('"group" inválido.');
    category.group = body.group;
  }
  if (body.is_archived !== undefined) category.isArchived = !!body.is_archived;
  // kind não muda via API: trocaria o sentido de todo o histórico.
  touch(category, ctx);
  return { result: { category }, affectedIds: [id] };
}

/**
 * Exclui categoria replicando deleteCategory do app: referências viram ""
 * e orçamentos da categoria são removidos. Categoria de sistema: proibido.
 * Prefira arquivar (PATCH is_archived=true) — exclusão é destrutiva.
 */
export function deleteCategory(data: Json, id: string, ctx: Ctx): MutationResult {
  const category = findOr404(data.categories, id, "Categoria");
  if (category.isSystem) {
    throw new ApiError(409, "system_category_protected", "Categoria de sistema não pode ser excluída.");
  }
  let reassigned = 0;
  for (const list of [data.transactions, data.creditCardTransactions, data.recurringRules]) {
    for (const item of list) {
      if (item.categoryId === id) { item.categoryId = ""; reassigned++; }
    }
  }
  const budgetsRemoved = data.budgets.filter((b: Json) => b.categoryId === id).length;
  data.budgets = data.budgets.filter((b: Json) => b.categoryId !== id);
  data.categories = data.categories.filter((c: Json) => c.id !== id);
  addTombstone(data, id, ctx);
  return {
    result: { deleted: category, references_cleared: reassigned, budgets_removed: budgetsRemoved },
    affectedIds: [id],
  };
}

// --- Contas ---

export function createAccount(data: Json, body: Json, ctx: Ctx): MutationResult {
  if (typeof body.name !== "string" || !body.name.trim()) throw bad('"name" é obrigatório.');
  const type = body.type ?? "bank";
  if (!["cash", "bank", "wallet", "other"].includes(type)) throw bad('"type" de conta inválido.');
  const initial = body.initial_balance === undefined ? 0 : Number(body.initial_balance);
  if (!Number.isFinite(initial)) throw bad('"initial_balance" deve ser número.');
  const account: Json = {
    id: ctx.newId(),
    name: body.name.trim(),
    type,
    initialBalance: round2(initial),
    isDefault: false,
    createdAt: ctx.now,
  };
  if (typeof body.color === "string") account.color = body.color;
  touch(account, ctx);
  data.accounts.push(account);
  return { result: { account: { ...account, balance: account.initialBalance } }, affectedIds: [account.id], status: 201 };
}

export function patchAccount(data: Json, id: string, body: Json, ctx: Ctx): MutationResult {
  const account = findOr404(data.accounts, id, "Conta");
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim()) throw bad('"name" inválido.');
    account.name = body.name.trim();
  }
  if (body.type !== undefined) {
    if (!["cash", "bank", "wallet", "other"].includes(body.type)) throw bad('"type" de conta inválido.');
    account.type = body.type;
  }
  if (body.color !== undefined) account.color = body.color;
  if (body.initial_balance !== undefined) {
    // Permitido (controle total), mas muda todos os saldos históricos.
    const initial = Number(body.initial_balance);
    if (!Number.isFinite(initial)) throw bad('"initial_balance" deve ser número.');
    account.initialBalance = round2(initial);
  }
  touch(account, ctx);
  return {
    result: { account: { ...account, balance: accountBalances(data)[id] } },
    affectedIds: [id],
  };
}

/** Replica as travas de deleteAccount do app. */
export function deleteAccount(data: Json, id: string, ctx: Ctx): MutationResult {
  const account = findOr404(data.accounts, id, "Conta");
  if (account.isDefault) {
    throw new ApiError(409, "default_account_protected", "Conta padrão do sistema não pode ser excluída.");
  }
  const hasRefs =
    data.transactions.some((t: Json) => t.accountId === id) ||
    data.transfers.some((t: Json) => t.fromAccountId === id || t.toAccountId === id) ||
    data.recurringRules.some((r: Json) => r.accountId === id);
  if (hasRefs) {
    throw new ApiError(409, "account_in_use", "Conta com movimentações/regras vinculadas não pode ser excluída (mesma regra do app).");
  }
  data.accounts = data.accounts.filter((a: Json) => a.id !== id);
  addTombstone(data, id, ctx);
  return { result: { deleted: account }, affectedIds: [id] };
}

// --- Cartões ---

function validateCardFields(body: Json, card: Json): Json {
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim()) throw bad('"name" inválido.');
    card.name = body.name.trim();
  }
  if (body.limit !== undefined) {
    const limit = Number(body.limit);
    if (!Number.isFinite(limit) || limit < 0) throw bad('"limit" deve ser número >= 0.');
    card.limit = round2(limit);
  }
  for (const [field, prop] of [["closing_day", "closingDay"], ["due_day", "dueDay"]] as const) {
    if (body[field] !== undefined) {
      const d = Number(body[field]);
      if (!Number.isInteger(d) || d < 1 || d > 31) throw bad(`"${field}" deve ser 1-31.`);
      card[prop] = d;
    }
  }
  if (body.color !== undefined) card.color = body.color;
  if (body.default_payment_account_id !== undefined) {
    card.defaultPaymentAccountId = body.default_payment_account_id || undefined;
  }
  return card;
}

export function createCard(data: Json, body: Json, ctx: Ctx): MutationResult {
  if (typeof body.name !== "string" || !body.name.trim()) throw bad('"name" é obrigatório.');
  if (body.closing_day === undefined || body.due_day === undefined) {
    throw bad('"closing_day" e "due_day" são obrigatórios.');
  }
  const card = validateCardFields(body, {
    id: ctx.newId(),
    name: body.name.trim(),
    limit: 0,
    createdAt: ctx.now,
  });
  touch(card, ctx);
  data.creditCards.push(card);
  return { result: { card: cardView(data, card, ctx) }, affectedIds: [card.id], status: 201 };
}

export function patchCard(data: Json, id: string, body: Json, ctx: Ctx): MutationResult {
  const card = findOr404(data.creditCards, id, "Cartão");
  validateCardFields(body, card);
  touch(card, ctx);
  return { result: { card: cardView(data, card, ctx) }, affectedIds: [id] };
}

/** Replica deleteCreditCard do app (cascata em transações e faturas do cartão). */
export function deleteCard(data: Json, id: string, ctx: Ctx): MutationResult {
  const card = findOr404(data.creditCards, id, "Cartão");
  const txRemoved = data.creditCardTransactions.filter((t: Json) => t.cardId === id);
  const invRemoved = data.creditCardInvoices.filter((i: Json) => i.cardId === id);
  data.creditCards = data.creditCards.filter((c: Json) => c.id !== id);
  data.creditCardTransactions = data.creditCardTransactions.filter((t: Json) => t.cardId !== id);
  data.creditCardInvoices = data.creditCardInvoices.filter((i: Json) => i.cardId !== id);
  // Regras recorrentes apontando para o cartão ficariam órfãs: desativa.
  let rulesDeactivated = 0;
  for (const rule of data.recurringRules) {
    if (rule.accountId === id && rule.isActive) { rule.isActive = false; rulesDeactivated++; }
  }
  addTombstone(data, id, ctx);
  for (const t of txRemoved) addTombstone(data, t.id, ctx);
  return {
    result: {
      deleted: card,
      card_transactions_removed: txRemoved.length,
      invoices_removed: invRemoved.length,
      recurring_rules_deactivated: rulesDeactivated,
    },
    affectedIds: [id, ...txRemoved.map((t: Json) => t.id)],
  };
}

// --- Orçamentos ---

export function createBudget(data: Json, body: Json, ctx: Ctx): MutationResult {
  const category = resolveCategory(data, body, "expense");
  const { month0, year } = parseMonthYear(body.month, body.year, ctx);
  const limit = requireAmount(body.amount_limit ?? body.amount, "amount_limit");
  const alert = body.alert_at_percent === undefined ? 80 : Number(body.alert_at_percent);
  if (!Number.isFinite(alert) || alert < 1 || alert > 100) {
    throw bad('"alert_at_percent" deve ser 1-100.');
  }
  // Igual ao addBudget do app: substitui orçamento da mesma categoria/mês.
  const replaced = data.budgets.find(
    (b: Json) => b.categoryId === category.id && b.month === month0 && b.year === year,
  );
  data.budgets = data.budgets.filter((b: Json) => b !== replaced);
  const budget: Json = {
    id: ctx.newId(),
    month: month0,
    year,
    categoryId: category.id,
    amountLimit: limit,
    alertAtPercent: alert,
    createdAt: ctx.now,
  };
  touch(budget, ctx);
  data.budgets.push(budget);
  return {
    result: { budget: budgetViews(data, month0, year).find((b) => b.id === budget.id) },
    affectedIds: [budget.id],
    status: 201,
  };
}

export function patchBudget(data: Json, id: string, body: Json, ctx: Ctx): MutationResult {
  const budget = findOr404(data.budgets, id, "Orçamento");
  if (body.amount_limit !== undefined || body.amount !== undefined) {
    budget.amountLimit = requireAmount(body.amount_limit ?? body.amount, "amount_limit");
  }
  if (body.alert_at_percent !== undefined) {
    const alert = Number(body.alert_at_percent);
    if (!Number.isFinite(alert) || alert < 1 || alert > 100) throw bad('"alert_at_percent" deve ser 1-100.');
    budget.alertAtPercent = alert;
  }
  if (body.category_id !== undefined || body.category_name !== undefined) {
    budget.categoryId = resolveCategory(data, body, "expense").id;
  }
  if (body.month !== undefined || body.year !== undefined) {
    const { month0, year } = parseMonthYear(
      body.month ?? budget.month + 1,
      body.year ?? budget.year,
      ctx,
    );
    budget.month = month0;
    budget.year = year;
  }
  touch(budget, ctx);
  return {
    result: { budget: budgetViews(data, budget.month, budget.year).find((b) => b.id === id) },
    affectedIds: [id],
  };
}

export function deleteBudget(data: Json, id: string, ctx: Ctx): MutationResult {
  const budget = findOr404(data.budgets, id, "Orçamento");
  data.budgets = data.budgets.filter((b: Json) => b.id !== id);
  addTombstone(data, id, ctx);
  return { result: { deleted: { ...budget, month: budget.month + 1 } }, affectedIds: [id] };
}

// --- Metas ---

export function goalView(goal: Json): Json {
  return {
    ...goal,
    remaining: round2(Math.max(0, goal.targetAmount - goal.currentAmount)),
    percent_complete: goal.targetAmount > 0
      ? round2((goal.currentAmount / goal.targetAmount) * 100)
      : null,
  };
}

export function createGoal(data: Json, body: Json, ctx: Ctx): MutationResult {
  if (typeof body.title !== "string" || !body.title.trim()) throw bad('"title" é obrigatório.');
  const goal: Json = {
    id: ctx.newId(),
    title: body.title.trim(),
    targetAmount: requireAmount(body.target_amount, "target_amount"),
    currentAmount: body.current_amount === undefined ? 0 : round2(Number(body.current_amount) || 0),
    monthlyContribution: body.monthly_contribution === undefined
      ? 0
      : round2(Number(body.monthly_contribution) || 0),
    startDate: body.start_date === undefined ? ctx.today : requireDate(body.start_date, ctx, "start_date", 10),
    isArchived: false,
    createdAt: ctx.now,
  };
  if (goal.currentAmount < 0 || goal.monthlyContribution < 0) throw bad("Valores da meta não podem ser negativos.");
  const description = optionalDescription(body.description);
  if (description) goal.description = description;
  if (body.deadline) goal.deadline = requireDate(body.deadline, ctx, "deadline", 10);
  if (typeof body.color === "string") goal.color = body.color;
  if (body.linked_account_id) goal.linkedAccountId = body.linked_account_id;
  if (body.linked_investment_account_id) goal.linkedInvestmentAccountId = body.linked_investment_account_id;
  touch(goal, ctx);
  data.goals.unshift(goal);
  return { result: { goal: goalView(goal) }, affectedIds: [goal.id], status: 201 };
}

export function patchGoal(data: Json, id: string, body: Json, ctx: Ctx): MutationResult {
  const goal = findOr404(data.goals, id, "Meta");
  if (body.title !== undefined) {
    if (typeof body.title !== "string" || !body.title.trim()) throw bad('"title" inválido.');
    goal.title = body.title.trim();
  }
  if (body.target_amount !== undefined) goal.targetAmount = requireAmount(body.target_amount, "target_amount");
  if (body.current_amount !== undefined) {
    const v = Number(body.current_amount);
    if (!Number.isFinite(v) || v < 0) throw bad('"current_amount" deve ser >= 0.');
    goal.currentAmount = round2(v);
  }
  if (body.monthly_contribution !== undefined) {
    const v = Number(body.monthly_contribution);
    if (!Number.isFinite(v) || v < 0) throw bad('"monthly_contribution" deve ser >= 0.');
    goal.monthlyContribution = round2(v);
  }
  if (body.description !== undefined) {
    const d = optionalDescription(body.description);
    if (d) goal.description = d; else delete goal.description;
  }
  if (body.deadline !== undefined) {
    if (body.deadline === null) delete goal.deadline;
    else goal.deadline = requireDate(body.deadline, ctx, "deadline", 10);
  }
  if (body.is_archived !== undefined) goal.isArchived = !!body.is_archived;
  if (body.color !== undefined) goal.color = body.color;
  touch(goal, ctx);
  return { result: { goal: goalView(goal) }, affectedIds: [id] };
}

export function deleteGoal(data: Json, id: string, ctx: Ctx): MutationResult {
  const goal = findOr404(data.goals, id, "Meta");
  data.goals = data.goals.filter((g: Json) => g.id !== id);
  addTombstone(data, id, ctx);
  return { result: { deleted: goal }, affectedIds: [id] };
}

/** Replica addValueToGoal. */
export function contributeGoal(data: Json, id: string, body: Json, ctx: Ctx): MutationResult {
  const goal = findOr404(data.goals, id, "Meta");
  const amount = requireAmount(body.amount);
  goal.currentAmount = round2(goal.currentAmount + amount);
  touch(goal, ctx);
  return { result: { goal: goalView(goal) }, affectedIds: [id] };
}

// --- Dívidas (contas a pagar modeladas no app) ---

export function debtView(debt: Json): Json {
  return {
    ...debt,
    remaining: round2(Math.max(0, debt.totalAmount - debt.paidAmount)),
    percent_paid: debt.totalAmount > 0
      ? round2((debt.paidAmount / debt.totalAmount) * 100)
      : null,
  };
}

export function createDebt(data: Json, body: Json, ctx: Ctx): MutationResult {
  if (typeof body.title !== "string" || !body.title.trim()) throw bad('"title" é obrigatório.');
  const debt: Json = {
    id: ctx.newId(),
    title: body.title.trim(),
    totalAmount: requireAmount(body.total_amount, "total_amount"),
    paidAmount: body.paid_amount === undefined ? 0 : round2(Number(body.paid_amount) || 0),
    monthlyPayment: body.monthly_payment === undefined ? 0 : round2(Number(body.monthly_payment) || 0),
    startDate: body.start_date === undefined ? ctx.today : requireDate(body.start_date, ctx, "start_date", 10),
    isSettled: false,
    createdAt: ctx.now,
  };
  if (debt.paidAmount < 0 || debt.monthlyPayment < 0) throw bad("Valores da dívida não podem ser negativos.");
  if (debt.paidAmount >= debt.totalAmount) {
    debt.paidAmount = debt.totalAmount;
    debt.isSettled = true;
  }
  const description = optionalDescription(body.description);
  if (description) debt.description = description;
  if (typeof body.creditor === "string" && body.creditor.trim()) debt.creditor = body.creditor.trim();
  if (body.due_date) debt.dueDate = requireDate(body.due_date, ctx, "due_date", 10);
  touch(debt, ctx);
  data.debts.unshift(debt);
  return { result: { debt: debtView(debt) }, affectedIds: [debt.id], status: 201 };
}

export function patchDebt(data: Json, id: string, body: Json, ctx: Ctx): MutationResult {
  const debt = findOr404(data.debts, id, "Dívida");
  if (body.title !== undefined) {
    if (typeof body.title !== "string" || !body.title.trim()) throw bad('"title" inválido.');
    debt.title = body.title.trim();
  }
  if (body.total_amount !== undefined) debt.totalAmount = requireAmount(body.total_amount, "total_amount");
  if (body.paid_amount !== undefined) {
    const v = Number(body.paid_amount);
    if (!Number.isFinite(v) || v < 0) throw bad('"paid_amount" deve ser >= 0.');
    debt.paidAmount = round2(v);
  }
  if (body.monthly_payment !== undefined) {
    const v = Number(body.monthly_payment);
    if (!Number.isFinite(v) || v < 0) throw bad('"monthly_payment" deve ser >= 0.');
    debt.monthlyPayment = round2(v);
  }
  if (body.creditor !== undefined) debt.creditor = body.creditor || undefined;
  if (body.description !== undefined) {
    const d = optionalDescription(body.description);
    if (d) debt.description = d; else delete debt.description;
  }
  if (body.due_date !== undefined) {
    if (body.due_date === null) delete debt.dueDate;
    else debt.dueDate = requireDate(body.due_date, ctx, "due_date", 10);
  }
  if (body.is_settled !== undefined) debt.isSettled = !!body.is_settled;
  else debt.isSettled = debt.paidAmount >= debt.totalAmount;
  if (debt.paidAmount > debt.totalAmount) debt.paidAmount = debt.totalAmount;
  touch(debt, ctx);
  return { result: { debt: debtView(debt) }, affectedIds: [id] };
}

export function deleteDebt(data: Json, id: string, ctx: Ctx): MutationResult {
  const debt = findOr404(data.debts, id, "Dívida");
  data.debts = data.debts.filter((d: Json) => d.id !== id);
  addTombstone(data, id, ctx);
  return { result: { deleted: debt }, affectedIds: [id] };
}

/** Replica payDebt: transação cat_debt opcional + paidAmount com teto. */
export function payDebt(data: Json, id: string, body: Json, ctx: Ctx): MutationResult {
  const debt = findOr404(data.debts, id, "Dívida");
  if (debt.isSettled) throw new ApiError(409, "debt_already_settled", "Esta dívida já está quitada.");
  const amount = requireAmount(body.amount);
  const affected = [id];
  let tx: Json | null = null;
  if (body.account_id !== undefined || body.account_name !== undefined) {
    const account = resolveAccount(data, body);
    tx = {
      id: ctx.newId(),
      type: "expense",
      amount,
      date: body.date === undefined ? ctx.today : requireDate(body.date, ctx),
      categoryId: "cat_debt",
      accountId: account.id,
      description: `Pgto Dívida - ${debt.title}`,
      createdAt: ctx.now,
    };
    touch(tx, ctx);
    data.transactions.unshift(tx);
    affected.push(tx.id);
  }
  const newPaid = round2(debt.paidAmount + amount);
  debt.isSettled = newPaid >= debt.totalAmount;
  debt.paidAmount = Math.min(newPaid, debt.totalAmount);
  touch(debt, ctx);
  return { result: { debt: debtView(debt), payment_transaction: tx }, affectedIds: affected };
}

// --- Compras pendentes (notificações) ---

/**
 * Replica confirmPendingPurchase: Pix recebido -> entrada na conta;
 * compra no cartão -> parcelado (valor da notificação é o da parcela);
 * Pix enviado/compra em conta -> despesa. generatedKey = notif_<dedupeKey>.
 * Destino/categoria omitidos só são inferidos quando inequívocos
 * (categoria sugerida; conta/cartão único ou conta padrão).
 */
export function confirmPendingPurchase(data: Json, id: string, body: Json, ctx: Ctx): MutationResult {
  const purchase = findOr404(data.pendingPurchases, id, "Compra pendente");
  if (purchase.status !== "pending") {
    throw new ApiError(409, "pending_not_pending", `Compra pendente já está "${purchase.status}".`);
  }
  const generatedKey = `notif_${purchase.dedupeKey}`;
  const already = [...data.transactions, ...data.creditCardTransactions]
    .some((t: Json) => t.generatedKey === generatedKey);
  if (already) {
    throw new ApiError(409, "already_registered", "Esta compra já foi registrada (generatedKey existente).");
  }

  const type = purchase.direction === "income" ? "income" : "expense";
  let category: Json;
  if (body.category_id !== undefined || body.category_name !== undefined) {
    category = resolveCategory(data, body, type);
  } else if (purchase.suggestedCategoryId &&
             data.categories.some((c: Json) => c.id === purchase.suggestedCategoryId && c.kind === type)) {
    category = data.categories.find((c: Json) => c.id === purchase.suggestedCategoryId);
  } else {
    throw new ApiError(422, "category_required", "Informe category_id/category_name para confirmar.", {
      candidates: data.categories
        .filter((c: Json) => c.kind === type && !c.isArchived)
        .map((c: Json) => ({ id: c.id, name: c.name })),
    });
  }

  const affected = [id];
  let created: Json;

  if (purchase.direction !== "income" &&
      (body.card_id !== undefined || body.card_name !== undefined ||
       (purchase.kind === "purchase" && body.account_id === undefined && body.account_name === undefined))) {
    // Cartão (explícito, ou compra detectada sem conta informada)
    let card: Json;
    if (body.card_id !== undefined || body.card_name !== undefined) {
      card = resolveCard(data, body);
    } else if (data.creditCards.length === 1) {
      card = data.creditCards[0];
    } else {
      throw new ApiError(422, "card_required", "Informe card_id/card_name (ou account_id para registrar em conta).", {
        candidates: data.creditCards.map((c: Json) => ({ id: c.id, name: c.name })),
      });
    }
    const totalInstallments = body.installments === undefined
      ? (purchase.installments?.total || 1)
      : Number(body.installments);
    if (!Number.isInteger(totalInstallments) || totalInstallments < 1 || totalInstallments > 48) {
      throw bad('"installments" deve ser um inteiro entre 1 e 48.');
    }
    const total = round2(purchase.amount * totalInstallments);
    const parts = splitInstallments(total, totalInstallments);
    const txs: Json[] = parts.map((amount, i) => {
      const tx: Json = {
        id: ctx.newId(),
        cardId: card.id,
        amount,
        date: addMonthsClamped(purchase.date, i),
        categoryId: category.id,
        description: purchase.merchant,
        installment: { current: i + 1, total: totalInstallments },
        type: "purchase",
        createdAt: ctx.now + i,
        generatedKey,
      };
      touch(tx, ctx);
      return tx;
    });
    data.creditCardTransactions.unshift(...txs);
    created = { card_transactions: txs };
    affected.push(...txs.map((t) => t.id));
  } else {
    let account: Json;
    if (body.account_id !== undefined || body.account_name !== undefined) {
      account = resolveAccount(data, body);
    } else {
      const defaults = data.accounts.filter((a: Json) => a.isDefault);
      if (data.accounts.length === 1) account = data.accounts[0];
      else if (defaults.length === 1) account = defaults[0];
      else {
        throw new ApiError(422, "account_required", "Informe account_id/account_name.", {
          candidates: data.accounts.map((a: Json) => ({ id: a.id, name: a.name })),
        });
      }
    }
    const description = purchase.direction === "income"
      ? `Pix recebido de ${purchase.merchant}`
      : purchase.kind === "pix"
        ? `Pix enviado para ${purchase.merchant}`
        : purchase.merchant;
    const tx: Json = {
      id: ctx.newId(),
      type,
      amount: purchase.amount,
      date: purchase.date,
      categoryId: category.id,
      accountId: account.id,
      description,
      createdAt: ctx.now,
      generatedKey,
    };
    touch(tx, ctx);
    data.transactions.unshift(tx);
    created = { transaction: tx };
    affected.push(tx.id);
  }

  purchase.status = "confirmed";
  touch(purchase, ctx);
  return { result: { pending_purchase: purchase, ...created }, affectedIds: affected };
}

export function dismissPendingPurchase(data: Json, id: string, ctx: Ctx): MutationResult {
  const purchase = findOr404(data.pendingPurchases, id, "Compra pendente");
  if (purchase.status !== "pending") {
    throw new ApiError(409, "pending_not_pending", `Compra pendente já está "${purchase.status}".`);
  }
  purchase.status = "dismissed";
  touch(purchase, ctx);
  return { result: { pending_purchase: purchase }, affectedIds: [id] };
}

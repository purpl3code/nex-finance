// Edge Function `nex-api` — API REST do Nex Finance para o Muse.
//
// Auth: header `x-api-key: nex_live_...` (chave gerada no app via RPC
// create_api_key; aqui só o hash SHA-256 é consultado). NÃO aceita anon key
// nem JWT de usuário — por isso o deploy usa verify_jwt=false
// (supabase/config.toml / toggle no painel). CORS fechado de propósito:
// não é API para navegador.
//
// service_role: lida apenas do ambiente da função (SUPABASE_SERVICE_ROLE_KEY,
// injetada pelo Supabase) e usada via PostgREST/RPC neste servidor. Ela nunca
// sai daqui. Escritas passam pela RPC nex_api_commit (lock + CAS por
// revision/hash + snapshot + idempotência + auditoria numa transação); em
// conflito de revisão, relê e reaplica a mutação (até 3 tentativas).
//
// Rate limit em memória por chave (60 leituras/min, 20 escritas/min).
// Limitação v1: o contador é por isolate da função — com vários isolates o
// limite efetivo pode ser maior. Suficiente contra loop/abuso; um limite
// global exigiria tabela/contador no Postgres (ver supabase/README.md).

import {
  accountBalances,
  anticipateInvoice,
  ApiError,
  budgetViews,
  cardInvoice,
  cardView,
  categorySpending,
  cloneData,
  confirmPendingPurchase,
  contributeGoal,
  createAccount,
  createBudget,
  createCard,
  createCardTransaction,
  createCategory,
  createDebt,
  createGoal,
  createRecurring,
  createTransaction,
  createTransfer,
  type Ctx,
  debtView,
  deleteAccount,
  deleteBudget,
  deleteCard,
  deleteCardTransaction,
  deleteCategory,
  deleteDebt,
  deleteGoal,
  deleteRecurring,
  deleteTransaction,
  deleteTransfer,
  dismissPendingPurchase,
  goalView,
  type Json,
  monthlySummary,
  type MutationResult,
  nextOccurrence,
  normalizeData,
  parseMonthYear,
  patchAccount,
  patchBudget,
  patchCard,
  patchCardTransaction,
  patchCategory,
  patchDebt,
  patchGoal,
  patchRecurring,
  patchTransaction,
  patchTransfer,
  payDebt,
  payInvoice,
  SUPPORTED_SCHEMA_VERSIONS,
  toggleRecurring,
} from "./logic.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const MAX_BODY_BYTES = 64 * 1024;

// --- utilidades -----------------------------------------------------------

function jsonResponse(status: number, body: Json, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

function errorResponse(err: ApiError): Response {
  const error: Json = { code: err.code, message: err.message };
  if (err.details) error.details = err.details;
  return jsonResponse(err.status, { error });
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function rest(path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE_ROLE_KEY,
      authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  const parsed = text ? JSON.parse(text) : null;
  if (!res.ok) {
    console.error("PostgREST error", res.status, path, text.slice(0, 500));
    throw new ApiError(502, "upstream_error", "Erro ao acessar o banco de dados.");
  }
  return parsed;
}

function rpc(name: string, args: Json): Promise<any> {
  return rest(`rpc/${name}`, { method: "POST", body: JSON.stringify(args) });
}

// --- rate limit (memória, por isolate) ------------------------------------

const rateBuckets = new Map<string, number[]>();

function checkRateLimit(keyId: string, isWrite: boolean): void {
  const limit = isWrite ? 20 : 60;
  const bucketKey = `${keyId}:${isWrite ? "w" : "r"}`;
  const now = Date.now();
  const hits = (rateBuckets.get(bucketKey) ?? []).filter((t) => now - t < 60_000);
  if (hits.length >= limit) {
    throw new ApiError(429, "rate_limited", "Limite de requisições por minuto excedido para esta chave.");
  }
  hits.push(now);
  rateBuckets.set(bucketKey, hits);
}

// --- auth -----------------------------------------------------------------

interface ApiKeyRow {
  id: string;
  user_id: string;
  key_prefix: string;
  scopes: string[];
  last_used_at: string | null;
  revoked_at: string | null;
}

async function authenticate(req: Request): Promise<ApiKeyRow> {
  const apiKey = req.headers.get("x-api-key");
  if (!apiKey || !apiKey.startsWith("nex_live_")) {
    throw new ApiError(401, "invalid_api_key", "Header x-api-key ausente ou inválido.");
  }
  const hash = await sha256Hex(apiKey);
  const rows = await rest(
    `api_keys?key_hash=eq.${hash}&select=id,user_id,key_prefix,scopes,last_used_at,revoked_at`,
  );
  const row: ApiKeyRow | undefined = rows?.[0];
  if (!row || row.revoked_at) {
    throw new ApiError(401, "invalid_api_key", "Chave de API inválida ou revogada.");
  }
  // last_used_at no máximo 1x/min para não escrever a cada leitura.
  const last = row.last_used_at ? Date.parse(row.last_used_at) : 0;
  if (Date.now() - last > 60_000) {
    rest(`api_keys?id=eq.${row.id}`, {
      method: "PATCH",
      headers: { prefer: "return=minimal" },
      body: JSON.stringify({ last_used_at: new Date().toISOString() }),
    }).catch(() => {});
  }
  return row;
}

function requireScope(key: ApiKeyRow, scope: "read" | "write"): void {
  if (!key.scopes.includes(scope)) {
    throw new ApiError(403, "insufficient_scope", `Esta chave não tem escopo "${scope}".`);
  }
}

// --- documento ------------------------------------------------------------

interface DocRow {
  data: Json;
  revision: number;
  schema_version: number;
  updated_at: string;
  data_hash: string;
}

async function readDoc(userId: string): Promise<DocRow | null> {
  const rows = await rpc("nex_api_read", { p_user_id: userId });
  const row = rows?.[0];
  if (!row) return null;
  return { ...row, data: normalizeData(row.data) };
}

async function audit(entry: Json): Promise<void> {
  try {
    await rest("api_audit_log", {
      method: "POST",
      headers: { prefer: "return=minimal" },
      body: JSON.stringify(entry),
    });
  } catch {
    // Auditoria de leitura/erro é best-effort; a de escrita vai na RPC.
  }
}

function makeCtx(): Ctx {
  const now = Date.now();
  return {
    now,
    today: new Date(now).toISOString().slice(0, 10),
    newId: () => crypto.randomUUID(),
  };
}

// --- leituras -------------------------------------------------------------

function encodeCursor(createdAt: number, id: string): string {
  return btoa(JSON.stringify({ c: createdAt, i: id }))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeCursor(raw: string): { c: number; i: string } {
  try {
    const parsed = JSON.parse(atob(raw.replaceAll("-", "+").replaceAll("_", "/")));
    if (typeof parsed.c !== "number" || typeof parsed.i !== "string") throw new Error();
    return parsed;
  } catch {
    throw new ApiError(422, "validation_error", '"cursor" inválido.');
  }
}

function listTransactions(data: Json, params: URLSearchParams): Json {
  const from = params.get("from");
  const to = params.get("to");
  const type = params.get("type");
  const categoryId = params.get("category_id");
  const accountId = params.get("account_id");
  const q = params.get("q")?.toLowerCase();
  const includeCard = params.get("include") === "card";
  const limitRaw = Number(params.get("limit") ?? 50);
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50;

  let items: Json[] = data.transactions.map((t: Json) => ({ ...t, source: "account" }));
  if (includeCard) {
    items = items.concat(data.creditCardTransactions.map((t: Json) => ({
      ...t,
      source: "card",
      accountId: t.cardId,
      type: t.type === "refund" ? "income" : "expense",
      cardType: t.type ?? "purchase",
    })));
  }
  items = items.filter((t) =>
    (!from || t.date >= from) &&
    (!to || t.date <= to) &&
    (!type || t.type === type) &&
    (!categoryId || t.categoryId === categoryId) &&
    (!accountId || t.accountId === accountId) &&
    (!q || String(t.description ?? "").toLowerCase().includes(q))
  );
  items.sort((a, b) => b.createdAt - a.createdAt || String(b.id).localeCompare(String(a.id)));

  const cursorRaw = params.get("cursor");
  if (cursorRaw) {
    const cursor = decodeCursor(cursorRaw);
    items = items.filter((t) =>
      t.createdAt < cursor.c || (t.createdAt === cursor.c && String(t.id) < cursor.i)
    );
  }
  const page = items.slice(0, limit);
  const last = page[page.length - 1];
  return {
    transactions: page,
    next_cursor: items.length > limit && last ? encodeCursor(last.createdAt, last.id) : null,
  };
}

function handleRead(
  route: string[],
  params: URLSearchParams,
  doc: DocRow | null,
  key: ApiKeyRow,
  ctx: Ctx,
): Json {
  if (route.join("/") === "v1/health") {
    return {
      ok: true,
      revision: doc?.revision ?? 0,
      schema_version: doc?.schema_version ?? null,
      has_synced_data: !!doc,
      key_prefix: key.key_prefix,
      scopes: key.scopes,
    };
  }
  if (!doc) {
    throw new ApiError(409, "no_synced_data", "Nenhum dado sincronizado ainda. Abra o app logado para sincronizar antes de usar a API.");
  }
  const data = doc.data;
  const [v, resource, id, sub] = route;
  if (v !== "v1") throw new ApiError(404, "not_found", "Rota não encontrada.");

  switch (resource) {
    case "summary": {
      const { month0, year } = parseMonthYear(params.get("month"), params.get("year"), ctx);
      return { ...monthlySummary(data, month0, year, ctx), revision: doc.revision };
    }
    case "transactions": {
      if (id) {
        const tx = data.transactions.find((t: Json) => t.id === id);
        if (!tx) throw new ApiError(404, "not_found", "Transação não encontrada.");
        return { transaction: { ...tx, source: "account" } };
      }
      return listTransactions(data, params);
    }
    case "card-transactions": {
      if (id) {
        const tx = data.creditCardTransactions.find((t: Json) => t.id === id);
        if (!tx) throw new ApiError(404, "not_found", "Transação de cartão não encontrada.");
        return { card_transaction: tx };
      }
      const cardId = params.get("card_id");
      const items = data.creditCardTransactions
        .filter((t: Json) => !cardId || t.cardId === cardId)
        .sort((a: Json, b: Json) => b.createdAt - a.createdAt);
      return { card_transactions: items.slice(0, 200) };
    }
    case "categories":
      return { categories: data.categories };
    case "accounts": {
      const balances = accountBalances(data);
      const accounts = data.accounts.map((a: Json) => ({ ...a, balance: balances[a.id] ?? 0 }));
      if (id) {
        const account = accounts.find((a: Json) => a.id === id);
        if (!account) throw new ApiError(404, "not_found", "Conta não encontrada.");
        return { account };
      }
      return {
        accounts,
        total_balance: Math.round(accounts.reduce((s: number, a: Json) => s + a.balance, 0) * 100) / 100,
      };
    }
    case "cards": {
      if (!id) return { cards: data.creditCards.map((c: Json) => cardView(data, c, ctx)) };
      const card = data.creditCards.find((c: Json) => c.id === id);
      if (!card) throw new ApiError(404, "not_found", "Cartão não encontrado.");
      if (sub === "invoice") {
        const { month0, year } = params.get("month") || params.get("year")
          ? parseMonthYear(params.get("month"), params.get("year"), ctx)
          : (() => {
              const inv = cardView(data, card, ctx).current_invoice;
              return { month0: inv.month - 1, year: inv.year };
            })();
        return { invoice: cardInvoice(data, card, month0, year), card_name: card.name };
      }
      return { card: cardView(data, card, ctx) };
    }
    case "recurring": {
      const rules = data.recurringRules.map((r: Json) => ({
        ...r,
        next_occurrence: nextOccurrence(r, ctx),
        target_type: data.creditCards.some((c: Json) => c.id === r.accountId) ? "card" : "account",
      }));
      if (id) {
        const rule = rules.find((r: Json) => r.id === id);
        if (!rule) throw new ApiError(404, "not_found", "Regra recorrente não encontrada.");
        return { recurring_rule: rule };
      }
      return { recurring_rules: rules };
    }
    case "transfers": {
      const items = [...data.transfers].sort((a: Json, b: Json) => b.createdAt - a.createdAt);
      if (id) {
        const transfer = items.find((t: Json) => t.id === id);
        if (!transfer) throw new ApiError(404, "not_found", "Transferência não encontrada.");
        return { transfer };
      }
      return { transfers: items.slice(0, 200) };
    }
    case "budgets": {
      const { month0, year } = parseMonthYear(params.get("month"), params.get("year"), ctx);
      return { budgets: budgetViews(data, month0, year), month: month0 + 1, year };
    }
    case "goals":
      return { goals: data.goals.map(goalView) };
    case "debts":
      return { debts: data.debts.map(debtView) };
    case "pending-purchases": {
      const status = params.get("status") ?? "pending";
      const items = data.pendingPurchases
        .filter((p: Json) => status === "all" || p.status === status)
        .sort((a: Json, b: Json) => b.detectedAt - a.detectedAt);
      return { pending_purchases: items };
    }
    case "reports": {
      // Relatório por categoria do mês (direto + cartão, sem dupla contagem).
      if (id === "by-category") {
        const { month0, year } = parseMonthYear(params.get("month"), params.get("year"), ctx);
        const spending = categorySpending(data, month0, year);
        const categories = Object.entries(spending)
          .map(([categoryId, amount]) => ({
            category_id: categoryId,
            category_name: data.categories.find((c: Json) => c.id === categoryId)?.name ?? null,
            amount,
          }))
          .sort((a, b) => b.amount - a.amount);
        return { month: month0 + 1, year, categories };
      }
      throw new ApiError(404, "not_found", "Relatório não encontrado.");
    }
    default:
      throw new ApiError(404, "not_found", "Rota não encontrada.");
  }
}

// --- escritas -------------------------------------------------------------

type Mutator = (data: Json, ctx: Ctx) => MutationResult;

function routeMutation(
  method: string,
  route: string[],
  params: URLSearchParams,
  body: Json,
): { operation: string; mutate: Mutator } | null {
  const [v, resource, id, sub] = route;
  if (v !== "v1") return null;
  const key = `${method} ${resource}${id ? "/:id" : ""}${sub ? `/${sub}` : ""}`;
  const table: Record<string, { operation: string; mutate: Mutator }> = {
    "POST transactions": { operation: "transaction.create", mutate: (d, c) => createTransaction(d, body, c) },
    "PATCH transactions/:id": { operation: "transaction.update", mutate: (d, c) => patchTransaction(d, id, body, c) },
    "DELETE transactions/:id": { operation: "transaction.delete", mutate: (d, c) => deleteTransaction(d, id, c) },
    "POST card-transactions": { operation: "card_transaction.create", mutate: (d, c) => createCardTransaction(d, body, c) },
    "PATCH card-transactions/:id": { operation: "card_transaction.update", mutate: (d, c) => patchCardTransaction(d, id, body, c) },
    "DELETE card-transactions/:id": { operation: "card_transaction.delete", mutate: (d, c) => deleteCardTransaction(d, id, params.get("scope"), c) },
    "POST cards/:id/anticipate": { operation: "invoice.anticipate", mutate: (d, c) => anticipateInvoice(d, id, body, c) },
    "POST cards": { operation: "card.create", mutate: (d, c) => createCard(d, body, c) },
    "PATCH cards/:id": { operation: "card.update", mutate: (d, c) => patchCard(d, id, body, c) },
    "DELETE cards/:id": { operation: "card.delete", mutate: (d, c) => deleteCard(d, id, c) },
    "POST recurring": { operation: "recurring.create", mutate: (d, c) => createRecurring(d, body, c) },
    "PATCH recurring/:id": { operation: "recurring.update", mutate: (d, c) => patchRecurring(d, id, body, c) },
    "DELETE recurring/:id": { operation: "recurring.delete", mutate: (d, c) => deleteRecurring(d, id, c) },
    "POST recurring/:id/toggle": { operation: "recurring.toggle", mutate: (d, c) => toggleRecurring(d, id, c) },
    "POST transfers": { operation: "transfer.create", mutate: (d, c) => createTransfer(d, body, c) },
    "PATCH transfers/:id": { operation: "transfer.update", mutate: (d, c) => patchTransfer(d, id, body, c) },
    "DELETE transfers/:id": { operation: "transfer.delete", mutate: (d, c) => deleteTransfer(d, id, c) },
    "POST categories": { operation: "category.create", mutate: (d, c) => createCategory(d, body, c) },
    "PATCH categories/:id": { operation: "category.update", mutate: (d, c) => patchCategory(d, id, body, c) },
    "DELETE categories/:id": { operation: "category.delete", mutate: (d, c) => deleteCategory(d, id, c) },
    "POST accounts": { operation: "account.create", mutate: (d, c) => createAccount(d, body, c) },
    "PATCH accounts/:id": { operation: "account.update", mutate: (d, c) => patchAccount(d, id, body, c) },
    "DELETE accounts/:id": { operation: "account.delete", mutate: (d, c) => deleteAccount(d, id, c) },
    "POST budgets": { operation: "budget.create", mutate: (d, c) => createBudget(d, body, c) },
    "PATCH budgets/:id": { operation: "budget.update", mutate: (d, c) => patchBudget(d, id, body, c) },
    "DELETE budgets/:id": { operation: "budget.delete", mutate: (d, c) => deleteBudget(d, id, c) },
    "POST goals": { operation: "goal.create", mutate: (d, c) => createGoal(d, body, c) },
    "PATCH goals/:id": { operation: "goal.update", mutate: (d, c) => patchGoal(d, id, body, c) },
    "DELETE goals/:id": { operation: "goal.delete", mutate: (d, c) => deleteGoal(d, id, c) },
    "POST goals/:id/contribute": { operation: "goal.contribute", mutate: (d, c) => contributeGoal(d, id, body, c) },
    "POST debts": { operation: "debt.create", mutate: (d, c) => createDebt(d, body, c) },
    "PATCH debts/:id": { operation: "debt.update", mutate: (d, c) => patchDebt(d, id, body, c) },
    "DELETE debts/:id": { operation: "debt.delete", mutate: (d, c) => deleteDebt(d, id, c) },
    "POST debts/:id/pay": { operation: "debt.pay", mutate: (d, c) => payDebt(d, id, body, c) },
    "POST pending-purchases/:id/confirm": { operation: "pending.confirm", mutate: (d, c) => confirmPendingPurchase(d, id, body, c) },
    "POST pending-purchases/:id/dismiss": { operation: "pending.dismiss", mutate: (d, c) => dismissPendingPurchase(d, id, c) },
  };
  // POST /v1/cards/:id/invoice/pay -> route = [v1, cards, :id, invoice] + pay
  if (method === "POST" && resource === "cards" && sub === "invoice" && route[4] === "pay") {
    return { operation: "invoice.pay", mutate: (d, c) => payInvoice(d, id, body, c) };
  }
  return table[key] ?? null;
}

async function executeWrite(
  req: Request,
  route: string[],
  params: URLSearchParams,
  rawBody: string,
  body: Json,
  key: ApiKeyRow,
): Promise<Response> {
  const routed = routeMutation(req.method, route, params, body);
  if (!routed) throw new ApiError(404, "not_found", "Rota não encontrada.");

  const idempotencyKey = req.headers.get("idempotency-key");
  if (idempotencyKey && idempotencyKey.length > 200) {
    throw new ApiError(422, "validation_error", "Idempotency-Key muito longa.");
  }
  const requestHash = await sha256Hex(
    `${req.method} /${route.join("/")}?${params.toString()}\n${rawBody}`,
  );

  // Replay rápido (a RPC também garante atomicamente em corrida).
  if (idempotencyKey) {
    const rows = await rest(
      `api_idempotency?api_key_id=eq.${key.id}&idempotency_key=eq.${encodeURIComponent(idempotencyKey)}` +
        `&select=request_hash,response_status,response,expires_at`,
    );
    const existing = rows?.[0];
    if (existing && Date.parse(existing.expires_at) > Date.now()) {
      if (existing.request_hash !== requestHash) {
        throw new ApiError(409, "idempotency_conflict", "Idempotency-Key já usada com outro payload.");
      }
      await audit({
        user_id: key.user_id, api_key_id: key.id, method: req.method,
        endpoint: `/${route.join("/")}`, operation: routed.operation,
        status_code: existing.response_status, idempotency_key: idempotencyKey,
        detail: { idempotent_replay: true },
      });
      return jsonResponse(existing.response_status, existing.response);
    }
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await readDoc(key.user_id);
    if (!doc) {
      throw new ApiError(409, "no_synced_data", "Nenhum dado sincronizado ainda. Abra o app logado para sincronizar antes de escrever.");
    }
    if (!SUPPORTED_SCHEMA_VERSIONS.includes(doc.schema_version)) {
      throw new ApiError(
        409,
        "schema_too_new",
        `schema_version ${doc.schema_version} não é suportado por esta API (suporta ${SUPPORTED_SCHEMA_VERSIONS.join(", ")}). Atualize a Edge Function.`,
      );
    }
    const ctx = makeCtx();
    const newData = cloneData(doc.data);
    const { result, affectedIds, status } = routed.mutate(newData, ctx);
    const responseStatus = status ?? 200;
    const responseBody: Json = { ...result, revision: doc.revision + 1 };

    const rows = await rpc("nex_api_commit", {
      p_user_id: key.user_id,
      p_api_key_id: key.id,
      p_expected_revision: doc.revision,
      p_expected_data_hash: doc.data_hash,
      p_new_data: newData,
      p_operation: routed.operation,
      p_endpoint: `/${route.join("/")}`,
      p_method: req.method,
      p_affected_ids: affectedIds,
      p_idempotency_key: idempotencyKey,
      p_request_hash: requestHash,
      p_response_status: responseStatus,
      p_response: responseBody,
    });
    const outcome = rows?.[0];
    if (!outcome) throw new ApiError(502, "upstream_error", "Commit sem resposta do banco.");
    switch (outcome.outcome) {
      case "committed":
        return jsonResponse(responseStatus, responseBody);
      case "idempotent_replay":
        return jsonResponse(outcome.response_status, outcome.response);
      case "idempotency_conflict":
        throw new ApiError(409, "idempotency_conflict", "Idempotency-Key já usada com outro payload.");
      case "schema_too_new":
        throw new ApiError(409, "schema_too_new", "schema_version do documento não suportado por esta API.");
      case "not_found":
        throw new ApiError(409, "no_synced_data", "Nenhum dado sincronizado ainda.");
      case "conflict":
        continue; // alguém escreveu no meio: relê e reaplica
      default:
        throw new ApiError(502, "upstream_error", `Resultado inesperado do commit: ${outcome.outcome}`);
    }
  }
  throw new ApiError(409, "revision_conflict", "O documento mudou durante a escrita (app sincronizando?). Tente de novo.");
}

// --- entrada --------------------------------------------------------------

Deno.serve(async (req: Request): Promise<Response> => {
  const url = new URL(req.url);
  // /functions/v1/nex-api/v1/... -> route = [v1, ...]
  const parts = url.pathname.split("/").filter(Boolean);
  const fnIndex = parts.indexOf("nex-api");
  const route = (fnIndex >= 0 ? parts.slice(fnIndex + 1) : parts).map(decodeURIComponent);
  const isWrite = req.method !== "GET";
  let key: ApiKeyRow | null = null;

  try {
    if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
      throw new ApiError(500, "server_misconfigured", "Edge Function sem SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY.");
    }
    if (req.method === "OPTIONS") {
      // CORS fechado: sem Access-Control-Allow-Origin, navegador não usa.
      return jsonResponse(405, { error: { code: "method_not_allowed", message: "CORS não habilitado." } });
    }
    key = await authenticate(req);
    checkRateLimit(key.id, isWrite);
    requireScope(key, isWrite ? "write" : "read");

    if (!isWrite) {
      const doc = await readDoc(key.user_id);
      const result = handleRead(route, url.searchParams, doc, key, makeCtx());
      await audit({
        user_id: key.user_id, api_key_id: key.id, method: req.method,
        endpoint: `/${route.join("/")}`, operation: "read", status_code: 200,
        detail: { revision: doc?.revision ?? null },
      });
      return jsonResponse(200, result);
    }

    const rawBody = await req.text();
    if (new TextEncoder().encode(rawBody).length > MAX_BODY_BYTES) {
      throw new ApiError(413, "payload_too_large", "Payload acima de 64 KB.");
    }
    let body: Json = {};
    if (rawBody.trim()) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        throw new ApiError(400, "invalid_json", "Corpo da requisição não é JSON válido.");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new ApiError(400, "invalid_json", "Corpo deve ser um objeto JSON.");
      }
    }
    return await executeWrite(req, route, url.searchParams, rawBody, body, key);
  } catch (err) {
    if (err instanceof ApiError) {
      if (key && err.status !== 429) {
        await audit({
          user_id: key.user_id, api_key_id: key.id, method: req.method,
          endpoint: `/${route.join("/")}`,
          operation: isWrite ? "write_error" : "read_error",
          status_code: err.status,
          idempotency_key: req.headers.get("idempotency-key"),
          detail: { error_code: err.code },
        });
      }
      const headers: Record<string, string> = err.status === 429 ? { "retry-after": "60" } : {};
      return new Response(JSON.stringify({
        error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) },
      }), { status: err.status, headers: { "content-type": "application/json", ...headers } });
    }
    console.error("nex-api internal error", err);
    return errorResponse(new ApiError(500, "internal_error", "Erro interno da API."));
  }
});

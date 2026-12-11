/**
 * notificationParser.ts — Parser de notificações de compra do cartão
 *
 * Converte o texto de uma notificação de banco (ex.: "Compra aprovada
 * em IFOOD R$ 45,90") em uma compra estruturada, pronta para virar
 * PendingPurchase. 100% local, sem envio de dados para fora do celular.
 *
 * Os pacotes e os formatos seguem a mesma lista de bancos do
 * utils/pdfParser.ts (Nubank, Itaú, Bradesco, Santander, C6, Inter,
 * BTG, XP, Caixa, Mercado Pago).
 */

import type { BankId } from './pdfParser';

export interface ParsedNotificationPurchase {
  amount: number;
  merchant: string;
  date: string; // YYYY-MM-DD (data da notificação)
  installments?: { current: number; total: number };
  bankId: BankId;
  bankName: string;
  dedupeKey: string;
  rawText: string;
}

/** Pacotes Android dos apps de banco monitorados (nada de SMS). */
export const BANK_PACKAGES: Record<string, { bankId: BankId; bankName: string }> = {
  'com.nu.production': { bankId: 'nubank', bankName: 'Nubank' },
  'com.itau': { bankId: 'itau', bankName: 'Itaú' },
  'com.bradesco': { bankId: 'bradesco', bankName: 'Bradesco' },
  'com.santander.app': { bankId: 'santander', bankName: 'Santander' },
  'com.c6bank.app': { bankId: 'c6', bankName: 'C6 Bank' },
  'br.com.intermedium': { bankId: 'inter', bankName: 'Inter' },
  'br.com.btgpactual.wealth': { bankId: 'btg', bankName: 'BTG Pactual' },
  'br.com.xp.investimentos': { bankId: 'xp', bankName: 'XP' },
  'br.com.gabba.Caixa': { bankId: 'caixa', bankName: 'Caixa' },
  'com.mercadopago.wallet': { bankId: 'mercadopago', bankName: 'Mercado Pago' },
};

export function isBankPackage(packageName: string): boolean {
  return packageName in BANK_PACKAGES;
}

/** Textos que NÃO são compra (pagamentos, faturas, Pix recebido, saldo...). */
const SKIP_PATTERNS = [
  'pagamento recebido', 'pagamento efetuado', 'pagamento da fatura',
  'fatura paga', 'fatura fechada', 'fatura disponível', 'fatura de ',
  'pix recebido', 'pix enviado', 'transferência recebida', 'transferencia recebida',
  'saldo ', 'limite ', 'boleto', 'recarga', 'saque ',
  'compra cancelada', 'estorno', 'reembolso',
];

const AMOUNT_RE = /R\$\s*(\d{1,3}(?:\.\d{3})*,\d{2})/;
const INSTALLMENT_DE_RE = /parcela\s+(\d{1,2})\s+de\s+(\d{1,2})/i;
const INSTALLMENT_SLASH_RE = /(\d{1,2})\/(\d{1,2})/;
const INSTALLMENT_X_RE = /em\s+(\d{1,2})\s*x\b/i;

/** Prefixos comuns que os bancos colocam antes do nome do estabelecimento. */
const MERCHANT_PREFIXES = [
  /^(compra\s+)?aprovada\s+(em|no|na)?\s*/i,
  /^compra\s+(realizada|efetuada|no cartão|no cartao)\s+(em|no|na)?\s*/i,
  /^pagamento\s+aprovado\s+(em|no|na)?\s*/i,
  /^nova\s+compra\s+(em|no|na)?\s*/i,
  /^compra\s+(em|no|na)?\s*/i,
  /^débito\s+(em|no|na)?\s*/i,
  /^debito\s+(em|no|na)?\s*/i,
];

function parseBRLAmount(raw: string): number {
  const abs = raw.replace(/\./g, '').replace(',', '.');
  const num = parseFloat(abs);
  return isNaN(num) ? NaN : num;
}

function cleanMerchant(raw: string): string {
  let merchant = raw.trim();
  for (const prefix of MERCHANT_PREFIXES) {
    merchant = merchant.replace(prefix, '').trim();
  }
  // Remove sujeira comum no fim: " - final 1234", " • cartão final 1234", " (parcela ...)"
  merchant = merchant
    .replace(/\s*[-•·]\s*(cart[aã]o\s+)?final\s*\d{4}.*$/i, '')
    .replace(/\s*[-•·]\s*\d{4}\s*$/i, '')
    .replace(/\s*\(.*parcela.*\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return merchant;
}

function buildDedupeKey(merchant: string, amount: number, date: string): string {
  const normalizedMerchant = merchant
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const cents = Math.round(amount * 100);
  return `${normalizedMerchant}|${cents}|${date}`;
}

function toLocalDateString(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Tenta extrair uma compra do texto de uma notificação.
 * Retorna null quando não é uma notificação de compra (ou não dá para
 * extrair valor/estabelecimento com confiança).
 */
export function parseNotificationPurchase(
  packageName: string,
  title: string,
  text: string,
  postedAt: number = Date.now()
): ParsedNotificationPurchase | null {
  const bank = BANK_PACKAGES[packageName];
  if (!bank) return null;

  const fullText = `${title} ${text}`.replace(/\s+/g, ' ').trim();
  const lower = fullText.toLowerCase();

  // 1. Descarta o que não é compra
  if (SKIP_PATTERNS.some((p) => lower.includes(p))) return null;
  // Precisa parecer compra: menciona compra/débito/aprovação ou o valor com R$
  const looksLikePurchase =
    /compra|aprovad|d[eé]bito|pagamento|cart[aã]o/i.test(fullText);
  if (!looksLikePurchase) return null;

  // 2. Valor (obrigatório)
  const amountMatch = fullText.match(AMOUNT_RE);
  if (!amountMatch) return null;
  const amount = parseBRLAmount(amountMatch[1]);
  if (isNaN(amount) || amount <= 0) return null;

  // 3. Estabelecimento: texto antes do valor, limpo dos prefixos
  const beforeAmount = fullText.slice(0, amountMatch.index ?? 0).trim();
  const merchant = cleanMerchant(beforeAmount);
  if (!merchant || merchant.length < 2) return null;

  // 4. Parcelamento (opcional)
  let installments: { current: number; total: number } | undefined;
  const instDe = fullText.match(INSTALLMENT_DE_RE);
  const instSlash = fullText.match(INSTALLMENT_SLASH_RE);
  const instX = fullText.match(INSTALLMENT_X_RE);
  if (instDe) {
    installments = { current: parseInt(instDe[1], 10), total: parseInt(instDe[2], 10) };
  } else if (instSlash && /parcela/i.test(fullText)) {
    installments = { current: parseInt(instSlash[1], 10), total: parseInt(instSlash[2], 10) };
  } else if (instX) {
    installments = { current: 1, total: parseInt(instX[1], 10) };
  }

  const date = toLocalDateString(new Date(postedAt));

  return {
    amount,
    merchant,
    date,
    installments,
    bankId: bank.bankId,
    bankName: bank.bankName,
    dedupeKey: buildDedupeKey(merchant, amount, date),
    rawText: fullText,
  };
}

// --- Sugestão de categoria por estabelecimento (regras simples) ---

const MERCHANT_CATEGORY_RULES: Array<{ test: RegExp; categoryId: string }> = [
  { test: /ifood|rappi|uber\s*eats|99\s*food|aiqfome|ze\s*delivery/i, categoryId: 'cat_food' },
  { test: /carrefour|pao\s*de\s*acucar|extra|assai|atacadao|walmart|mercado|supermercado|hortifruti|oba/i, categoryId: 'cat_food' },
  { test: /netflix|spotify|disney|prime\s*video|hbo|globoplay|youtube\s*premium|deezer/i, categoryId: 'cat_subs' },
  { test: /drogaria|farmacia|drogasil|pacheco|raia|ultrafarma/i, categoryId: 'cat_pharmacy' },
  { test: /posto|shell|ipiranga|br\s*petrobras|gasolina|combustivel/i, categoryId: 'cat_gas' },
  { test: /smart\s*fit|academia|gym|smartfit/i, categoryId: 'cat_gym' },
  { test: /uber|99\s*app|cabify|transporte/i, categoryId: 'cat_needs' },
  { test: /amazon|mercado\s*livre|shopee|shein|aliexpress|magalu|casas\s*bahia|americanas/i, categoryId: 'cat_shopping' },
  { test: /cinema|ingresso|show|teatro/i, categoryId: 'cat_leisure' },
  { test: /steam|playstation|xbox|nintendo|epic\s*games/i, categoryId: 'cat_leisure' },
];

/** Sugere uma categoria pelo nome do estabelecimento. Fallback: Necessidades. */
export function suggestCategoryId(merchant: string): string {
  for (const rule of MERCHANT_CATEGORY_RULES) {
    if (rule.test.test(merchant)) return rule.categoryId;
  }
  return 'cat_needs';
}

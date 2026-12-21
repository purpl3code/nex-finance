// Testes do merge por entidade (utils/mergeData.ts) — sync seguro v15.
// Uso: npm run test:merge   (requer devDependencies instaladas: typescript)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import ts from 'typescript';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'utils', 'mergeData.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { mergeAppData, stampLocalChanges, pruneDeletedIds, tombstonesForAll } =
  await import(`data:text/javascript,${encodeURIComponent(outputText)}`);

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
let passed = 0;
let failed = 0;

const check = (name, condition) => {
  if (condition) { passed++; console.log(`  ok - ${name}`); }
  else { failed++; console.error(`  FALHOU - ${name}`); }
};

const emptyDoc = (overrides = {}) => ({
  version: 15,
  transactions: [], categories: [], accounts: [], creditCards: [],
  creditCardTransactions: [], creditCardInvoices: [], transfers: [],
  recurringRules: [], budgets: [], pendingPurchases: [],
  investmentAccounts: [], assets: [], positions: [], investmentMovements: [],
  goals: [], debts: [], deletedIds: [],
  ...overrides,
});
const tx = (id, amount, updatedAt) => ({
  id, type: 'expense', amount, date: '2026-12-21', categoryId: 'cat_food',
  accountId: 'acc_bank', createdAt: updatedAt - 1000, updatedAt,
});

console.log('mergeAppData');
// 1. União: lançamento local (app aberto) + lançamento da API (remoto)
{
  const local = emptyDoc({ transactions: [tx('a', 10, NOW)] });
  const remote = emptyDoc({ transactions: [tx('b', 20, NOW)] });
  const merged = mergeAppData(local, remote, NOW);
  check('união mantém os dois lados', merged.transactions.length === 2);
}
// 2. Mesma entidade: updatedAt maior vence, nos dois sentidos
{
  const local = emptyDoc({ transactions: [tx('a', 52.9, NOW + 5000)] });
  const remote = emptyDoc({ transactions: [tx('a', 42.9, NOW)] });
  check('edição local mais nova vence', mergeAppData(local, remote, NOW).transactions[0].amount === 52.9);
  check('edição remota mais nova vence', mergeAppData(remote, local, NOW).transactions[0].amount === 52.9);
}
// 3. Tombstone mais novo exclui; edição depois da exclusão sobrevive
{
  const local = emptyDoc({ deletedIds: [{ id: 'a', deletedAt: NOW + 1000, collection: 'transactions' }] });
  const remote = emptyDoc({ transactions: [tx('a', 10, NOW)] });
  check('tombstone mais novo exclui (não ressuscita)',
    mergeAppData(local, remote, NOW).transactions.length === 0);

  const editedAfter = emptyDoc({ transactions: [tx('a', 99, NOW + 2000)] });
  const merged = mergeAppData(local, editedAfter, NOW);
  check('edição após exclusão sobrevive', merged.transactions.length === 1);
  check('tombstone vencido é removido', merged.deletedIds.length === 0);
}
// 4. Tombstone genérico (sem collection, ex.: vindo da API) também exclui
{
  const local = emptyDoc({ transactions: [tx('a', 10, NOW)] });
  const remote = emptyDoc({ deletedIds: [{ id: 'a', deletedAt: NOW + 1 }] });
  check('tombstone sem collection exclui', mergeAppData(local, remote, NOW).transactions.length === 0);
}
// 5. Poda de tombstones > 90 dias
{
  const pruned = pruneDeletedIds([
    { id: 'velho', deletedAt: NOW - 91 * DAY },
    { id: 'novo', deletedAt: NOW - 89 * DAY },
  ], NOW);
  check('tombstone >90d podado, <90d mantido', pruned.length === 1 && pruned[0].id === 'novo');
}
// 6. Entidade pré-v15 sem updatedAt: fallback createdAt
{
  const local = emptyDoc({ transactions: [{ ...tx('a', 10, NOW), updatedAt: undefined }] });
  const remote = emptyDoc({ transactions: [tx('a', 20, NOW + 5000)] });
  check('fallback createdAt vs updatedAt', mergeAppData(local, remote, NOW).transactions[0].amount === 20);
}
// 7. Cenário §3.2/3.3: app offline edita+exclui, API lança+edita — nada se perde
{
  const base = [tx('a', 10, NOW - 10000), tx('b', 20, NOW - 10000), tx('c', 30, NOW - 10000)];
  const local = emptyDoc({
    transactions: [{ ...base[0], amount: 11, updatedAt: NOW }, base[2]], // editou a, excluiu b
    deletedIds: [{ id: 'b', deletedAt: NOW, collection: 'transactions' }],
  });
  const remote = emptyDoc({
    transactions: [base[0], base[1], { ...base[2], amount: 33, updatedAt: NOW }, tx('d', 40, NOW)],
  });
  const merged = mergeAppData(local, remote, NOW);
  const byId = Object.fromEntries(merged.transactions.map((t) => [t.id, t.amount]));
  check('conflito simulado: a=11 (local), b excluído, c=33 (API), d=40 (API)',
    byId.a === 11 && !('b' in byId) && byId.c === 33 && byId.d === 40);
}

// 7b. Mesma ocorrência (generatedKey) gerada dos dois lados não duplica
{
  const local = emptyDoc({ transactions: [{ ...tx('x', 39, NOW), generatedKey: 'rule1_2026-12-06' }] });
  const remote = emptyDoc({ transactions: [{ ...tx('y', 39, NOW - 1000), generatedKey: 'rule1_2026-12-06' }] });
  const merged = mergeAppData(local, remote, NOW);
  check('generatedKey duplicado vira um só', merged.transactions.length === 1 && merged.transactions[0].id === 'x');
}

console.log('stampLocalChanges');
// 8. Edição carimba, exclusão vira tombstone, intacta preserva, nova nasce carimbada
{
  const previous = emptyDoc({ transactions: [tx('a', 10, NOW - 10000), tx('b', 20, NOW - 10000), tx('c', 30, NOW - 10000)] });
  const current = emptyDoc({
    transactions: [{ ...previous.transactions[0], amount: 15 }, previous.transactions[2], tx('d', 40, NOW)],
    categories: [{ id: 'cat_nova', name: 'Pets', emoji: '🐾', group: 'Estilo de Vida', kind: 'expense' }],
  });
  const stamped = stampLocalChanges(previous, current, NOW);
  const byId = Object.fromEntries(stamped.transactions.map((t) => [t.id, t]));
  check('editada ganha updatedAt=now', byId.a.updatedAt === NOW);
  check('intacta preserva updatedAt anterior', byId.c.updatedAt === NOW - 10000);
  check('nova mantém o próprio carimbo', byId.d.updatedAt === NOW);
  check('categoria nova (sem createdAt) carimba now', stamped.categories[0].updatedAt === NOW);
  check('excluída vira tombstone', stamped.deletedIds.some(
    (t) => t.id === 'b' && t.deletedAt === NOW && t.collection === 'transactions'));
}
// 9. Sem documento anterior (primeiro save): nada vira tombstone
{
  const stamped = stampLocalChanges(null, emptyDoc({ transactions: [tx('a', 10, NOW)] }), NOW);
  check('sem anterior, sem tombstones', stamped.deletedIds.length === 0);
}
// 10. tombstonesForAll cobre todas as coleções
{
  const doc = emptyDoc({ transactions: [tx('a', 10, NOW)], goals: [{ id: 'g1', title: 'Meta', createdAt: NOW }] });
  const all = tombstonesForAll(doc, NOW);
  check('tombstonesForAll cobre transações e metas', all.length === 2);
}

console.log(`\n${passed} passaram, ${failed} falharam`);
process.exit(failed ? 1 : 0);

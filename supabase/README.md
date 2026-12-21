# Backend da API — Muse × Nex Finance

Camada de API que permite ao Muse (via conector, ex.: pelo WhatsApp) ler e
escrever nos dados do Nex Finance com uma **chave de API própria do usuário**
(`nex_live_...`), sem senha do usuário e sem a `service_role` key sair do
Supabase. Desenho completo em `ESTRATEGIA.md` (§1–§4) no workspace do Muse;
este README é o manual de deploy e do contrato.

## Peças

| Arquivo | O quê |
|---|---|
| `migrations/20261221000001_nex_api.sql` | Coluna `user_data.revision`, tabelas `api_keys`, `api_audit_log`, `user_data_history`, `api_idempotency`, RPCs do app (`create_api_key`/`list_api_keys`/`revoke_api_key`) e RPCs internas (`nex_api_read`/`nex_api_commit`). Idempotente. |
| `functions/nex-api/index.ts` | Edge Function Deno: auth por hash da chave, escopos `read`/`write`, rate limit por chave, roteamento, idempotência, retry em conflito. |
| `functions/nex-api/logic.ts` | Lógica pura (regras do app replicadas: fatura, parcelas, summary sem dupla contagem, recorrência, pending, dívidas...). Sem dependências. |
| `functions/nex-api/logic.test.ts` | Testes da lógica: `node --test supabase/functions/nex-api/logic.test.ts` |
| `config.toml` | `verify_jwt = false` para a função (auth é por `x-api-key`, não JWT). |

### Como a escrita é atômica

O documento continua sendo o JSON único em `public.user_data`. Para escrever,
a Edge Function lê o documento (RPC `nex_api_read`, que devolve também
`revision` e um hash do documento), calcula o novo documento com a lógica
pura e chama `nex_api_commit`, que numa única transação Postgres faz
`SELECT ... FOR UPDATE`, confere idempotência, trava `schema_version`
(aceita **14 e 15**; outro valor → `409 schema_too_new`), faz CAS por
`revision` **e hash** (o hash detecta escrita do app mesmo antes de o app
incrementar `revision`), grava snapshot pré-escrita em `user_data_history`
(poda ~50/usuário), grava o documento com `revision + 1`, a resposta de
idempotência e a auditoria. Se o documento mudou no meio, a função relê e
reaplica a mutação (até 3 tentativas; depois `409 revision_conflict`).

### Segurança

- Chave gerada **dentro do app** (autenticado) via RPC `create_api_key`;
  formato `nex_live_<64 hex>`, exibida uma vez, no banco só o **hash SHA-256**
  e um prefixo visível (`nex_live_xxxxxxx`).
- Tabelas novas com RLS ligada, sem policies, e `REVOKE` para
  `anon`/`authenticated`: acesso direto negado. Só `service_role` (dentro da
  Edge Function) e as RPCs `security definer` enxergam.
- RPCs do app só operam sobre `auth.uid()`; RPCs internas só têm `EXECUTE`
  para `service_role`.
- A Edge Function **não aceita** anon key nem JWT de usuário — só `x-api-key`.
  CORS fechado (não é API para navegador). Erros no formato
  `{ "error": { "code", "message", "details?" } }`, sem vazar estrutura interna.
- Rate limit em memória por chave: 60 leituras/min, 20 escritas/min.
  **Limitação v1:** o contador é por isolate da função; com vários isolates
  o limite efetivo pode ser maior. É proteção contra loop/abuso, não cota
  exata. Limite global exigiria contador no Postgres.
- Payload máximo 64 KB. Auditoria guarda só metadados (operação, ids
  afetados, revisões) — sem valores/descrições financeiras.
- Secrets: **nenhum secret novo para cadastrar**. A função usa
  `SUPABASE_URL` e `SUPABASE_SERVICE_ROLE_KEY`, injetados automaticamente
  pelo Supabase no ambiente das Edge Functions. Nunca cole a service_role
  em outro lugar.

## Contrato com o app (RPCs, usuário autenticado)

```sql
create_api_key(p_name text, p_scopes text[])
  returns table (id uuid, api_key text, key_prefix text,
                 scopes text[], created_at timestamptz)
list_api_keys()
  returns table (id uuid, name text, key_prefix text, scopes text[],
                 created_at timestamptz, last_used_at timestamptz,
                 revoked_at timestamptz)
revoke_api_key(p_id uuid) returns boolean  -- true só se esta chamada revogou
```

`p_scopes` aceita subconjunto de `{'read','write'}` (default os dois).
A chave em texto puro só aparece no retorno de `create_api_key`.

## Endpoints REST

Base: `https://<projeto>.supabase.co/functions/v1/nex-api`
Header obrigatório: `x-api-key: nex_live_...`
Escrita aceita `Idempotency-Key: <uuid>` (repetição com mesmo payload
devolve a resposta original por 24h; mesmo key com payload diferente →
`409 idempotency_conflict`). Toda resposta de escrita traz `revision` nova.
Meses são **1–12** na API (o documento guarda 0–11 em orçamentos/faturas;
a API converte). Valores em reais (número), datas `YYYY-MM-DD`.
Entidades são devolvidas no formato nativo do app (camelCase), exatamente
como gravadas; campos calculados usam snake_case. Referências aceitam id
ou nome (`category_id`/`category_name`, `account_id`/`account_name`,
`card_id`/`card_name`): nome ambíguo/inexistente → `422` com `candidates`.

### Leitura (escopo `read`)

| Endpoint | Devolve |
|---|---|
| `GET /v1/health` | `ok`, `revision`, `schema_version`, escopos da chave |
| `GET /v1/summary?month=&year=` | entradas, despesas diretas (sem pagamento de fatura), gasto no cartão, saldo do mês, mês anterior, top categorias, saldo total das contas, faturas a vencer |
| `GET /v1/transactions?from=&to=&type=&category_id=&account_id=&q=&include=card&limit=&cursor=` | lista paginada por cursor; `include=card` mistura cartão com `source:"card"` |
| `GET /v1/transactions/:id` | uma transação |
| `GET /v1/card-transactions?card_id=` · `GET /v1/card-transactions/:id` | compras de cartão |
| `GET /v1/categories` | categorias |
| `GET /v1/accounts` · `GET /v1/accounts/:id` | contas com `balance` calculado e total |
| `GET /v1/cards` · `GET /v1/cards/:id` | cartões com limite usado/disponível e fatura atual |
| `GET /v1/cards/:id/invoice?month=&year=` | fatura do mês (total, fechamento, vencimento, paga?, itens) |
| `GET /v1/recurring` · `GET /v1/recurring/:id` | regras + `next_occurrence` |
| `GET /v1/transfers` · `GET /v1/transfers/:id` | transferências |
| `GET /v1/budgets?month=&year=` | orçamentos vs. gasto real |
| `GET /v1/goals` · `GET /v1/debts` | metas e dívidas com progresso |
| `GET /v1/pending-purchases?status=pending\|all` | compras detectadas aguardando confirmação |
| `GET /v1/reports/by-category?month=&year=` | gasto por categoria no mês |

### Escrita (escopo `write`)

| Endpoint | Observações |
|---|---|
| `POST /v1/transactions` | `{type, amount, date?, category_id\|category_name, account_id\|account_name, description?}` |
| `PATCH /v1/transactions/:id` | pagamento de fatura é protegido: exige `allow_invoice_payment_edit:true` |
| `DELETE /v1/transactions/:id` | se for pagamento de fatura, reabre a fatura; devolve o objeto excluído |
| `POST /v1/card-transactions` | `{card_id\|card_name, amount, installments?, ...}` — parcelas em centavos exatos, ajuste na última (o app divide em float; a API corrige — soma = total). `type:"refund"` + `original_transaction_id` cria estorno |
| `PATCH /v1/card-transactions/:id` | edita uma parcela |
| `DELETE /v1/card-transactions/:id?scope=single\|series` | remove estornos vinculados; `series` agrupa por cartão+descrição+categoria+total+`createdAt` consecutivo (o app não tem id de série — heurística; a resposta lista tudo que removeu) |
| `POST /v1/cards/:id/invoice/pay` | `{account_id\|account_name, amount?, month?, year?, date?, amount_from_positive_balance?}` — replica `payInvoice` (`cat_invoice_payment` + `linkedInvoiceId`) |
| `POST /v1/cards/:id/anticipate` | antecipação (`behavior: credit\|discount`), replica `anticipatePayment` |
| `POST /v1/cards` · `PATCH /v1/cards/:id` · `DELETE /v1/cards/:id` | exclusão em cascata igual ao app (transações/faturas do cartão; regras recorrentes do cartão são desativadas) |
| `POST /v1/accounts` · `PATCH /v1/accounts/:id` · `DELETE /v1/accounts/:id` | exclusão com as travas do app (conta padrão ou com movimentações não exclui) |
| `POST /v1/recurring` · `PATCH /v1/recurring/:id` · `DELETE /v1/recurring/:id` · `POST /v1/recurring/:id/toggle` | `account_id` pode ser conta **ou cartão** (ou use `card_id`); excluir não apaga ocorrências geradas |
| `POST /v1/transfers` · `PATCH /v1/transfers/:id` · `DELETE /v1/transfers/:id` | |
| `POST /v1/categories` · `PATCH /v1/categories/:id` · `DELETE /v1/categories/:id` | categoria de sistema não renomeia/arquiva/exclui; exclusão replica o app (referências viram `""`, orçamentos removidos) — prefira arquivar via PATCH `is_archived:true` |
| `POST /v1/budgets` · `PATCH /v1/budgets/:id` · `DELETE /v1/budgets/:id` | criar substitui orçamento da mesma categoria/mês (igual ao app) |
| `POST /v1/goals` · `PATCH /v1/goals/:id` · `DELETE /v1/goals/:id` · `POST /v1/goals/:id/contribute` | |
| `POST /v1/debts` · `PATCH /v1/debts/:id` · `DELETE /v1/debts/:id` · `POST /v1/debts/:id/pay` | pagar com `account_id` cria transação `cat_debt` (igual ao app) |
| `POST /v1/pending-purchases/:id/confirm` | `{category_id?, account_id?\|card_id?, installments?}` — usa categoria sugerida e destino inequívoco quando omitidos; `generatedKey = notif_<dedupeKey>` |
| `POST /v1/pending-purchases/:id/dismiss` | |

Validações: `amount > 0`, data válida (±5 anos; recorrência/meta/dívida
±10), categoria existe e `kind` combina com o tipo, conta/cartão existe,
parcelas 1–48, descrição ≤ 200 caracteres.

**Fora desta versão (explícito):** investimentos (contas de investimento,
ativos, posições, movimentações), importar/restaurar backup e operações em
massa. O app não modela "contas a pagar/receber" como entidade própria —
isso é coberto por dívidas (`debts`) e recorrências. Investimentos podem
entrar depois seguindo o mesmo padrão (lógica pura + rota), sem mudar o
contrato existente.

## Deploy (passo a passo para o Michael)

Pré-requisito: acesso ao painel do projeto Supabase do Nex Finance.
**Ordem importa: SQL primeiro, função depois.** Nada aqui apaga dados;
a migration é idempotente (rodar de novo não quebra).

### 1. Rodar a migration SQL

Painel do Supabase → **SQL Editor** → New query → cole o conteúdo inteiro
de `supabase/migrations/20261221000001_nex_api.sql` → **Run**.
(Alternativa via CLI: `supabase link --project-ref <ref>` e
`supabase db push`.)

Conferência rápida no SQL Editor:

```sql
select column_name from information_schema.columns
 where table_name = 'user_data' and column_name = 'revision';
select proname from pg_proc
 where proname in ('create_api_key','list_api_keys','revoke_api_key',
                   'nex_api_read','nex_api_commit');
```

### 2. Publicar a Edge Function `nex-api`

**Opção A — painel:** Edge Functions → Deploy a new function → nome
`nex-api` → cole o conteúdo de `functions/nex-api/index.ts` **e** o de
`functions/nex-api/logic.ts` como segundo arquivo `logic.ts` na mesma
função (o import é `./logic.ts`) → Deploy. Depois, nas configurações da
função, **desligue "Verify JWT"** (sem isso o gateway rejeita a chamada,
porque a auth é por `x-api-key`).

**Opção B — CLI** (na raiz do repo):

```bash
supabase link --project-ref <ref-do-projeto>
supabase functions deploy nex-api --no-verify-jwt
```

Secrets: nenhum para cadastrar (`SUPABASE_URL` e
`SUPABASE_SERVICE_ROLE_KEY` já vêm injetados). Não crie secret com a
service_role em outro lugar.

### 3. Testar com usuário fake (antes de usar nos dados reais)

1. Crie um usuário de teste (Authentication → Add user, ou cadastre um
   e-mail descartável pelo app) e logue no app com ele uma vez, para
   sincronizar um documento inicial (`user_data`).
2. Gere uma chave para esse usuário. Pelo app novo (tela Integrações) ou,
   para testar o backend isolado, no SQL Editor **como esse usuário** não
   dá (o SQL Editor roda como postgres, `auth.uid()` é nulo). Alternativa
   de teste: insira uma chave manualmente com hash conhecido:

   ```sql
   -- chave de teste: nex_live_teste123 (só para o usuário fake!)
   insert into public.api_keys (user_id, name, key_hash, key_prefix, scopes)
   values ('<uuid-do-usuario-fake>', 'teste',
           encode(sha256(convert_to('nex_live_teste123','UTF8')),'hex'),
           'nex_live_teste1', array['read','write']);
   ```

3. Chame a API:

   ```bash
   BASE=https://<projeto>.supabase.co/functions/v1/nex-api
   curl -s $BASE/v1/health -H "x-api-key: nex_live_teste123"
   curl -s "$BASE/v1/summary?month=12&year=2026" -H "x-api-key: nex_live_teste123"
   curl -s -X POST $BASE/v1/transactions \
     -H "x-api-key: nex_live_teste123" \
     -H "Idempotency-Key: 00000000-0000-4000-8000-000000000001" \
     -H "content-type: application/json" \
     -d '{"type":"expense","amount":42.90,"category_name":"Alimentação","account_name":"Conta Corrente","description":"Mercado (teste)"}'
   # repetir o POST com a mesma Idempotency-Key deve devolver a MESMA
   # resposta, sem duplicar o lançamento.
   ```

4. Confira no app (usuário fake) que o lançamento apareceu após reabrir,
   e apague a chave de teste:
   `delete from public.api_keys where name = 'teste';`

### 4. Ligar de verdade

Só depois do teste com usuário fake **e** com o app atualizado instalado
(sync que respeita `revision` — frente do app): gere a chave real no app
(Configurações → Integrações), cole no fluxo seguro de credenciais do
Muse (nunca no chat) e comece por leitura (`/v1/health`, `/v1/summary`)
antes da primeira escrita. Para revogar: botão no app (efeito imediato na
próxima chamada).

### Rollback

Desligar a API = revogar as chaves (ou apagar a Edge Function no painel).
As tabelas/coluna novas podem ficar: o app antigo as ignora. Snapshots em
`user_data_history` permitem restaurar um documento anterior manualmente
pelo SQL Editor, se um dia precisar.

-- Nex Finance — backend da API Muse × Nex Finance (Edge Function nex-api)
-- =====================================================================
-- Idempotente: pode ser executado mais de uma vez no SQL Editor do painel
-- do Supabase (ou via `supabase db push`). NÃO altera dados existentes,
-- apenas adiciona coluna/tabelas/funções.
--
-- Peças:
--   1. public.user_data.revision       — contador de revisão do documento
--   2. public.api_keys                 — chaves nex_live_* (só hash SHA-256)
--   3. public.api_audit_log            — auditoria de leituras/escritas
--   4. public.user_data_history        — snapshots pré-escrita (~50/usuário)
--   5. public.api_idempotency          — respostas por Idempotency-Key (24h)
--   6. RPCs do app (autenticado): create_api_key / list_api_keys /
--      revoke_api_key — contrato fixo com a tela de Integrações do app.
--   7. RPCs internas (só service_role, usadas pela Edge Function):
--      nex_api_read / nex_api_commit (mutação atômica com lock + CAS).
--
-- Segurança: RLS ligada e SEM policies nas tabelas novas + REVOKE para
-- anon/authenticated => acesso direto negado; só service_role (Edge
-- Function) e as RPCs security definer enxergam essas tabelas.

-- ---------------------------------------------------------------------
-- 1. revision no documento
-- ---------------------------------------------------------------------
alter table public.user_data
  add column if not exists revision bigint not null default 0;

-- ---------------------------------------------------------------------
-- 2. api_keys
-- ---------------------------------------------------------------------
create table if not exists public.api_keys (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  name         text not null default 'Integração',
  key_hash     text not null unique,          -- SHA-256 hex da chave inteira
  key_prefix   text not null,                 -- ex.: nex_live_ab12cd (visível)
  scopes       text[] not null default '{read,write}',
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at   timestamptz,
  constraint api_keys_scopes_valid
    check (scopes <@ array['read','write']::text[] and cardinality(scopes) > 0)
);

create index if not exists api_keys_user_id_idx on public.api_keys (user_id);

alter table public.api_keys enable row level security;
revoke all on table public.api_keys from anon, authenticated;

-- ---------------------------------------------------------------------
-- 3. api_audit_log (metadados apenas; sem valores/descrições financeiras)
-- ---------------------------------------------------------------------
create table if not exists public.api_audit_log (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users(id) on delete cascade,
  api_key_id      uuid references public.api_keys(id) on delete set null,
  method          text not null,
  endpoint        text not null,
  operation       text not null,
  status_code     int  not null,
  idempotency_key text,
  affected_ids    jsonb not null default '[]'::jsonb,
  detail          jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now()
);

create index if not exists api_audit_log_user_created_idx
  on public.api_audit_log (user_id, created_at desc);

alter table public.api_audit_log enable row level security;
revoke all on table public.api_audit_log from anon, authenticated;

-- ---------------------------------------------------------------------
-- 4. user_data_history (snapshots pré-escrita da API)
-- ---------------------------------------------------------------------
create table if not exists public.user_data_history (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users(id) on delete cascade,
  revision       bigint not null,             -- revisão ANTES da escrita
  schema_version int not null,
  data           jsonb not null,
  source         text not null default 'api',
  api_key_id     uuid references public.api_keys(id) on delete set null,
  created_at     timestamptz not null default now()
);

create index if not exists user_data_history_user_created_idx
  on public.user_data_history (user_id, created_at desc);

alter table public.user_data_history enable row level security;
revoke all on table public.user_data_history from anon, authenticated;

-- ---------------------------------------------------------------------
-- 5. api_idempotency
-- ---------------------------------------------------------------------
create table if not exists public.api_idempotency (
  id              uuid primary key default gen_random_uuid(),
  api_key_id      uuid not null references public.api_keys(id) on delete cascade,
  user_id         uuid not null references auth.users(id) on delete cascade,
  idempotency_key text not null,
  request_hash    text not null,              -- SHA-256 de método+rota+payload
  response_status int not null,
  response        jsonb not null,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null default (now() + interval '24 hours'),
  unique (api_key_id, idempotency_key)
);

create index if not exists api_idempotency_expires_idx
  on public.api_idempotency (expires_at);

alter table public.api_idempotency enable row level security;
revoke all on table public.api_idempotency from anon, authenticated;

-- ---------------------------------------------------------------------
-- 6. RPCs do app (usuário autenticado, auth.uid())
--    Contrato fixo com a frente do app — não renomear.
-- ---------------------------------------------------------------------

-- Gera uma chave nex_live_<64 hex> (256 bits de gen_random_uuid x2),
-- grava só o hash SHA-256 e devolve o texto puro UMA vez.
create or replace function public.create_api_key(p_name text, p_scopes text[])
returns table (id uuid, api_key text, key_prefix text, scopes text[], created_at timestamptz)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_scopes  text[];
  v_key     text;
  v_prefix  text;
  v_row     public.api_keys%rowtype;
begin
  if v_user_id is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Normaliza escopos: só read/write, sem duplicar, default read+write.
  select coalesce(array_agg(distinct s), array['read','write'])
    into v_scopes
    from unnest(coalesce(p_scopes, array['read','write'])) as s
   where s in ('read', 'write');
  if v_scopes is null or cardinality(v_scopes) = 0 then
    raise exception 'invalid_scopes' using errcode = '22023';
  end if;

  v_key := 'nex_live_'
        || replace(gen_random_uuid()::text, '-', '')
        || replace(gen_random_uuid()::text, '-', '');
  v_prefix := left(v_key, 16);  -- nex_live_ + 7 chars visíveis

  insert into public.api_keys (user_id, name, key_hash, key_prefix, scopes)
  values (
    v_user_id,
    coalesce(nullif(left(trim(p_name), 80), ''), 'Integração'),
    encode(sha256(convert_to(v_key, 'UTF8')), 'hex'),
    v_prefix,
    v_scopes
  )
  returning * into v_row;

  return query select v_row.id, v_key, v_row.key_prefix, v_row.scopes, v_row.created_at;
end;
$$;

create or replace function public.list_api_keys()
returns table (
  id uuid, name text, key_prefix text, scopes text[],
  created_at timestamptz, last_used_at timestamptz, revoked_at timestamptz
)
language sql
security definer
set search_path = public, pg_temp
as $$
  select k.id, k.name, k.key_prefix, k.scopes,
         k.created_at, k.last_used_at, k.revoked_at
    from public.api_keys k
   where k.user_id = auth.uid()
   order by k.created_at desc;
$$;

-- true somente se ESTA chamada revogou (false: não existe, não é do
-- usuário ou já estava revogada).
create or replace function public.revoke_api_key(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_updated int;
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  update public.api_keys
     set revoked_at = now()
   where id = p_id
     and user_id = auth.uid()
     and revoked_at is null;
  get diagnostics v_updated = row_count;
  return v_updated > 0;
end;
$$;

revoke execute on function public.create_api_key(text, text[]) from public, anon;
revoke execute on function public.list_api_keys() from public, anon;
revoke execute on function public.revoke_api_key(uuid) from public, anon;
grant execute on function public.create_api_key(text, text[]) to authenticated;
grant execute on function public.list_api_keys() to authenticated;
grant execute on function public.revoke_api_key(uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 7. RPCs internas da Edge Function (só service_role)
-- ---------------------------------------------------------------------

-- Leitura do documento + hash para o CAS do commit. O hash (md5 do texto
-- do jsonb) detecta escrita de qualquer origem — inclusive o app atual,
-- que ainda não incrementa revision (sync antigo sobrescreve updated_at
-- e data; o CAS por hash percebe e a Edge Function relê/reaplica).
create or replace function public.nex_api_read(p_user_id uuid)
returns table (
  data jsonb, revision bigint, schema_version int,
  updated_at timestamptz, data_hash text
)
language sql
security definer
set search_path = public, pg_temp
as $$
  select ud.data, ud.revision, ud.schema_version, ud.updated_at,
         md5(ud.data::text)
    from public.user_data ud
   where ud.user_id = p_user_id;
$$;

-- Commit atômico de uma mutação já calculada pela Edge Function:
--   SELECT ... FOR UPDATE (serializa escritas da API)
--   -> replay/conflito de idempotência
--   -> trava de schema_version (aceita 14 e 15)
--   -> CAS por revision + hash do documento
--   -> snapshot pré-escrita (+ poda para ~50/usuário)
--   -> grava novo documento, revision + 1
--   -> grava idempotência + auditoria
-- Tudo numa transação: ou grava tudo, ou nada.
create or replace function public.nex_api_commit(
  p_user_id uuid,
  p_api_key_id uuid,
  p_expected_revision bigint,
  p_expected_data_hash text,
  p_new_data jsonb,
  p_operation text,
  p_endpoint text,
  p_method text,
  p_affected_ids jsonb,
  p_idempotency_key text,
  p_request_hash text,
  p_response_status int,
  p_response jsonb
)
returns table (outcome text, revision bigint, response_status int, response jsonb)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.user_data%rowtype;
  v_idem public.api_idempotency%rowtype;
begin
  select * into v_row
    from public.user_data
   where user_id = p_user_id
   for update;

  if not found then
    return query select 'not_found'::text, null::bigint, null::int, null::jsonb;
    return;
  end if;

  -- Idempotência primeiro: replay vale mesmo se o schema tiver mudado.
  if p_idempotency_key is not null then
    select * into v_idem
      from public.api_idempotency
     where api_key_id = p_api_key_id
       and idempotency_key = p_idempotency_key;
    if found then
      if v_idem.expires_at <= now() then
        delete from public.api_idempotency where id = v_idem.id;
      elsif v_idem.request_hash <> p_request_hash then
        return query select 'idempotency_conflict'::text, v_row.revision, null::int, null::jsonb;
        return;
      else
        return query select 'idempotent_replay'::text, v_row.revision,
                            v_idem.response_status, v_idem.response;
        return;
      end if;
    end if;
  end if;

  -- Trava de schema: escrita só em documento que a API entende.
  if v_row.schema_version not in (14, 15) then
    return query select 'schema_too_new'::text, v_row.revision, null::int, null::jsonb;
    return;
  end if;
  -- A API nunca muda a versão do documento.
  if coalesce((p_new_data ->> 'version')::int, v_row.schema_version) <> v_row.schema_version then
    return query select 'schema_too_new'::text, v_row.revision, null::int, null::jsonb;
    return;
  end if;

  -- CAS: documento mudou desde a leitura (app ou outra escrita da API).
  if v_row.revision <> p_expected_revision
     or md5(v_row.data::text) <> p_expected_data_hash then
    return query select 'conflict'::text, v_row.revision, null::int, null::jsonb;
    return;
  end if;

  -- Snapshot pré-escrita + poda (~50 por usuário).
  insert into public.user_data_history
    (user_id, revision, schema_version, data, source, api_key_id)
  values
    (p_user_id, v_row.revision, v_row.schema_version, v_row.data, 'api', p_api_key_id);

  delete from public.user_data_history
   where user_id = p_user_id
     and id in (
       select id from public.user_data_history
        where user_id = p_user_id
        order by created_at desc, id desc
        offset 50
     );

  update public.user_data
     set data = p_new_data,
         revision = v_row.revision + 1,
         updated_at = now()
   where user_id = p_user_id;

  if p_idempotency_key is not null then
    insert into public.api_idempotency
      (api_key_id, user_id, idempotency_key, request_hash, response_status, response)
    values
      (p_api_key_id, p_user_id, p_idempotency_key, p_request_hash,
       p_response_status, p_response)
    on conflict (api_key_id, idempotency_key) do nothing;
  end if;

  insert into public.api_audit_log
    (user_id, api_key_id, method, endpoint, operation, status_code,
     idempotency_key, affected_ids, detail)
  values
    (p_user_id, p_api_key_id, p_method, p_endpoint, p_operation,
     p_response_status, p_idempotency_key,
     coalesce(p_affected_ids, '[]'::jsonb),
     jsonb_build_object(
       'revision_before', v_row.revision,
       'revision_after', v_row.revision + 1
     ));

  return query select 'committed'::text, v_row.revision + 1,
                      p_response_status, p_response;
end;
$$;

revoke execute on function public.nex_api_read(uuid) from public, anon, authenticated;
revoke execute on function public.nex_api_commit(
  uuid, uuid, bigint, text, jsonb, text, text, text, jsonb, text, text, int, jsonb
) from public, anon, authenticated;
grant execute on function public.nex_api_read(uuid) to service_role;
grant execute on function public.nex_api_commit(
  uuid, uuid, bigint, text, jsonb, text, text, text, jsonb, text, text, int, jsonb
) to service_role;

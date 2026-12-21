import { supabase, isSupabaseConfigured } from '../lib/supabase';

/**
 * Chaves de API da integração Muse (Configurações → Integrações → Muse).
 *
 * Contrato com o backend (RPCs autenticadas, cada usuário gera a sua):
 *  - create_api_key(p_name, p_scopes) -> [{ id, api_key, key_prefix, scopes, created_at }]
 *    (api_key em texto puro só aparece nessa resposta, uma única vez)
 *  - list_api_keys() -> [{ id, name, key_prefix, scopes, created_at, last_used_at, revoked_at }]
 *  - revoke_api_key(p_id) -> boolean
 * No banco fica só o hash da chave.
 */

export type ApiKeyScope = 'read' | 'write';

export interface ApiKeyInfo {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: ApiKeyScope[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface CreatedApiKey {
  id: string;
  /** Texto puro — mostrar uma vez e nunca persistir no app. */
  apiKey: string;
  keyPrefix: string;
  scopes: ApiKeyScope[];
  createdAt: string;
}

const BACKEND_NOT_DEPLOYED =
  'A integração com o Muse ainda não está disponível: o backend (funções de chave de API) ' +
  'ainda não foi implantado no servidor. Tente novamente depois da atualização do servidor.';

const friendlyError = (error: any): Error => {
  const message = String(error?.message ?? '');
  const code = String(error?.code ?? '');
  // Função inexistente no PostgREST/Postgres = migration do backend pendente.
  if (
    code === 'PGRST202' || code === '42883' ||
    message.includes('create_api_key') || message.includes('list_api_keys') ||
    message.includes('revoke_api_key') || message.toLowerCase().includes('could not find the function')
  ) {
    return new Error(BACKEND_NOT_DEPLOYED);
  }
  if (!isSupabaseConfigured) {
    return new Error('Sincronização na nuvem indisponível sem configuração do Supabase.');
  }
  return new Error(message || 'Erro inesperado ao falar com o servidor.');
};

const firstRow = (data: any): any => (Array.isArray(data) ? data[0] : data);

export const ApiKeyService = {
  list: async (): Promise<ApiKeyInfo[]> => {
    const { data, error } = await supabase.rpc('list_api_keys');
    if (error) throw friendlyError(error);
    return (Array.isArray(data) ? data : []).map((row: any) => ({
      id: row.id,
      name: row.name,
      keyPrefix: row.key_prefix,
      scopes: row.scopes ?? [],
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at ?? null,
      revokedAt: row.revoked_at ?? null,
    }));
  },

  create: async (name: string, scopes: ApiKeyScope[]): Promise<CreatedApiKey> => {
    const { data, error } = await supabase.rpc('create_api_key', {
      p_name: name,
      p_scopes: scopes,
    });
    if (error) throw friendlyError(error);
    const row = firstRow(data);
    if (!row?.api_key) throw new Error('O servidor não devolveu a chave gerada. Tente novamente.');
    return {
      id: row.id,
      apiKey: row.api_key,
      keyPrefix: row.key_prefix,
      scopes: row.scopes ?? scopes,
      createdAt: row.created_at,
    };
  },

  revoke: async (id: string): Promise<boolean> => {
    const { data, error } = await supabase.rpc('revoke_api_key', { p_id: id });
    if (error) throw friendlyError(error);
    return data === true || firstRow(data) === true;
  },
};

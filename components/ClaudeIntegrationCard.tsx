import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Copy, KeyRound, ShieldCheck, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { GlassCard } from './ui/GlassCard';
import { GlassButton } from './ui/GlassButton';
import { GlassInput } from './ui/GlassInput';
import { ApiKeyService, ApiKeyInfo, ApiKeyScope, CreatedApiKey } from '../services/apiKeyService';
import { isSupabaseConfigured } from '../lib/supabase';
import { useAuth } from '../hooks/useAuth';

const formatDateTime = (value: string | null): string => {
  if (!value) return 'nunca';
  const date = new Date(value);
  return isNaN(date.getTime()) ? value : date.toLocaleString('pt-BR');
};

const ScopeBadge: React.FC<{ scope: ApiKeyScope }> = ({ scope }) => (
  <span className="inline-flex items-center rounded-full border border-white/10 bg-white/5 px-2 py-0.5 text-[11px] font-medium text-slate-300">
    {scope === 'read' ? 'Leitura' : 'Escrita'}
  </span>
);

/**
 * Configurações → Integrações.
 * Gera a chave de API do próprio usuário para conectar serviços de IA: o texto
 * puro aparece uma única vez; no servidor fica só o hash. Listar mostra
 * prefixo/escopos/uso; revogar tem efeito imediato.
 */
export const ClaudeIntegrationCard: React.FC = () => {
  const { session } = useAuth();
  const [keys, setKeys] = useState<ApiKeyInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState('Integração IA');
  const [scopes, setScopes] = useState<ApiKeyScope[]>(['read', 'write']);
  const [creating, setCreating] = useState(false);
  const [createdKey, setCreatedKey] = useState<CreatedApiKey | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!isSupabaseConfigured || !session) return;
    setLoading(true);
    try {
      setKeys(await ApiKeyService.list());
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'Erro ao listar as chaves.');
    } finally {
      setLoading(false);
    }
  }, [session]);

  useEffect(() => { refresh(); }, [refresh]);

  const toggleScope = (scope: ApiKeyScope) => {
    setScopes((prev) => prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]);
  };

  const handleCreate = async () => {
    if (scopes.length === 0) {
      toast.error('Escolha pelo menos um escopo (leitura ou escrita).');
      return;
    }
    setCreating(true);
    try {
      const created = await ApiKeyService.create(name.trim() || 'Integração IA', scopes);
      setCreatedKey(created);
      setError(null);
      await refresh();
    } catch (e: any) {
      setError(e?.message || 'Erro ao gerar a chave.');
      toast.error('Não foi possível gerar a chave.');
    } finally {
      setCreating(false);
    }
  };

  const handleCopy = async () => {
    if (!createdKey) return;
    try {
      await navigator.clipboard.writeText(createdKey.apiKey);
      toast.success('Chave copiada. Adicione-a ao serviço de IA pelo fluxo seguro de credenciais.');
    } catch {
      toast.error('Não consegui copiar automaticamente — selecione a chave e copie manualmente.');
    }
  };

  const handleRevoke = async (key: ApiKeyInfo) => {
    if (!confirm(`Revogar a chave "${key.name}" (${key.keyPrefix}…)? O serviço conectado perde o acesso imediatamente.`)) return;
    setRevokingId(key.id);
    try {
      await ApiKeyService.revoke(key.id);
      toast.success('Chave revogada.');
      await refresh();
    } catch (e: any) {
      setError(e?.message || 'Erro ao revogar a chave.');
      toast.error('Não foi possível revogar a chave.');
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <GlassCard className="overflow-hidden">
      <div className="flex items-start gap-3 sm:gap-4 mb-4 sm:mb-6">
        <div className="shrink-0 p-2.5 sm:p-3 rounded-xl backdrop-blur-md bg-[rgb(var(--c-primary-500)/0.2)] text-[rgb(var(--c-primary-400))] shadow-lg shadow-[rgb(var(--c-primary-500)/0.1)]">
          <KeyRound size={24} />
        </div>
        <div>
          <h3 className="text-base sm:text-lg font-semibold text-white">Integrações</h3>
          <p className="text-xs sm:text-sm text-white/50 mt-0.5 sm:mt-1 leading-relaxed">
            Conecte assistentes de IA compatíveis ao Nex Finance para consultar relatórios e
            registrar lançamentos. Cada chave é exclusiva da sua conta e acessa apenas os
            seus próprios dados.
          </p>
        </div>
      </div>

      <div className="space-y-5">
        {error && (
          <div className="bg-amber-500/10 border border-amber-500/20 p-3 rounded-xl text-amber-300 text-sm flex items-start gap-2">
            <AlertTriangle size={16} className="shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {!session && (
          <p className="text-sm text-white/50">Entre na sua conta para gerar a chave de API.</p>
        )}

        {createdKey && (
          <div className="bg-emerald-500/10 border border-emerald-500/25 p-4 rounded-xl space-y-3">
            <p className="text-sm font-medium text-emerald-300 flex items-center gap-2">
              <ShieldCheck size={16} /> Chave gerada — copie agora
            </p>
            <div className="flex flex-col sm:flex-row gap-2">
              <code className="flex-1 break-all rounded-lg bg-black/30 border border-white/10 px-3 py-2.5 text-xs sm:text-sm text-slate-100 select-all">
                {createdKey.apiKey}
              </code>
              <GlassButton onClick={handleCopy} icon={<Copy size={16} />} className="shrink-0">
                Copiar
              </GlassButton>
            </div>
            <p className="text-xs text-amber-300/90 leading-relaxed">
              ⚠️ Esta é a única vez que a chave aparece. Depois de sair desta tela não dá para
              vê-la de novo (no servidor fica só o hash) — se perder, revogue e gere outra.
              Adicione a chave somente nas configurações seguras do serviço de IA, nunca em um chat comum.
            </p>
            <GlassButton variant="secondary" size="sm" onClick={() => setCreatedKey(null)}>
              Já copiei, ocultar chave
            </GlassButton>
          </div>
        )}

        <div className="space-y-3">
          <GlassInput
            label="Nome da chave"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={60}
            placeholder="Integração IA"
          />
          <div className="flex flex-wrap items-center gap-4 text-sm text-slate-300">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={scopes.includes('read')}
                onChange={() => toggleScope('read')}
                className="h-4 w-4 accent-[var(--accent)]"
              />
              Leitura (relatórios e consultas)
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={scopes.includes('write')}
                onChange={() => toggleScope('write')}
                className="h-4 w-4 accent-[var(--accent)]"
              />
              Escrita (registrar/editar lançamentos)
            </label>
          </div>
          <GlassButton
            onClick={handleCreate}
            disabled={creating || !session || !isSupabaseConfigured}
            isLoading={creating}
            icon={<KeyRound size={16} />}
            className="w-full sm:w-auto"
          >
            Gerar chave de API
          </GlassButton>
        </div>

        <div className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-[0.08em] text-slate-400">
            Suas chaves {loading ? '(carregando…)' : `(${keys.length})`}
          </p>
          {keys.length === 0 && !loading && (
            <p className="text-sm text-white/40">Nenhuma chave gerada ainda.</p>
          )}
          {keys.map((key) => (
            <div
              key={key.id}
              className={`flex flex-col sm:flex-row sm:items-center gap-3 rounded-xl border border-white/10 bg-white/5 px-4 py-3 ${key.revokedAt ? 'opacity-50' : ''}`}
            >
              <div className="flex-1 min-w-0 space-y-1">
                <p className="text-sm font-medium text-slate-200 truncate">
                  {key.name} <span className="font-mono text-xs text-slate-400">{key.keyPrefix}…</span>
                  {key.revokedAt && <span className="ml-2 text-xs text-red-400">revogada</span>}
                </p>
                <p className="text-xs text-slate-500 leading-relaxed">
                  Criada em {formatDateTime(key.createdAt)} · Último uso: {formatDateTime(key.lastUsedAt)}
                  {key.revokedAt ? ` · Revogada em ${formatDateTime(key.revokedAt)}` : ''}
                </p>
                <div className="flex gap-1.5">
                  {key.scopes.map((scope) => <ScopeBadge key={scope} scope={scope} />)}
                </div>
              </div>
              {!key.revokedAt && (
                <GlassButton
                  variant="danger"
                  size="sm"
                  icon={<Trash2 size={14} />}
                  disabled={revokingId === key.id}
                  isLoading={revokingId === key.id}
                  onClick={() => handleRevoke(key)}
                  className="shrink-0"
                >
                  Revogar
                </GlassButton>
              )}
            </div>
          ))}
        </div>
      </div>
    </GlassCard>
  );
};

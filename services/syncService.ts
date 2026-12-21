import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { StorageService } from './storageService';
import { AppData } from '../types';
import { mergeAppData } from '../utils/mergeData';

/**
 * Sync seguro (schema v15, integração Muse).
 *
 * A tabela `user_data` ganha a coluna `revision` (bigint, incrementada a
 * cada escrita — do app ou da API). O app guarda localmente a revision que
 * conhece e o push vira compare-and-swap:
 *   UPDATE ... WHERE user_id = ? AND revision = <conhecida>
 * Se afetar 0 linhas, alguém escreveu no meio (outro aparelho ou a API do
 * Muse): o app baixa o remoto, faz merge por entidade (utils/mergeData) e
 * tenta de novo com a revision nova. Nunca sobrescreve cego — inclusive no
 * caminho do marcador pending e no initialize().
 *
 * Degradação graciosa: se a coluna `revision` ainda não existir no banco
 * (migration do backend pendente), o sync volta ao comportamento anterior
 * (upsert/pull simples), sem quebrar o app. O merge por entidade no
 * initialize() continua valendo mesmo nesse modo.
 */

const SYNC_DEBOUNCE_MS = 2000;
const MAX_CAS_ATTEMPTS = 3;
let saveTimeout: any = null;

const PENDING_CLOUD_SYNC_KEY = 'nex-finance-pending-cloud-sync';
const KNOWN_REVISION_KEY = 'nex-finance-known-revision';

interface PendingCloudSync { userId: string; token: string }
interface KnownRevision { userId: string; revision: number }

export interface PushResult {
  success: boolean;
  error?: any;
  /** Documento efetivamente gravado (pode ser o merge com o remoto). */
  data?: AppData;
  /** true quando houve merge com escrita remota mais nova. */
  merged?: boolean;
  revision?: number | null;
}

const readPendingCloudSync = (): PendingCloudSync | null => {
  try {
    const raw = window.localStorage.getItem(PENDING_CLOUD_SYNC_KEY);
    return raw ? JSON.parse(raw) as PendingCloudSync : null;
  } catch {
    return null;
  }
};

const markPendingCloudSync = (userId: string): string | null => {
  const token = String(Date.now()) + '-' + Math.random().toString(36).slice(2);
  try {
    window.localStorage.setItem(PENDING_CLOUD_SYNC_KEY, JSON.stringify({ userId, token }));
    return token;
  } catch (error) {
    console.warn('Unable to mark pending cloud sync.', error);
    return null;
  }
};

const clearPendingCloudSync = (token: string) => {
  const pending = readPendingCloudSync();
  if (pending?.token !== token) return;
  try {
    window.localStorage.removeItem(PENDING_CLOUD_SYNC_KEY);
  } catch (error) {
    console.warn('Unable to clear pending cloud sync marker.', error);
  }
};

const readKnownRevision = (userId: string): number | null => {
  try {
    const raw = window.localStorage.getItem(KNOWN_REVISION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as KnownRevision;
    return parsed.userId === userId && typeof parsed.revision === 'number'
      ? parsed.revision
      : null;
  } catch {
    return null;
  }
};

const storeKnownRevision = (userId: string, revision: number | null) => {
  try {
    if (revision === null) {
      window.localStorage.removeItem(KNOWN_REVISION_KEY);
    } else {
      window.localStorage.setItem(KNOWN_REVISION_KEY, JSON.stringify({ userId, revision }));
    }
  } catch (error) {
    console.warn('Unable to store known revision.', error);
  }
};

/** Erro de coluna `revision` inexistente (migration do backend pendente). */
const isMissingRevisionColumn = (error: any): boolean => {
  if (!error) return false;
  const message = String(error.message ?? error.details ?? '').toLowerCase();
  return message.includes('revision') && (
    error.code === '42703' || // undefined_column
    error.code === 'PGRST204' || // column not found in schema cache
    message.includes('does not exist') ||
    message.includes('could not find')
  );
};

// Avisado quando um merge trouxe dados remotos para o armazenamento local,
// para a UI recarregar o estado em memória (useFinance escuta).
type MergeListener = () => void;
const mergeListeners = new Set<MergeListener>();
const notifyMerged = () => mergeListeners.forEach((listener) => {
  try { listener(); } catch (e) { console.warn('Merge listener failed:', e); }
});

// Comparação canônica (ordem de chaves não conta como diferença).
const canonical = (value: any): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};
const sameData = (a: AppData, b: AppData): boolean => canonical(a) === canonical(b);

/**
 * Salva o resultado de um merge localmente sem apagar edição feita enquanto
 * o push estava em andamento: se o armazenamento local já divergiu do
 * documento que originou o push, mescla os dois antes de salvar.
 * Retorna o documento salvo.
 */
const saveMergedLocally = (merged: AppData, basedOn: AppData): AppData => {
  const currentLocal = StorageService.load();
  const toSave = sameData(currentLocal, basedOn)
    ? merged
    : mergeAppData(currentLocal, merged);
  if (!sameData(currentLocal, toSave)) {
    StorageService.save(toSave);
    notifyMerged();
  }
  return toSave;
};

interface PullResult {
  data: AppData | null;
  revision: number | null;
  legacy: boolean; // coluna revision ainda não existe no banco
  error: any;
}

const pullInternal = async (userId: string): Promise<PullResult> => {
  const { data, error } = await supabase
    .from('user_data')
    .select('data, schema_version, revision')
    .eq('user_id', userId)
    .single();

  if (error && isMissingRevisionColumn(error)) {
    const legacy = await supabase
      .from('user_data')
      .select('data, schema_version')
      .eq('user_id', userId)
      .single();
    if (legacy.error && legacy.error.code !== 'PGRST116') {
      return { data: null, revision: null, legacy: true, error: legacy.error };
    }
    return {
      data: legacy.data ? legacy.data.data as AppData : null,
      revision: null,
      legacy: true,
      error: null,
    };
  }

  if (error && error.code !== 'PGRST116') { // PGRST116 = linha não encontrada
    return { data: null, revision: null, legacy: false, error };
  }

  return {
    data: data ? data.data as AppData : null,
    revision: data && typeof data.revision === 'number' ? data.revision : null,
    legacy: false,
    error: null,
  };
};

/** Push antigo (sem revision): usado só enquanto a migration não foi aplicada. */
const legacyPush = async (data: AppData, userId: string): Promise<PushResult> => {
  const { error } = await supabase
    .from('user_data')
    .upsert({
      user_id: userId,
      schema_version: data.version,
      data,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id' });
  if (error) {
    console.error('Cloud Sync Error (legacy):', error);
    return { success: false, error, data };
  }
  return { success: true, data, revision: null };
};

const pushInternal = async (initialData: AppData, userId: string): Promise<PushResult> => {
  try {
    if (!navigator.onLine) return { success: false, error: 'Offline', data: initialData };

    let data = initialData;
    let merged = false;
    let knownRevision = readKnownRevision(userId);

    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      // Sem revision conhecida (primeiro push após atualizar o app, troca de
      // conta, etc.): baixar o remoto e mesclar antes de escrever, para não
      // apagar escrita da API feita enquanto o app estava fechado/desatualizado.
      if (knownRevision === null) {
        const pulled = await pullInternal(userId);
        if (pulled.error) return { success: false, error: pulled.error, data };
        if (pulled.legacy) return legacyPush(data, userId);
        if (!pulled.data) {
          // Conta nova: insere já com revision 1. Se outra escrita criar a
          // linha no meio (23505), o loop baixa, mescla e tenta de novo.
          const { data: inserted, error } = await supabase
            .from('user_data')
            .insert({
              user_id: userId,
              schema_version: data.version,
              data,
              revision: 1,
              updated_at: new Date().toISOString(),
            })
            .select('revision');
          if (!error && inserted && inserted.length > 0) {
            storeKnownRevision(userId, 1);
            return { success: true, data, merged, revision: 1 };
          }
          if (error && isMissingRevisionColumn(error)) return legacyPush(data, userId);
          if (error && error.code !== '23505') return { success: false, error, data };
          continue;
        }
        knownRevision = pulled.revision ?? 0;
        storeKnownRevision(userId, knownRevision);
        const mergedData = mergeAppData(data, pulled.data);
        if (!sameData(mergedData, data)) {
          merged = true;
          data = saveMergedLocally(mergedData, initialData);
        }
      }

      // Compare-and-swap: só grava se ninguém escreveu desde a revision conhecida.
      const nextRevision = knownRevision + 1;
      const { data: updated, error } = await supabase
        .from('user_data')
        .update({
          schema_version: data.version,
          data,
          revision: nextRevision,
          updated_at: new Date().toISOString(),
        })
        .eq('user_id', userId)
        .eq('revision', knownRevision)
        .select('revision');

      if (error) {
        if (isMissingRevisionColumn(error)) {
          storeKnownRevision(userId, null);
          return legacyPush(data, userId);
        }
        console.error('Cloud Sync Error:', error);
        return { success: false, error, data };
      }

      if (updated && updated.length > 0) {
        storeKnownRevision(userId, nextRevision);
        console.log('Cloud Sync Success (revision', nextRevision, ')');
        return { success: true, data, merged, revision: nextRevision };
      }

      // 0 linhas: conflito — alguém escreveu no meio. Baixa, mescla, repete.
      console.warn('Cloud Sync conflict: remote revision moved, merging...');
      const pulled = await pullInternal(userId);
      if (pulled.error) return { success: false, error: pulled.error, data };
      if (pulled.legacy) return legacyPush(data, userId);
      if (!pulled.data) {
        // Linha sumiu (ex.: conta recriada): recomeça pelo caminho de inserção.
        knownRevision = null;
        storeKnownRevision(userId, null);
        continue;
      }
      knownRevision = pulled.revision ?? 0;
      storeKnownRevision(userId, knownRevision);
      const mergedData = mergeAppData(data, pulled.data);
      merged = true;
      data = saveMergedLocally(mergedData, initialData);
    }

    return { success: false, error: 'Sync conflict after retries', data, merged };
  } catch (err) {
    console.error('Sync Exception:', err);
    return { success: false, error: err, data: initialData };
  }
};

// Serializa pushes: dois pushes concorrentes disputando o CAS só gerariam
// conflito entre si; enfileirar mantém a ordem das edições.
let pushChain: Promise<unknown> = Promise.resolve();

export const SyncService = {
  // Read local data (wrapper around StorageService)
  getLocalData: (): AppData => {
    return StorageService.load();
  },

  /** Escuta merges que atualizaram o armazenamento local (para recarregar a UI). */
  onRemoteMerged: (listener: MergeListener): (() => void) => {
    mergeListeners.add(listener);
    return () => { mergeListeners.delete(listener); };
  },

  // Save data locally and trigger cloud sync
  saveAndSync: async (data: AppData) => {
    // 1. Always save locally first (Offline-first)
    StorageService.save(data);

    // 2. Check if configured
    if (!isSupabaseConfigured) return;

    // 3. Check if user is logged in
    const { data: authData } = await supabase.auth.getSession();
    if (!authData?.session) return;

    // 4. Debounce the cloud save to prevent spamming
    if (saveTimeout) clearTimeout(saveTimeout);

    // Record the pending snapshot before debounce so a fast app close is recoverable.
    const pendingToken = markPendingCloudSync(authData.session.user.id);
    saveTimeout = setTimeout(async () => {
      const result = await SyncService.pushToCloud(data, authData.session!.user.id);
      if (result.success && pendingToken) clearPendingCloudSync(pendingToken);
      // Se o armazenamento local divergiu do que subiu (edição durante o
      // push/merge), agenda outro push para não ficar pendência silenciosa.
      if (result.success && result.data && !sameData(StorageService.load(), result.data)) {
        const retryToken = markPendingCloudSync(authData.session!.user.id);
        const retry = await SyncService.pushToCloud(StorageService.load(), authData.session!.user.id);
        if (retry.success && retryToken) clearPendingCloudSync(retryToken);
      }
    }, SYNC_DEBOUNCE_MS);
  },

  // Push data to Supabase (compare-and-swap por revision + merge em conflito)
  pushToCloud: (data: AppData, userId: string): Promise<PushResult> => {
    const run = () => pushInternal(data, userId);
    const result = pushChain.then(run, run);
    pushChain = result.catch(() => undefined);
    return result;
  },

  // Pull data from Supabase
  pullFromCloud: async (userId: string): Promise<{ data: AppData | null, revision: number | null, error: any }> => {
    try {
      const pulled = await pullInternal(userId);
      return { data: pulled.data, revision: pulled.revision, error: pulled.error };
    } catch (err) {
      return { data: null, revision: null, error: err };
    }
  },

  // Initialize Sync on App Start
  // Returns true if local storage was updated (remote/merged data) and the
  // UI should reload. Nunca apaga alteração local pendente nem escrita
  // remota mais nova sem merge.
  initialize: async (): Promise<boolean> => {
    if (!isSupabaseConfigured) return false;

    try {
      const { data, error } = await supabase.auth.getSession();
      if (error || !data?.session) return false;
      const userId = data.session.user.id;
      const localData = StorageService.load();

      const pending = readPendingCloudSync();
      if (pending) {
        // Never move locally pending financial data between different accounts.
        if (pending.userId !== userId) return false;
        // Mesmo caminho CAS+merge: pendência local não sobrescreve a nuvem.
        const result = await SyncService.pushToCloud(localData, userId);
        if (result.success) clearPendingCloudSync(pending.token);
        return !!result.merged && !!result.data && !sameData(localData, result.data);
      }

      const pulled = await pullInternal(userId);
      if (pulled.error) {
        console.warn('Sync pull failed, keeping local data:', pulled.error);
        return false;
      }

      if (!pulled.data) {
        // No remote data found (new account): push local so it's synced.
        console.log('No remote data found. Pushing local data to cloud...');
        await SyncService.pushToCloud(localData, userId);
        return false;
      }

      if (!pulled.legacy && pulled.revision !== null) {
        storeKnownRevision(userId, pulled.revision);
      }

      // Merge local × remoto (união por entidade): escrita da API enquanto o
      // app estava fechado entra; edição local ainda não sincronizada (mesmo
      // sem marcador) não se perde. Se o merge trouxe algo novo para o
      // local, salva e avisa a UI; se o merge tem algo que o remoto não tem,
      // empurra de volta pelo CAS.
      const merged = mergeAppData(localData, pulled.data);
      const localChanged = !sameData(merged, localData);
      if (localChanged) {
        StorageService.save(merged);
      }
      if (!sameData(merged, pulled.data)) {
        const result = await SyncService.pushToCloud(merged, userId);
        if (!result.success) {
          // Mantém o merge local e marca pendência para a próxima abertura.
          markPendingCloudSync(userId);
        }
        return localChanged || (!!result.data && !sameData(localData, result.data));
      }
      return localChanged;
    } catch (e) {
      console.warn('Sync initialization failed:', e);
      return false;
    }
  },
};

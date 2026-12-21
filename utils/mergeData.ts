import type { AppData, DeletedId } from '../types';

/**
 * Merge por entidade (schema v15) — função pura, sem I/O.
 *
 * Usada pelo sync seguro: quando o push compare-and-swap por `revision`
 * detecta que alguém escreveu na nuvem no meio (app aberto, offline com
 * pendência, ou a API do Muse), o app baixa o remoto e mescla em vez de
 * sobrescrever. Regras:
 *  - união por `id` em cada coleção;
 *  - mesma entidade dos dois lados: vence o `updatedAt` maior
 *    (fallback: `createdAt`/`detectedAt`/`paidAt`); empate fica com o local;
 *  - tombstone (`deletedIds`) mais novo que o `updatedAt` da entidade exclui;
 *    entidade editada depois da exclusão sobrevive e o tombstone cai;
 *  - tombstones são podados após 90 dias.
 */

export const APP_DATA_COLLECTIONS = [
  'transactions',
  'categories',
  'accounts',
  'creditCards',
  'creditCardTransactions',
  'creditCardInvoices',
  'transfers',
  'recurringRules',
  'budgets',
  'pendingPurchases',
  'investmentAccounts',
  'assets',
  'positions',
  'investmentMovements',
  'goals',
  'debts',
] as const;

export type AppDataCollection = (typeof APP_DATA_COLLECTIONS)[number];

export const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

type Entity = { id: string; [key: string]: any };

/** Carimbo de última alteração da entidade (updatedAt, com fallbacks pré-v15). */
export const entityUpdatedAt = (entity: Entity): number => {
  const stamp = entity.updatedAt ?? entity.createdAt ?? entity.detectedAt ?? entity.paidAt ?? 0;
  return typeof stamp === 'number' && Number.isFinite(stamp) ? stamp : 0;
};

const tombstoneKey = (t: DeletedId): string => `${t.collection ?? '*'}:${t.id}`;

/** Remove tombstones vencidos (>90 dias) e duplicados (fica o mais novo). */
export const pruneDeletedIds = (deletedIds: DeletedId[] | undefined, now: number = Date.now()): DeletedId[] => {
  const byKey = new Map<string, DeletedId>();
  for (const tombstone of deletedIds ?? []) {
    if (!tombstone || typeof tombstone.id !== 'string' || typeof tombstone.deletedAt !== 'number') continue;
    if (now - tombstone.deletedAt > TOMBSTONE_TTL_MS) continue;
    const key = tombstoneKey(tombstone);
    const existing = byKey.get(key);
    if (!existing || tombstone.deletedAt > existing.deletedAt) byKey.set(key, tombstone);
  }
  return [...byKey.values()];
};

/** Tombstone aplicável a uma entidade: específico da coleção ou genérico (sem collection). */
const findTombstone = (
  tombstones: Map<string, DeletedId>,
  collection: AppDataCollection,
  id: string,
): DeletedId | undefined => tombstones.get(`${collection}:${id}`) ?? tombstones.get(`*:${id}`);

export const mergeAppData = (local: AppData, remote: AppData, now: number = Date.now()): AppData => {
  const tombstoneList = pruneDeletedIds(
    [...(local.deletedIds ?? []), ...(remote.deletedIds ?? [])],
    now,
  );
  const tombstones = new Map(tombstoneList.map((t) => [tombstoneKey(t), t]));
  // Tombstones que perderam para uma edição mais nova saem do documento.
  const survivingTombstones = new Map(tombstones);

  const merged: any = {
    ...remote,
    ...local,
    version: Math.max(local.version ?? 0, remote.version ?? 0),
  };

  for (const collection of APP_DATA_COLLECTIONS) {
    const byId = new Map<string, Entity>();
    // Remoto primeiro, local por cima só quando é mais novo (ou empate).
    for (const entity of (remote[collection] as Entity[] | undefined) ?? []) {
      if (entity && typeof entity.id === 'string') byId.set(entity.id, entity);
    }
    for (const entity of (local[collection] as Entity[] | undefined) ?? []) {
      if (!entity || typeof entity.id !== 'string') continue;
      const existing = byId.get(entity.id);
      if (!existing || entityUpdatedAt(entity) >= entityUpdatedAt(existing)) {
        byId.set(entity.id, entity);
      }
    }

    // Mesma ocorrência gerada dos dois lados (recorrência automática no app
    // e na API, compra pendente confirmada 2x): generatedKey igual com ids
    // diferentes é duplicata — fica a mais nova.
    const byGeneratedKey = new Map<string, Entity>();
    for (const entity of byId.values()) {
      const key = entity.generatedKey;
      if (typeof key !== 'string' || !key) continue;
      const existing = byGeneratedKey.get(key);
      if (!existing || entityUpdatedAt(entity) > entityUpdatedAt(existing)) {
        byGeneratedKey.set(key, entity);
      }
    }

    merged[collection] = [...byId.values()].filter((entity) => {
      const key = entity.generatedKey;
      if (typeof key === 'string' && key && byGeneratedKey.get(key) !== entity) return false;
      const tombstone = findTombstone(tombstones, collection, entity.id);
      if (!tombstone) return true;
      if (tombstone.deletedAt > entityUpdatedAt(entity)) return false;
      survivingTombstones.delete(tombstoneKey(tombstone));
      return true;
    });
  }

  merged.deletedIds = pruneDeletedIds([...survivingTombstones.values()], now);
  return merged as AppData;
};

const sameEntityContent = (a: Entity, b: Entity): boolean => {
  const strip = (entity: Entity) => {
    const { updatedAt, ...rest } = entity;
    return JSON.stringify(rest);
  };
  return strip(a) === strip(b);
};

/**
 * Carimba mutações locais comparando o documento anterior com o atual:
 * entidade nova ou com conteúdo alterado ganha `updatedAt = now` (nova sem
 * edição posterior pode usar o próprio createdAt/detectedAt), entidade
 * removida vira tombstone. Entidade intacta mantém o `updatedAt` anterior,
 * mesmo que o estado em memória ainda não o tenha (ex.: logo após o load).
 */
export const stampLocalChanges = (
  previous: AppData | null,
  current: AppData,
  now: number = Date.now(),
): AppData => {
  const stamped: any = { ...current };
  const newTombstones: DeletedId[] = [...(current.deletedIds ?? [])];

  for (const collection of APP_DATA_COLLECTIONS) {
    const previousById = new Map<string, Entity>(
      (((previous?.[collection] as Entity[] | undefined) ?? [])
        .filter((e) => e && typeof e.id === 'string')
        .map((e) => [e.id, e])),
    );
    const currentList = ((current[collection] as Entity[] | undefined) ?? [])
      .filter((e) => e && typeof e.id === 'string');
    const currentIds = new Set(currentList.map((e) => e.id));

    stamped[collection] = currentList.map((entity) => {
      const before = previousById.get(entity.id);
      if (!before) {
        // Nova: updatedAt nasce junto (createdAt/detectedAt quando existirem).
        return { ...entity, updatedAt: entity.updatedAt ?? (entityUpdatedAt(entity) || now) };
      }
      if (sameEntityContent(before, entity)) {
        return { ...entity, updatedAt: entity.updatedAt ?? before.updatedAt ?? entityUpdatedAt(before) };
      }
      return { ...entity, updatedAt: now };
    });

    if (previous) {
      for (const id of previousById.keys()) {
        if (!currentIds.has(id)) {
          newTombstones.push({ id, deletedAt: now, collection });
        }
      }
    }
  }

  // Tombstone de entidade que voltou a existir (ex.: desfazer/importar) cai
  // se a entidade é mais nova que a exclusão; o merge também resolve isso,
  // mas limpar aqui evita carregar lixo.
  const alive = new Map<string, number>();
  for (const collection of APP_DATA_COLLECTIONS) {
    for (const entity of stamped[collection] as Entity[]) {
      alive.set(`${collection}:${entity.id}`, entityUpdatedAt(entity));
      alive.set(`*:${entity.id}`, Math.max(alive.get(`*:${entity.id}`) ?? 0, entityUpdatedAt(entity)));
    }
  }
  stamped.deletedIds = pruneDeletedIds(newTombstones, now).filter((t) => {
    const aliveAt = alive.get(tombstoneKey(t));
    return aliveAt === undefined || t.deletedAt > aliveAt;
  });

  return stamped as AppData;
};

/** Tombstones para todas as entidades de um documento (ex.: apagar tudo). */
export const tombstonesForAll = (data: AppData, now: number = Date.now()): DeletedId[] => {
  const tombstones: DeletedId[] = [...(data.deletedIds ?? [])];
  for (const collection of APP_DATA_COLLECTIONS) {
    for (const entity of (data[collection] as Entity[] | undefined) ?? []) {
      if (entity && typeof entity.id === 'string') {
        tombstones.push({ id: entity.id, deletedAt: now, collection });
      }
    }
  }
  return pruneDeletedIds(tombstones, now);
};

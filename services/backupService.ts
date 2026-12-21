import { AppData, BackupFile } from '../types';
import { StorageService } from './storageService';
import { APP_DATA_COLLECTIONS, pruneDeletedIds, tombstonesForAll } from '../utils/mergeData';
import { toast } from 'sonner';

export const BackupService = {
  createBackup: (): BackupFile => {
    const data = StorageService.load();
    return {
      appName: 'Nex Finance',
      schemaVersion: data.version,
      exportedAt: new Date().toISOString(),
      data: data
    };
  },

  downloadBackup: (backup: BackupFile) => {
    const json = JSON.stringify(backup, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    
    const date = new Date().toISOString().split('T')[0];
    const a = document.createElement('a');
    a.href = url;
    a.download = `nex-finance-backup-${date}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    // Save timestamp
    localStorage.setItem('nex-finance-last-backup', new Date().toISOString());
  },

  getLastBackupDate: (): string | null => {
    return localStorage.getItem('nex-finance-last-backup');
  },

  parseBackupFile: async (file: File): Promise<{ isValid: boolean, backup?: BackupFile, error?: string, warning?: string }> => {
    try {
      const text = await file.text();
      const json = JSON.parse(text);

      // 1. Basic Validation
      if (!json || typeof json !== 'object') {
        return { isValid: false, error: 'Arquivo inválido ou corrompido.' };
      }
      if (json.appName !== 'Nex Finance') {
        return { isValid: false, error: 'Este arquivo não é um backup do Nex Finance.' };
      }
      if (!json.data || !Array.isArray(json.data.accounts)) {
         return { isValid: false, error: 'Estrutura de dados incompleta.' };
      }

      const currentVersion = StorageService.load().version;
      let warning = undefined;

      // 2. Version Check
      if (json.schemaVersion > currentVersion) {
        warning = `O backup é de uma versão mais nova (${json.schemaVersion}) que o app atual (${currentVersion}). Alguns dados podem não ser lidos corretamente.`;
      }

      return { isValid: true, backup: json as BackupFile, warning };

    } catch (e) {
      return { isValid: false, error: 'Erro ao ler o arquivo JSON.' };
    }
  },

  applyBackupReplace: (backup: BackupFile) => {
    // Substituir de verdade mesmo com o merge do sync: entidades do backup
    // ganham updatedAt = agora (vencem edições remotas) e o que existia só
    // aqui/na nuvem vira tombstone (não ressuscita no próximo merge).
    // A versão do backup é mantida, então a migração roda no reload se preciso.
    const now = Date.now();
    const current = StorageService.load();
    const replaced: any = { ...backup.data };
    const keptIds = new Set<string>();
    APP_DATA_COLLECTIONS.forEach((collection) => {
      replaced[collection] = (replaced[collection] ?? []).map((entity: any) => {
        keptIds.add(`${collection}:${entity.id}`);
        return { ...entity, updatedAt: now };
      });
    });
    replaced.deletedIds = pruneDeletedIds([
      ...(backup.data.deletedIds ?? []),
      ...tombstonesForAll(current, now).filter((t) => !keptIds.has(`${t.collection}:${t.id}`)),
    ], now);
    StorageService.save(replaced);
    window.location.reload();
  },

  applyBackupMerge: (backup: BackupFile) => {
    const currentData = StorageService.load();
    const newData = backup.data;

    const stats = {
      imported: 0,
      ignored: 0,
      conflicts: 0
    };

    // Helper to merge arrays by ID (prefer local)
    const mergeCollection = <T extends { id: string }>(localList: T[], newList: T[]) => {
       const localMap = new Map(localList.map(item => [item.id, item]));
       
       newList.forEach(item => {
          if (localMap.has(item.id)) {
             stats.conflicts++;
             stats.ignored++;
             // Keep local, do nothing
          } else {
             localMap.set(item.id, item);
             stats.imported++;
          }
       });
       
       return Array.from(localMap.values());
    };

    // Merge all collections
    const mergedData: AppData = {
      ...currentData,
      accounts: mergeCollection(currentData.accounts, newData.accounts || []),
      categories: mergeCollection(currentData.categories, newData.categories || []),
      transactions: mergeCollection(currentData.transactions, newData.transactions || []),
      creditCards: mergeCollection(currentData.creditCards, newData.creditCards || []),
      creditCardTransactions: mergeCollection(currentData.creditCardTransactions, newData.creditCardTransactions || []),
      creditCardInvoices: mergeCollection(currentData.creditCardInvoices, newData.creditCardInvoices || []),
      transfers: mergeCollection(currentData.transfers, newData.transfers || []),
      recurringRules: mergeCollection(currentData.recurringRules, newData.recurringRules || []),
      budgets: mergeCollection(currentData.budgets, newData.budgets || []),
      // New V9, V10, V12 Collections
      investmentAccounts: mergeCollection(currentData.investmentAccounts || [], newData.investmentAccounts || []),
      assets: mergeCollection(currentData.assets || [], newData.assets || []),
      positions: mergeCollection(currentData.positions || [], newData.positions || []),
      investmentMovements: mergeCollection(currentData.investmentMovements || [], newData.investmentMovements || []),
      goals: mergeCollection(currentData.goals || [], newData.goals || []),
      debts: mergeCollection(currentData.debts || [], newData.debts || []),
      pendingPurchases: mergeCollection(currentData.pendingPurchases || [], newData.pendingPurchases || []),
      // Tombstones dos dois lados (podados): exclusão registrada no backup
      // ou aqui continua valendo no merge do sync.
      deletedIds: pruneDeletedIds([
        ...(currentData.deletedIds ?? []),
        ...(newData.deletedIds ?? []),
      ])
    };

    StorageService.save(mergedData);
    
    // We don't force reload here to show the stats, but we should eventually refresh state
    // For simplicity and safety, we reload to ensure all hooks get new data fresh
    setTimeout(() => {
       toast.success(`Importação concluída!\nImportados: ${stats.imported}\nIgnorados (Já existiam): ${stats.ignored}`);
       setTimeout(() => window.location.reload(), 2000);
    }, 100);
  }
};
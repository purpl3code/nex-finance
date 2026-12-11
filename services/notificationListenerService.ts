/**
 * notificationListenerService.ts — Ponte JS para o plugin nativo
 * NotificationListener (Capacitor, Android).
 *
 * O plugin nativo escuta as notificações dos apps de banco e salva cada
 * compra detectada imediatamente em SharedPreferences, para não perder
 * nada se a notificação for dispensada antes de abrir o app. Aqui o
 * JavaScript só lê essa caixa de entrada (e limpa o que já importou).
 *
 * Na web (ou sem o plugin instalado) todos os métodos degradam para
 * valores seguros: sem erro, sem compra — a feature simplesmente não
 * aparece.
 */

import { Capacitor, registerPlugin } from '@capacitor/core';

export interface NativePendingPurchase {
  id: string;
  title: string;
  text: string;
  packageName: string;
  postedAt: number;
}

interface NotificationListenerPlugin {
  isEnabled(): Promise<{ enabled: boolean }>;
  openSettings(): Promise<void>;
  getPendingPurchases(): Promise<{ purchases: NativePendingPurchase[] }>;
  clearPendingPurchase(options: { id: string }): Promise<void>;
}

const NotificationListener = registerPlugin<NotificationListenerPlugin>(
  'NotificationListener'
);

export const NotificationListenerService = {
  /** true só no Android nativo (onde o plugin existe de verdade). */
  isSupported(): boolean {
    try {
      return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
    } catch {
      return false;
    }
  },

  /** O usuário já ativou o Nex Finance em "Acesso a notificações"? */
  async isEnabled(): Promise<boolean> {
    if (!this.isSupported()) return false;
    try {
      const { enabled } = await NotificationListener.isEnabled();
      return enabled;
    } catch (error) {
      console.warn('NotificationListener.isEnabled falhou:', error);
      return false;
    }
  },

  /** Abre a tela do Android "Acesso a notificações" para ativar o app. */
  async openSettings(): Promise<void> {
    if (!this.isSupported()) return;
    try {
      await NotificationListener.openSettings();
    } catch (error) {
      console.warn('NotificationListener.openSettings falhou:', error);
    }
  },

  /** Compras detectadas pelo serviço nativo e ainda não importadas. */
  async fetchPendingPurchases(): Promise<NativePendingPurchase[]> {
    if (!this.isSupported()) return [];
    try {
      const { purchases } = await NotificationListener.getPendingPurchases();
      return Array.isArray(purchases) ? purchases : [];
    } catch (error) {
      console.warn('NotificationListener.getPendingPurchases falhou:', error);
      return [];
    }
  },

  /** Remove uma compra da caixa de entrada nativa (após importar). */
  async clearPendingPurchase(id: string): Promise<void> {
    if (!this.isSupported()) return;
    try {
      await NotificationListener.clearPendingPurchase({ id });
    } catch (error) {
      console.warn('NotificationListener.clearPendingPurchase falhou:', error);
    }
  },
};

import React, { useEffect, useState } from 'react';
import { BellRing, ShieldCheck } from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { NotificationListenerService } from '../services/notificationListenerService';
import { GlassButton } from './ui/GlassButton';

/**
 * Card de Configurações → "Compras automáticas": explica e gerencia a
 * permissão de acesso a notificações do Android, necessária para o app
 * detectar compras no cartão e perguntar se deseja registrá-las.
 *
 * Privacidade: o serviço nativo filtra SOMENTE notificações de apps de
 * banco e tudo fica no celular — nenhum conteúdo de notificação é
 * enviado para fora do aparelho.
 */
export const NotificationPermissionCard: React.FC = () => {
  const isNativeAndroid =
    Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(false);

  const checkStatus = async () => {
    if (!isNativeAndroid) return;
    setChecking(true);
    const result = await NotificationListenerService.isEnabled();
    setEnabled(result);
    setChecking(false);
  };

  useEffect(() => {
    checkStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleOpenSettings = async () => {
    await NotificationListenerService.openSettings();
    // O usuário volta do Android depois de ativar (ou não): recheca.
    setTimeout(checkStatus, 1000);
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 text-sm text-white/50 bg-white/5 px-4 py-3 rounded-xl border border-white/10">
        <div
          className={`w-2 h-2 rounded-full shadow-lg ${
            enabled ? 'bg-emerald-500 shadow-emerald-500/50' : 'bg-amber-500 shadow-amber-500/50'
          }`}
        />
        <span>
          {checking
            ? 'Verificando permissão...'
            : !isNativeAndroid
              ? 'Disponível apenas no app Android.'
              : enabled
                ? 'Ativado — o app pode detectar compras do cartão e Pix.'
                : 'Desativado — ative para detectar compras e Pix automaticamente.'}
        </span>
      </div>

      <p className="text-sm text-slate-300 leading-relaxed">
        Ao comprar no cartão ou enviar/receber um Pix, o Nex Finance lê a
        notificação do banco e, na próxima vez que você abrir o app, pergunta
        se quer registrar — sem digitar nada. Pix enviado vira saída e Pix
        recebido vira entrada.
      </p>

      <div className="flex items-start gap-2 text-xs text-slate-400 bg-white/5 px-4 py-3 rounded-xl border border-white/10">
        <ShieldCheck size={16} className="shrink-0 mt-0.5 text-emerald-400" />
        <span>
          Só são lidas notificações de apps de banco (Nubank, Itaú, Bradesco,
          Santander, C6, Inter, BTG, XP, Caixa e Mercado Pago). Nada é enviado
          para fora do celular e não lemos SMS.
        </span>
      </div>

      {isNativeAndroid && (
        <GlassButton
          onClick={handleOpenSettings}
          icon={<BellRing size={16} />}
          className="w-full sm:w-auto"
        >
          {enabled ? 'Revisar nas configurações do Android' : 'Ativar acesso a notificações'}
        </GlassButton>
      )}

      {isNativeAndroid && !enabled && (
        <p className="text-xs text-slate-500">
          Depois de tocar no botão, ative o Nex Finance em{' '}
          <span className="text-slate-300 font-medium">
            Configurações → Acesso a notificações → Nex Finance
          </span>
          .
        </p>
      )}
    </div>
  );
};

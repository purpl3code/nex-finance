import React, { useState } from 'react';
import { BellRing, Check, X } from 'lucide-react';
import { Account, Category, CreditCard, PendingPurchase } from '../types';
import { ModalShell, ModalBody, ModalFooter } from './ui/ModalShell';
import { GlassButton } from './ui/GlassButton';
import { GlassSelect } from './ui/GlassSelect';

export interface ConfirmPurchaseOptions {
  categoryId: string;
  destination: { type: 'account'; accountId: string } | { type: 'card'; cardId: string };
  installments?: number;
}

interface PendingPurchasePromptProps {
  purchase: PendingPurchase;
  categories: Category[];
  accounts: Account[];
  creditCards: CreditCard[];
  onConfirm: (purchase: PendingPurchase, options: ConfirmPurchaseOptions) => void;
  onDismiss: (id: string) => void;
}

const formatBRL = (value: number) =>
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(value);

const formatDate = (dateStr: string) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('pt-BR');
};

/**
 * Modal exibido ao abrir o app quando há compras detectadas via
 * notificação do banco aguardando confirmação. Mesmo padrão de UX da
 * importação de faturas: detectar → revisar → confirmar.
 */
export const PendingPurchasePrompt: React.FC<PendingPurchasePromptProps> = ({
  purchase,
  categories,
  accounts,
  creditCards,
  onConfirm,
  onDismiss,
}) => {
  const isIncome = purchase.direction === 'income';
  const isPix = purchase.kind === 'pix';
  const availableCategories = categories.filter(c => c.kind === (isIncome ? 'income' : 'expense') && !c.isArchived);
  const [categoryId, setCategoryId] = useState(
    purchase.suggestedCategoryId && availableCategories.some(c => c.id === purchase.suggestedCategoryId)
      ? purchase.suggestedCategoryId
      : availableCategories[0]?.id ?? ''
  );

  const defaultDestination =
    isIncome || creditCards.length === 0
      ? accounts.length > 0
        ? `account:${accounts[0].id}`
        : ''
      : `card:${creditCards[0].id}`;

  const [destination, setDestination] = useState(defaultDestination);
  const [installments, setInstallments] = useState(
    purchase.installments?.total ?? 1
  );

  const isCard = !isIncome && destination.startsWith('card:');
  const destinationGroups = [
    ...(!isIncome && creditCards.length > 0
      ? [{
          label: 'Cartão de Crédito',
          options: creditCards.map(card => ({ value: `card:${card.id}`, label: `💳 ${card.name}` })),
        }]
      : []),
    ...(accounts.length > 0
      ? [{
          label: 'Conta',
          options: accounts.map(acc => ({ value: `account:${acc.id}`, label: `🏦 ${acc.name}` })),
        }]
      : []),
  ];

  const title = isPix
    ? isIncome ? 'Pix recebido detectado' : 'Pix enviado detectado'
    : 'Compra detectada';
  const subtitle = isPix
    ? isIncome
      ? `Detectamos um Pix recebido${purchase.sourceBankName ? ` no ${purchase.sourceBankName}` : ''} de:`
      : `Detectamos um Pix enviado${purchase.sourceBankName ? ` no ${purchase.sourceBankName}` : ''} para:`
    : `Detectamos uma compra${purchase.sourceBankName ? ` no ${purchase.sourceBankName}` : ''}:`;

  const handleConfirm = () => {
    if (!categoryId || !destination) return;
    if (isCard) {
      onConfirm(purchase, {
        categoryId,
        destination: { type: 'card', cardId: destination.replace('card:', '') },
        installments: Math.max(1, installments),
      });
    } else {
      onConfirm(purchase, {
        categoryId,
        destination: { type: 'account', accountId: destination.replace('account:', '') },
      });
    }
  };

  return (
    <ModalShell
      isOpen
      onClose={() => onDismiss(purchase.id)}
      title={title}
    >
      <ModalBody>
        <div className="space-y-5">
          <div className="flex items-start gap-4 bg-white/5 border border-white/10 rounded-2xl p-4">
            <div className="w-11 h-11 shrink-0 rounded-xl bg-blue-500/15 border border-blue-500/20 flex items-center justify-center">
              <BellRing size={22} className="text-blue-400" />
            </div>
            <div className="min-w-0">
              <p className="text-sm text-slate-300">
                {subtitle}
              </p>
              <p className="text-lg font-bold text-white truncate">{purchase.merchant}</p>
              <p className="text-2xl font-extrabold text-white mt-1">{formatBRL(purchase.amount)}</p>
              <p className="text-xs text-slate-400 mt-1">
                {formatDate(purchase.date)}
                {isIncome
                  ? ' • Entrada'
                  : purchase.installments && purchase.installments.total > 1
                    ? ` • Parcela ${purchase.installments.current} de ${purchase.installments.total}`
                    : ' • À vista'}
              </p>
            </div>
          </div>

          <p className="text-sm text-slate-300">
            {isIncome ? 'Quer registrar essa entrada?' : 'Quer registrar essa compra?'}
          </p>

          <GlassSelect
            label="Categoria"
            value={categoryId}
            onChange={(e) => setCategoryId(e.target.value)}
            options={availableCategories.map(cat => ({
              value: cat.id,
              label: `${cat.emoji} ${cat.name}`,
            }))}
          />

          <GlassSelect
            label="Registrar em"
            value={destination}
            onChange={(e) => {
              setDestination(e.target.value);
              if (!e.target.value.startsWith('card:')) setInstallments(1);
            }}
            groups={destinationGroups}
          />

          {isCard && (
            <div>
              <label className="block text-[11px] font-semibold tracking-wide text-slate-400 mb-2 ml-1">
                Parcelas
              </label>
              <input
                type="number"
                min={1}
                max={48}
                value={installments}
                onChange={(e) => setInstallments(Math.max(1, parseInt(e.target.value, 10) || 1))}
                className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white focus:ring-2 focus:ring-blue-500/50 outline-none"
              />
              <p className="text-xs text-slate-500 mt-1.5 ml-1">
                O valor da notificação é o valor de cada parcela.
              </p>
            </div>
          )}
        </div>
      </ModalBody>
      <ModalFooter>
        <GlassButton
          variant="secondary"
          onClick={() => onDismiss(purchase.id)}
          icon={<X size={16} />}
        >
          Ignorar
        </GlassButton>
        <GlassButton
          onClick={handleConfirm}
          disabled={!categoryId || !destination}
          icon={<Check size={16} />}
        >
          Registrar
        </GlassButton>
      </ModalFooter>
    </ModalShell>
  );
};

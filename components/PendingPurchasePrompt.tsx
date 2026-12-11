import React, { useState } from 'react';
import { BellRing, Check, CreditCard, Pencil, QrCode, X } from 'lucide-react';
import { Account, Category, CreditCard as CreditCardType, PendingPurchase } from '../types';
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
  creditCards: CreditCardType[];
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
 * O nome (estabelecimento ou pessoa do Pix) pode ser editado antes
 * de registrar — o valor digitado vira a descrição da transação.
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

  // Nome editável: começa com o nome detectado na notificação e pode
  // ser corrigido antes de registrar (ex.: "IFOOD" -> "iFood almoço").
  const [merchantName, setMerchantName] = useState(purchase.merchant);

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

  const nameLabel = isPix
    ? isIncome ? 'Quem enviou' : 'Quem recebeu'
    : 'Estabelecimento';
  const kindBadge = isPix ? 'Pix' : isIncome ? 'Entrada' : 'Cartão';
  const KindIcon = isPix ? QrCode : isIncome ? BellRing : CreditCard;
  const iconTileClass = isIncome
    ? 'bg-emerald-500/15 border-emerald-500/20 text-emerald-400'
    : isPix
      ? 'bg-[rgb(var(--c-primary-500)/0.15)] border-[rgb(var(--c-primary-500)/0.25)] text-[rgb(var(--c-primary-300))]'
      : 'bg-blue-500/15 border-blue-500/20 text-blue-400';

  const handleConfirm = () => {
    if (!categoryId || !destination) return;
    const finalName = merchantName.trim() || purchase.merchant;
    const confirmedPurchase = { ...purchase, merchant: finalName };
    if (isCard) {
      onConfirm(confirmedPurchase, {
        categoryId,
        destination: { type: 'card', cardId: destination.replace('card:', '') },
        installments: Math.max(1, installments),
      });
    } else {
      onConfirm(confirmedPurchase, {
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
          <div className="glass-inset rounded-2xl p-4 relative overflow-hidden">
            <div className="absolute top-0 inset-x-0 h-px bg-gradient-to-r from-transparent via-white/25 to-transparent pointer-events-none" />
            <div className="flex items-start gap-4">
              <div className={`w-11 h-11 shrink-0 rounded-xl border flex items-center justify-center ${iconTileClass}`}>
                <KindIcon size={22} />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm text-slate-300">
                  {subtitle}
                </p>
                <p className="text-lg font-bold text-white truncate">{merchantName.trim() || purchase.merchant}</p>
                <p className={`text-[28px] leading-tight font-extrabold mt-1 ${isIncome ? 'value-text-positive' : 'value-text-negative'}`}>
                  {isIncome ? '+' : '−'}{formatBRL(purchase.amount)}
                </p>
                <div className="flex flex-wrap items-center gap-1.5 mt-2">
                  <span className="inline-flex items-center rounded-full bg-white/5 border border-white/10 px-2 py-0.5 text-[11px] font-medium text-slate-300">
                    {kindBadge}
                  </span>
                  {purchase.sourceBankName && (
                    <span className="inline-flex items-center rounded-full bg-white/5 border border-white/10 px-2 py-0.5 text-[11px] font-medium text-slate-300">
                      {purchase.sourceBankName}
                    </span>
                  )}
                  <span className="inline-flex items-center rounded-full bg-white/5 border border-white/10 px-2 py-0.5 text-[11px] font-medium text-slate-300">
                    {formatDate(purchase.date)}
                  </span>
                  {!isIncome && purchase.installments && purchase.installments.total > 1 && (
                    <span className="inline-flex items-center rounded-full bg-white/5 border border-white/10 px-2 py-0.5 text-[11px] font-medium text-slate-300">
                      Parcela {purchase.installments.current} de {purchase.installments.total}
                    </span>
                  )}
                  {isIncome && (
                    <span className="inline-flex items-center rounded-full bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
                      Entrada
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>

          <p className="text-sm text-slate-300">
            {isIncome ? 'Quer registrar essa entrada?' : 'Quer registrar essa compra?'}
          </p>

          <div>
            <label className="block text-[11px] font-semibold tracking-wide text-slate-400 mb-2 ml-1">
              {nameLabel}
            </label>
            <div className="relative">
              <Pencil size={15} className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none" />
              <input
                type="text"
                value={merchantName}
                maxLength={60}
                onChange={(e) => setMerchantName(e.target.value)}
                placeholder={purchase.merchant}
                className="w-full bg-white/5 border border-white/10 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white placeholder:text-slate-500 focus:ring-2 focus:ring-[var(--ring)] focus:border-white/20 outline-none"
              />
            </div>
            <p className="text-xs text-slate-500 mt-1.5 ml-1">
              Toque para corrigir o nome — ele vira a descrição do lançamento.
            </p>
          </div>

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
                className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white focus:ring-2 focus:ring-[var(--ring)] outline-none"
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

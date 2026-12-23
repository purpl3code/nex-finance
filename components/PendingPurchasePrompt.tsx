import React, { useEffect, useState } from 'react';
import { BellRing, Check, CreditCard, Pencil, QrCode, X } from 'lucide-react';
import { Account, Category, CreditCard as CreditCardType, PendingPurchase } from '../types';
import { ModalShell, ModalBody, ModalFooter } from './ui/ModalShell';
import { GlassButton } from './ui/GlassButton';
import { GlassSelect } from './ui/GlassSelect';
import { CurrencyInput } from './ui/CurrencyInput';

export interface ConfirmPurchaseOptions {
  categoryId: string;
  destination: { type: 'account'; accountId: string } | { type: 'card'; cardId: string };
  amount: number;
  installments?: number;
  installmentCurrent?: number;
  installmentAmountType?: 'total' | 'per-installment';
}

interface PendingPurchasePromptProps {
  purchase: PendingPurchase;
  categories: Category[];
  accounts: Account[];
  creditCards: CreditCardType[];
  pendingCount?: number;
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
  pendingCount = 1,
  onConfirm,
  onDismiss,
}) => {
  useEffect(() => {
    document.body.classList.add('pending-purchase-prompt-open');
    return () => document.body.classList.remove('pending-purchase-prompt-open');
  }, []);

  const isIncome = purchase.direction === 'income';
  const isPix = purchase.kind === 'pix';
  const availableCategories = categories.filter(c => c.kind === (isIncome ? 'income' : 'expense') && !c.isArchived);
  const [categoryId, setCategoryId] = useState(
    purchase.suggestedCategoryId && availableCategories.some(c => c.id === purchase.suggestedCategoryId)
      ? purchase.suggestedCategoryId
      : availableCategories[0]?.id ?? ''
  );

  // A identificação do estabelecimento nas notificações varia entre bancos;
  // o usuário começa com o campo limpo para não salvar um título incorreto.
  const [merchantName, setMerchantName] = useState('');
  const [amount, setAmount] = useState(String(purchase.amount));
  const [installmentAmountType, setInstallmentAmountType] = useState<'total' | 'per-installment'>(
    purchase.installments && purchase.installments.total > 1 ? 'per-installment' : 'total'
  );
  const amountValue = Number(amount.replace(',', '.'));

  const defaultDestination = isIncome || isPix
    ? accounts.length === 1 ? `account:${accounts[0].id}` : ''
    : creditCards.length + accounts.length === 1
      ? creditCards.length === 1
        ? `card:${creditCards[0].id}`
        : `account:${accounts[0].id}`
      : '';

  const [destination, setDestination] = useState(defaultDestination);
  const [installments, setInstallments] = useState(
    purchase.installments?.total ?? 1
  );
  const [currentInstallment, setCurrentInstallment] = useState(
    Math.min(purchase.installments?.current ?? 1, purchase.installments?.total ?? 1)
  );

  const isCard = !isIncome && !isPix && destination.startsWith('card:');
  const destinationGroups = [
    ...(!isIncome && !isPix && creditCards.length > 0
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

  const subtitle = isPix
    ? isIncome
      ? `Detectamos um Pix recebido${purchase.sourceBankName ? ` no ${purchase.sourceBankName}` : ''} de:`
      : `Detectamos um Pix enviado${purchase.sourceBankName ? ` no ${purchase.sourceBankName}` : ''} para:`
    : `Detectamos uma compra${purchase.sourceBankName ? ` no ${purchase.sourceBankName}` : ''}:`;

  const nameLabel = isPix
    ? isIncome ? 'Quem enviou' : 'Quem recebeu'
    : 'Estabelecimento';
  const kindBadge = isPix ? 'Pix' : isIncome ? 'Entrada' : 'Compra';
  const KindIcon = isPix ? QrCode : isIncome ? BellRing : CreditCard;
  const handleConfirm = () => {
    if (!categoryId || !destination || !Number.isFinite(amountValue) || amountValue <= 0) return;
    const finalName = merchantName.trim();
    const confirmedPurchase = { ...purchase, merchant: finalName, amount: amountValue };
    if (isCard) {
      onConfirm(confirmedPurchase, {
        categoryId,
        destination: { type: 'card', cardId: destination.replace('card:', '') },
        amount: amountValue,
        installments: Math.max(1, installments),
        installmentCurrent: Math.min(currentInstallment, installments),
        installmentAmountType,
      });
    } else {
      onConfirm(confirmedPurchase, {
        categoryId,
        destination: { type: 'account', accountId: destination.replace('account:', '') },
        amount: amountValue,
      });
    }
  };

  return (
    <ModalShell
      isOpen
      onClose={() => onDismiss(purchase.id)}
      title="Revisar lançamento"
      className="!w-[min(520px,94vw)] !max-h-[min(90dvh,760px)]"
    >
      <ModalBody className="!p-4 sm:!p-5">
        <div className="space-y-4">
          <div className="rounded-2xl border border-[rgb(var(--c-primary-500)/0.22)] bg-[linear-gradient(135deg,rgb(var(--c-primary-500)/0.12),rgb(var(--c-bg-900)/0.5))] p-4">
            <div className="flex items-start gap-3">
              <div className="w-11 h-11 shrink-0 rounded-xl bg-[rgb(var(--c-primary-500)/0.17)] text-[rgb(var(--c-primary-300))] flex items-center justify-center">
                <KindIcon size={21} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-[rgb(var(--c-primary-300))]">{kindBadge}</span>
                  {pendingCount > 1 && <span className="text-[11px] text-slate-400">1 de {pendingCount}</span>}
                </div>
                <p className="mt-1 text-sm text-slate-400">{subtitle}</p>
                <p className={`mt-0.5 truncate text-lg font-bold ${merchantName.trim() ? 'text-white' : 'text-slate-500'}`}>
                  {merchantName.trim() || 'Nome não informado'}
                </p>
                <p className={`mt-1 text-2xl font-extrabold ${isIncome ? 'value-text-positive' : 'value-text-negative'}`}>
                  {isIncome ? '+' : '−'}{formatBRL(Number.isFinite(amountValue) ? amountValue : 0)}
                </p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {purchase.sourceBankName && <span className="rounded-full bg-black/15 px-2.5 py-1 text-[11px] text-slate-300">{purchase.sourceBankName}</span>}
                  <span className="rounded-full bg-black/15 px-2.5 py-1 text-[11px] text-slate-300">{formatDate(purchase.date)}</span>
                  {purchase.installments && purchase.installments.total > 1 && (
                    <span className="rounded-full bg-black/15 px-2.5 py-1 text-[11px] text-slate-300">Detectado: {purchase.installments.current}/{purchase.installments.total} parcelas</span>
                  )}
                </div>
              </div>
            </div>
          </div>

          <p className="text-xs text-slate-400">Confira os dados e escolha onde registrar. Nada é salvo até você confirmar.</p>

          <div>
            <label className="mb-2 ml-1 block text-[11px] font-semibold tracking-wide text-slate-400">{nameLabel}</label>
            <div className="relative">
              <Pencil size={15} className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none" />
              <input
                type="text"
                value={merchantName}
                maxLength={60}
                onChange={(e) => setMerchantName(e.target.value)}
                placeholder="Digite um título (opcional)"
                className="w-full rounded-xl border border-white/10 bg-white/[0.035] py-3 pl-10 pr-4 text-sm text-white placeholder:text-slate-500 outline-none transition focus:border-[rgb(var(--c-primary-400)/0.45)] focus:ring-2 focus:ring-[rgb(var(--c-primary-500)/0.15)]"
              />
            </div>
          </div>

          <CurrencyInput label="Valor detectado" value={amount} onChange={setAmount} />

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
            <div className="space-y-2.5 rounded-2xl border border-white/[0.07] bg-white/[0.025] p-3.5">
              <label className="ml-1 block text-[11px] font-semibold tracking-wide text-slate-400">Parcelas</label>
              <input
                type="number"
                min={1}
                max={48}
                value={installments}
                onChange={(e) => {
                  const next = Math.min(48, Math.max(1, parseInt(e.target.value, 10) || 1));
                  setInstallments(next);
                  setCurrentInstallment(current => Math.min(current, next));
                }}
                className="w-full rounded-xl border border-white/10 bg-white/[0.035] px-4 py-3 text-sm text-white outline-none focus:border-[rgb(var(--c-primary-400)/0.45)] focus:ring-2 focus:ring-[rgb(var(--c-primary-500)/0.15)]"
              />
              {installments > 1 ? (
                <>
                  <div>
                    <label className="mb-2 ml-1 block text-[11px] font-semibold tracking-wide text-slate-400">Parcela atual</label>
                    <input
                      type="number"
                      min={1}
                      max={installments}
                      value={currentInstallment}
                      onChange={(e) => setCurrentInstallment(Math.min(installments, Math.max(1, parseInt(e.target.value, 10) || 1)))}
                      className="w-full rounded-xl border border-white/10 bg-white/[0.035] px-4 py-3 text-sm text-white outline-none focus:border-[rgb(var(--c-primary-400)/0.45)] focus:ring-2 focus:ring-[rgb(var(--c-primary-500)/0.15)]"
                    />
                  </div>
                  <p className="ml-1 text-xs text-slate-500">Como o banco informou o valor?</p>
                  <div className="grid grid-cols-2 gap-2">
                    {([
                      ['total', 'Valor total'],
                      ['per-installment', 'Cada parcela'],
                    ] as const).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        onClick={() => setInstallmentAmountType(value)}
                        className={`rounded-xl border px-3 py-2.5 text-xs font-semibold transition ${installmentAmountType === value ? 'border-[rgb(var(--c-primary-400)/0.55)] bg-[rgb(var(--c-primary-500)/0.12)] text-[rgb(var(--c-primary-300))]' : 'border-white/[0.07] bg-white/[0.025] text-slate-400 hover:bg-white/[0.05]'}`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <p className="text-xs text-slate-400">
                    Total das parcelas restantes: <span className="font-semibold text-slate-200">{formatBRL(amountValue * (installmentAmountType === 'per-installment' ? installments - currentInstallment + 1 : (installments - currentInstallment + 1) / installments))}</span>
                  </p>
                </>
              ) : <p className="ml-1 text-xs text-slate-500">Digite 1 se for à vista ou o número de parcelas do cartão.</p>}
            </div>
          )}
          {availableCategories.length === 0 && <p className="rounded-xl border border-amber-500/15 bg-amber-500/[0.06] px-3 py-2.5 text-xs text-amber-300">Não há categoria ativa para este tipo de lançamento. Crie uma categoria antes de registrar.</p>}
          {destinationGroups.length === 0 && <p className="rounded-xl border border-amber-500/15 bg-amber-500/[0.06] px-3 py-2.5 text-xs text-amber-300">{!isIncome && !isPix ? 'Cadastre uma conta ou cartão para registrar este lançamento.' : 'Cadastre uma conta para registrar este lançamento.'}</p>}
        </div>
      </ModalBody>
      <ModalFooter className="!grid !grid-cols-2 !gap-2 !px-4 !py-3 sm:!px-5">
        <GlassButton
          variant="secondary"
          onClick={() => onDismiss(purchase.id)}
          icon={<X size={16} />}
          className="w-full"
        >
          Ignorar
        </GlassButton>
        <GlassButton
          onClick={handleConfirm}
          disabled={!categoryId || !destination || !Number.isFinite(amountValue) || amountValue <= 0}
          icon={<Check size={16} />}
          className="w-full"
        >
          Registrar
        </GlassButton>
      </ModalFooter>
    </ModalShell>
  );
};

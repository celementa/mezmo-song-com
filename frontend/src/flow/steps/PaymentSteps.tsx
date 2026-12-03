/**
 * Шаги вокруг оплаты варианта 1: экран сравнения «разовая vs подписка»
 * (только ценовые плечи, выбор предлагается ДО оплаты; что предвыбрано, задаёт
 * плечо) и оплата — переход на форму UnitPay (features/payment/UnitPayCheckout).
 */

import { useState, type ReactNode } from 'react'
import { Check, Lightbulb } from 'lucide-react'

import { StepShell } from '@/routes/create/StepShell'
import { formatMoney, type OrderCurrency } from '@/lib/currency'
import { UnitPayCheckout, type PaymentMode, type PaymentStart } from '@/features/payment/UnitPayCheckout'
import { useTr } from '@/lib/lang'
import type { ShellPassthrough } from './BriefSteps'

export function CompareStep({
  shell,
  oneTimePrice,
  subscriptionPrice,
  currency,
  defaultChoice,
  busy,
  onSubscribe,
  onOneTime,
  consents,
  consentsAgreed,
}: {
  shell: ShellPassthrough
  oneTimePrice: number
  subscriptionPrice: number
  currency: OrderCurrency
  /** Что предвыбрано — задаёт плечо (v20: тест предвыбора по умолчанию). */
  defaultChoice: 'subscription' | 'onetime'
  busy: boolean
  onSubscribe: () => void
  onOneTime: () => void
  /** Галочки согласий перед оплатой. */
  consents?: ReactNode
  /** false — галочки не приняты, кнопка продолжения заблокирована. */
  consentsAgreed?: boolean
}) {
  const [choice, setChoice] = useState<'subscription' | 'onetime'>(defaultChoice)
  const tr = useTr()
  const fmt = (n: number) => formatMoney(n, currency)

  return (
    <StepShell
      {...shell}
      busy={busy}
      eyebrow={tr('Перед оплатой', 'Before you pay')}
      headline={tr(
        'Прежде чем платить за одну песню — у нас есть идея получше',
        'Before you pay for a single song, we have a better idea',
      )}
      subhead={tr(
        'Подписка дешевле разовой покупки и даёт песни каждый месяц, а не одну.',
        'A subscription costs less than a single song and gives you a new song every month, not just one.',
      )}
      primaryLabel={
        choice === 'subscription'
          ? tr(`Оплатить ${fmt(subscriptionPrice)}/мес`, `Pay ${fmt(subscriptionPrice)}/mo`)
          : tr(`Оплатить ${fmt(oneTimePrice)}`, `Pay ${fmt(oneTimePrice)}`)
      }
      onPrimary={choice === 'subscription' ? onSubscribe : onOneTime}
      primaryDisabled={consentsAgreed === false || busy}
    >
      <div className="flex items-center gap-2 text-[#B9852E]">
        <Lightbulb className="h-4 w-4" />
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <CompareCard
          selected={choice === 'subscription'}
          onSelect={() => setChoice('subscription')}
          price={fmt(subscriptionPrice)}
          note={tr('в месяц, без ограничений', 'per month, unlimited')}
          items={[tr('Неограниченное число песен', 'Unlimited songs'), tr('Отмена в любой момент', 'Cancel anytime')]}
        />
        <CompareCard
          selected={choice === 'onetime'}
          onSelect={() => setChoice('onetime')}
          price={fmt(oneTimePrice)}
          note={tr('разово, 1 песня', 'one-time, 1 song')}
          items={[tr('1 готовая песня', '1 finished song'), tr('Доступ навсегда', 'Lifetime access')]}
        />
      </div>
      {/* Условия автосписания — до кнопки оплаты: тариф сразу открывает форму
          провайдера, а по требованиям банка человек должен увидеть их заранее. */}
      {choice === 'subscription' ? (
        <p className="mt-4 rounded-2xl border border-[#EFE4D2] bg-[#FDFBF7] p-3.5 text-xs leading-relaxed text-[#6b6259]">
          {tr(
            `Подписка продлевается автоматически: ${fmt(subscriptionPrice)} списывается с карты каждый месяц, пока вы её не отмените. Отменить можно в любой момент в личном кабинете или по ссылке в письме — доступ сохранится до конца оплаченного периода.`,
            `Your subscription renews automatically: ${fmt(subscriptionPrice)} is charged to your card every month until you cancel. You can cancel anytime in your account or via the link in our emails, and access continues until the end of the paid period.`,
          )}
        </p>
      ) : null}
      {/* Российская ветка: VPN ломает оплату — банк видит зарубежный IP и
          отклоняет платёж. Предупреждаем до нажатия кнопки оплаты. */}
      {currency === 'RUB' ? (
        <div className="mt-4 rounded-2xl border border-[#EAD3A6] bg-[#FFF7E6] p-3.5 text-xs leading-relaxed text-[#6b5320]">
          <p className="font-bold">{tr('Выключите VPN перед оплатой', 'Turn off VPN before paying')}</p>
          <p className="mt-1">
            {tr(
              'Российские карты и СБП не проходят с зарубежного IP — банк отклонит платёж. Отключите VPN, обновите страницу и попробуйте снова.',
              'Russian cards and SBP do not work from a foreign IP — the bank will decline the payment. Turn off the VPN, reload the page and try again.',
            )}
          </p>
        </div>
      ) : null}
      {consents}
    </StepShell>
  )
}

function CompareCard({
  selected,
  onSelect,
  price,
  note,
  items,
}: {
  selected: boolean
  onSelect: () => void
  price: string
  note: string
  items: string[]
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={`rounded-2xl border-2 p-4 text-left transition ${
        selected ? 'border-[#e3c98f] bg-[#FCF6EA]' : 'border-[#EFE4D2] bg-white hover:border-[#e3d0ad]'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-xl font-bold text-[#151210]">{price}</p>
          <p className="text-[11px] text-[#9c9186]">{note}</p>
        </div>
        <span
          className={`mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 ${
            selected ? 'border-[#B9852E]' : 'border-[#d9cfbf]'
          }`}
        >
          {selected ? <span className="h-2 w-2 rounded-full bg-[#B9852E]" /> : null}
        </span>
      </div>
      <ul className={`mt-3 space-y-1 text-[11px] ${selected ? 'text-[#3b352f]' : 'text-[#6b6259]'}`}>
        {items.map((it) => (
          <li key={it} className="flex gap-1.5">
            <Check className={`h-3 w-3 shrink-0 ${selected ? 'text-[#2f7a45]' : 'text-[#b4a893]'}`} /> {it}
          </li>
        ))}
      </ul>
    </button>
  )
}

/** Оплата: сводка, согласие с офертой и переход на форму UnitPay. */
export function CheckoutStep({
  shell,
  amount,
  currency,
  orderRef,
  provider,
  legalEntity,
  original,
  perMonth = false,
  offerAgreed,
  dataAgreed,
  onOfferAgreedChange,
  onDataAgreedChange,
  consentsMoved = false,
  start,
  onPaid,
}: {
  shell: ShellPassthrough
  amount: number
  currency: OrderCurrency
  orderRef?: string | null
  provider?: 'yookassa' | 'stripe' | 'unitpay'
  /** Юрлицо документов по выбранной ветке: 'ru' — МБК, 'en' — FZCO. */
  legalEntity?: 'ru' | 'en'
  original?: number | null
  /** Первый платёж подписки: сумма подписана «в месяц». */
  perMonth?: boolean
  offerAgreed?: boolean
  dataAgreed?: boolean
  onOfferAgreedChange?: (checked: boolean) => void
  onDataAgreedChange?: (checked: boolean) => void
  consentsMoved?: boolean
  start: (mode: PaymentMode) => Promise<PaymentStart>
  onPaid: () => void
}) {
  return (
    <UnitPayCheckout
      shell={{ ...shell, canGoBack: true }}
      amount={amount}
      currency={currency}
      orderRef={orderRef}
      provider={provider}
      legalEntity={legalEntity}
      original={original}
      perMonth={perMonth}
      offerAgreed={offerAgreed}
      dataAgreed={dataAgreed}
      onOfferAgreedChange={onOfferAgreedChange}
      onDataAgreedChange={onDataAgreedChange}
      consentsMoved={consentsMoved}
      start={start}
      onPaid={onPaid}
    />
  )
}

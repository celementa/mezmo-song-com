import { useState, type ReactNode } from 'react'
import { Check } from 'lucide-react'

import { StepShell } from '@/routes/create/StepShell'
import { useLang, useTr } from '@/lib/lang'

export type PaymentBranch = 'ru' | 'intl'

type Shell = {
  stepIndex: number
  stepTotal: number
  onBack: () => void
  canGoBack: boolean
  busy?: boolean
  error?: string | null
}

/**
 * Шаг «Как вам удобнее оплатить?» — единственное место, где во флоу появляется
 * цена. До выбора ветки ни рублей, ни долларов не показываем: валюта и
 * провайдер зависят только от выбора покупателя, а не от языка сайта.
 */
export function PaymentMethodStep({
  shell,
  value,
  onChoose,
  renderConsents,
  consentsAgreed,
}: {
  shell: Shell
  value: PaymentBranch | null
  onChoose: (branch: PaymentBranch) => void
  /** Галочки согласий для выбранной ветки (юрлицо зависит от неё). */
  renderConsents?: (branch: PaymentBranch) => ReactNode
  /** undefined — согласий на этом шаге нет; false — не приняты, дальше нельзя. */
  consentsAgreed?: boolean
}) {
  const tr = useTr()
  const lang = useLang()
  const [choice, setChoice] = useState<PaymentBranch | null>(value)
  // value приходит с сервера после выбора; choice — локальный клик. Берём
  // первое непустое, без setState в эффекте (react-hooks/set-state-in-effect).
  const selected = choice ?? value

  const ruOption = (
    <PaymentOption
      key="ru"
      selected={selected === 'ru'}
      onSelect={() => setChoice('ru')}
      flag="🇷🇺"
      title={tr('Российская карта', 'Russian card')}
      subtitle={tr('Оплата в рублях', 'Payment in rubles')}
      methods={lang === 'en' ? ['Mir', 'SBP', 'SberPay', 'T-Pay', 'YooMoney'] : ['Мир', 'СБП', 'SberPay', 'T-Pay', 'ЮMoney']}
    />
  )
  const intlOption = (
    <PaymentOption
      key="intl"
      selected={selected === 'intl'}
      onSelect={() => setChoice('intl')}
      flag="🌍"
      title={tr('Международная карта', 'International card')}
      subtitle={tr('Оплата в долларах (USD)', 'Payment in US dollars (USD)')}
      methods={['Visa', 'Mastercard', 'Apple Pay', 'Google Pay']}
    />
  )

  return (
    <StepShell
      {...shell}
      eyebrow={tr('Оплата', 'Payment')}
      headline={tr('Как вам удобнее оплатить?', 'How would you like to pay?')}
      subhead={tr(
        'От выбора зависит валюта и платёжная страница.',
        'Your choice sets the currency and the payment page.',
      )}
      primaryLabel={tr('Продолжить', 'Continue')}
      onPrimary={() => {
        if (selected) onChoose(selected)
      }}
      primaryDisabled={!selected || shell.busy || consentsAgreed === false}
    >
      {/* На EN большинство платит международной картой — она первой, а названия
          российских методов там латиницей. */}
      <div className="mt-4 grid gap-3" role="radiogroup" aria-label={tr('Способ оплаты', 'Payment method')}>
        {lang === 'en' ? [intlOption, ruOption] : [ruOption, intlOption]}
      </div>
      <p className="mt-4 text-xs leading-relaxed text-[#9c9186]">
        {tr(
          'Оплата проходит на защищённой странице провайдера. Данные карты мы не видим.',
          'Payment is processed on the provider’s secure page. We never see your card details.',
        )}
      </p>
      {selected ? renderConsents?.(selected) : null}
    </StepShell>
  )
}

function PaymentOption({
  selected,
  onSelect,
  flag,
  title,
  subtitle,
  methods,
}: {
  selected: boolean
  onSelect: () => void
  flag: string
  title: string
  subtitle: string
  methods: string[]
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
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="text-2xl leading-none" aria-hidden>
            {flag}
          </span>
          <div>
            <div className="text-base font-bold text-[#151210]">{title}</div>
            <div className="mt-0.5 text-xs text-[#6b6259]">{subtitle}</div>
            <div className="mt-3 flex flex-wrap gap-1.5">
              {methods.map((m) => (
                <span key={m} className="rounded-md border border-[#E7DAC5] bg-white px-1.5 py-0.5 text-[10px] font-semibold text-[#5d554b]">
                  {m}
                </span>
              ))}
            </div>
          </div>
        </div>
        <span
          className={`mt-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${
            selected ? 'border-[#B9852E] bg-[#B9852E]' : 'border-[#d9cfbf]'
          }`}
        >
          {selected ? <Check className="h-3 w-3 text-white" /> : null}
        </span>
      </div>
    </button>
  )
}

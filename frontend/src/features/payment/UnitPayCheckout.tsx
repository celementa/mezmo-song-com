/**
 * Шаг оплаты mezmo-song.com: сумма, обязательные согласия (требование банка)
 * и переход к платёжной форме провайдера.
 *
 * Сервер заводит платёж (initPayment) только по кнопке, а не при показе шага:
 * без принятых согласий платить нельзя. Сама форма всегда открывается отдельным
 * экраном: Stripe — /pay/stripe, ЮKassa — /pay/yookassa, UnitPay — /pay/unitpay.
 * Нет widgetUrl — переход на форму по confirmationUrl, откуда провайдер
 * возвращает на resultUrl, который задал сервер.
 */

import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ShieldCheck } from 'lucide-react'

import { StepShell } from '@/routes/create/StepShell'
import { formatMoney, type OrderCurrency } from '@/lib/currency'
import { intlLocale, localePath, useLang, useTr } from '@/lib/lang'
import { legalEntityForProvider, type LegalEntity } from '@/lib/site'
import { PaymentLogos } from '@/components/landing/PaymentLogos'
import { PaymentConsents } from './PaymentConsents'
import { saveStripeSession } from './stripeSession'
import { saveUnitpaySession } from './unitpaySession'
import { saveYookassaSession } from './yookassaSession'

export type PaymentMode = 'embedded' | 'redirect'

/** Ответ любой ручки, заводящей платёж (initiate-payment и т. п.). */
export type PaymentStart = {
  /** Кто выставил счёт: от него зависит, какую форму показывать. */
  provider?: 'yookassa' | 'stripe' | 'unitpay'
  confirmationUrl?: string
  /** Форма UnitPay для открытия во iframe и куда вести после оплаты в нём. */
  widgetUrl?: string
  returnUrl?: string
  /** Встроенная форма Stripe: client_secret и публичный ключ. */
  clientSecret?: string
  publishableKey?: string
  sessionId?: string
  /** Виджет ЮKassa: confirmation_token из платежа и адрес возврата. */
  confirmationToken?: string
  paymentId?: string
  /** Оплата не нужна: цена 0 или mock-режим стенда. */
  paid?: boolean
  activated?: boolean
  /** Подписка на этот email уже была: песня вошла в неё без оплаты. */
  existing?: boolean
  accessUntil?: string | null
  orderId?: string
}

/** Заказ уже оплачен — уведомление UnitPay просто не доехало до сервера. */
const SETTLED_ERRORS = ['already_paid', 'not_pending']

/**
 * Текст на отказ сервера. Отказы разных причин раньше выглядели одинаково
 * («Не получилось перейти к оплате»), и человек не понимал, что именно
 * произошло и что делать дальше.
 */
function paymentErrorText(msg: string, tr: (ru: string, en: string) => string): string {
  if (msg === 'subscriptions_unavailable') {
    return tr(
      'Подписку нельзя оформить этим способом оплаты. Вернитесь назад и выберите оплату одной песни.',
      'A subscription cannot be purchased with this payment method. Go back and choose a one-time song.',
    )
  }
  if (msg === 'price_unavailable') {
    return tr(
      'Цена для этого способа оплаты не настроена. Попробуйте другой способ.',
      'The price for this payment method is not configured. Please choose another method.',
    )
  }
  if (msg === 'payments_unavailable') {
    return tr(
      'Оплата этим способом временно недоступна. Попробуйте другой способ или повторите через пару минут.',
      'This payment method is temporarily unavailable. Try another one or retry in a couple of minutes.',
    )
  }
  return tr('Не получилось перейти к оплате. Попробуйте ещё раз.', "Couldn't open payment. Please try again.")
}

export function UnitPayCheckout({
  shell,
  amount,
  currency,
  orderRef,
  provider = 'unitpay',
  legalEntity,
  original,
  perMonth = false,
  offerAgreed: offerAgreedProp,
  dataAgreed: dataAgreedProp,
  onOfferAgreedChange,
  onDataAgreedChange,
  consentsMoved = false,
  start,
  onPaid,
}: {
  shell: { stepIndex: number; stepTotal: number; onBack: () => void; canGoBack: boolean }
  /** Сумма в валюте заказа: рубли или доллары. */
  amount: number
  currency: OrderCurrency
  /** Публичный ref заказа — для возврата, если провайдер не позвал return_url. */
  orderRef?: string | null
  /** Провайдер ветки: ЮKassa/Stripe/UnitPay. */
  provider?: 'yookassa' | 'stripe' | 'unitpay'
  /**
   * Юрлицо документов: 'ru' — ООО «МБК», 'en' — Celementa FZCO. Приходит из
   * выбранной ветки, а не из языка страницы. Без него определяется по
   * провайдеру (ЮKassa → МБК, Stripe/UnitPay → FZCO).
   */
  legalEntity?: LegalEntity
  original?: number | null
  perMonth?: boolean
  /** Состояние галочек, если они вынесены на предыдущий шаг. */
  offerAgreed?: boolean
  dataAgreed?: boolean
  onOfferAgreedChange?: (checked: boolean) => void
  onDataAgreedChange?: (checked: boolean) => void
  /** true — галочки уже на предыдущем шаге, здесь только статус. */
  consentsMoved?: boolean
  start: (mode: PaymentMode) => Promise<PaymentStart>
  onPaid: () => void
}) {
  const tr = useTr()
  const lang = useLang()
  const entity = legalEntity ?? legalEntityForProvider(provider)
  const money = (value: number) => formatMoney(value, currency) + (perMonth ? tr('/мес', '/mo') : '')
  // Две отдельные галочки: банк требует явное подтверждение оферты, а обработка
  // ПДн — отдельное согласие. Если они вынесены на предыдущий шаг, состояние
  // приходит сверху; локальный fallback оставлен для прямых вызовов.
  const [localOfferAgreed, setLocalOfferAgreed] = useState(false)
  const [localDataAgreed, setLocalDataAgreed] = useState(false)
  const offerAgreed = offerAgreedProp ?? localOfferAgreed
  const dataAgreed = dataAgreedProp ?? localDataAgreed
  const setOfferAgreed = onOfferAgreedChange ?? setLocalOfferAgreed
  const setDataAgreed = onDataAgreedChange ?? setLocalDataAgreed
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Ответ «подписка уже активна»: вместо молчаливого перехода — экран с
  // объяснением, почему платить не нужно, и ссылкой на песню.
  const [existingSub, setExistingSub] = useState<{ accessUntil: string | null; orderId: string } | null>(null)

  // Возврат из банка/формы оплаты по «назад» восстанавливает страницу из
  // bfcache с busy=true: запрос давно завершился, а кнопка навсегда остаётся
  // «Открываем оплату…». Сбрасываем ожидание, когда вкладка снова видима.
  useEffect(() => {
    const reset = () => {
      if (document.visibilityState === 'visible') setBusy(false)
    }
    window.addEventListener('pageshow', reset)
    document.addEventListener('visibilitychange', reset)
    return () => {
      window.removeEventListener('pageshow', reset)
      document.removeEventListener('visibilitychange', reset)
    }
  }, [])

  const pay = async () => {
    if (!offerAgreed) {
      setError(
        tr(
          'Чтобы перейти к оплате, примите условия Пользовательского соглашения.',
          'To continue to payment, please accept the Terms of Service.',
        ),
      )
      return
    }
    if (!dataAgreed) {
      setError(
        tr(
          'Чтобы перейти к оплате, дайте согласие на обработку персональных данных.',
          'To continue to payment, please consent to the processing of personal data.',
        ),
      )
      return
    }
    setError(null)
    setBusy(true)
    try {
      // ЮKassa и Stripe показывают свою форму прямо на сайте; UnitPay —
      // редиректом (в тестовом режиме) либо своим виджетом (widgetUrl).
      //
      // На мобильном для ЮKassa выбираем redirect: виджет с СБП уводит оплату
      // в банк/новую вкладку, и `success` в исходной вкладке не приходит.
      // Redirect-страница ЮKassa сама возвращает на return_url.
      const mobile = window.matchMedia('(max-width: 767px)').matches
      const mode: PaymentMode =
        provider === 'stripe' || (provider === 'yookassa' && !mobile) ? 'embedded' : 'redirect'
      const res = await start(mode)
      if ((res.provider === 'stripe' || provider === 'stripe') && res.clientSecret) {
        if (!res.publishableKey || !res.returnUrl) {
          setError(tr('Stripe не настроен. Попробуйте другой способ оплаты.', 'Stripe is not configured. Please choose another payment method.'))
          return
        }
        // Форма Stripe открывается на отдельной странице: на экране только она,
        // без сводки, согласия и прокрутки. client_secret — в sessionStorage.
        saveStripeSession({
          clientSecret: res.clientSecret,
          publishableKey: res.publishableKey,
          returnUrl: res.returnUrl,
          ...(orderRef ? { orderRef } : {}),
        })
        window.location.assign(localePath('/pay/stripe'))
        return
      }
      if (res.confirmationToken && res.returnUrl) {
        // Форма ЮKassa открывается на отдельной странице: на экране только она,
        // без сводки и автоскролла. confirmation_token — в sessionStorage.
        saveYookassaSession({
          confirmationToken: res.confirmationToken,
          returnUrl: res.returnUrl,
          ...(orderRef ? { orderRef } : {}),
        })
        window.location.assign(localePath('/pay/yookassa'))
        return
      }
      if (res.widgetUrl && res.returnUrl) {
        // Форма UnitPay тоже открывается отдельным экраном: на странице только
        // iframe провайдера, без сводки заказа под ним.
        saveUnitpaySession({
          widgetUrl: res.widgetUrl,
          returnUrl: res.returnUrl,
          ...(orderRef ? { orderRef } : {}),
        })
        window.location.assign(localePath('/pay/unitpay'))
        return
      }
      if (res.confirmationUrl) {
        window.location.assign(res.confirmationUrl)
        return
      }
      if (res.existing && res.orderId) {
        setExistingSub({ accessUntil: res.accessUntil ?? null, orderId: res.orderId })
        setBusy(false)
        return
      }
      if (res.paid || res.activated) {
        onPaid()
        return
      }
      setError(tr('Не получилось перейти к оплате. Попробуйте ещё раз.', "Couldn't open payment. Please try again."))
    } catch (e) {
      const msg = e instanceof Error ? e.message : ''
      if (SETTLED_ERRORS.includes(msg)) {
        onPaid()
        return
      }
      setError(paymentErrorText(msg, tr))
    }
    setBusy(false)
  }

  const linkClass = 'font-semibold text-[#8a6621] underline underline-offset-2 hover:text-[#151210]'

  if (existingSub) {
    const until = existingSub.accessUntil
      ? new Date(existingSub.accessUntil).toLocaleDateString(intlLocale(lang), { day: 'numeric', month: 'long' })
      : null
    const songPath = localePath(`/order/${encodeURIComponent(existingSub.orderId)}`)
    return (
      <StepShell
        {...shell}
        eyebrow={tr('Подписка', 'Subscription')}
        headline={
          until
            ? tr(`У вас уже есть подписка до ${until}`, `You already have a subscription until ${until}`)
            : tr('У вас уже есть подписка', 'You already have a subscription')
        }
        subhead={tr('Эта песня входит в неё — платить не нужно.', 'This song is included — no payment needed.')}
        hideNav
      >
        <p className="text-sm text-[#3b352f]">
          {tr('Песня будет готова здесь:', 'Your song will be ready here:')}{' '}
          <Link to={songPath} className={linkClass}>
            {tr('открыть песню', 'open song')}
          </Link>
        </p>
      </StepShell>
    )
  }

  return (
    <StepShell
      {...shell}
      busy={busy}
      error={error}
      eyebrow={tr('Оплата', 'Payment')}
      headline={tr('Ваш заказ', 'Your order')}
      subhead={
        perMonth
          ? tr(
              'Подписка: неограниченное число песен по вашим историям. Списание раз в месяц, отмена в любой момент.',
              'Subscription: unlimited songs based on your stories. Billed monthly, cancel anytime.',
            )
          : tr(
              'Персональная песня по вашей истории: аудиофайл и текст, доступ навсегда.',
              'A personal song based on your story: audio file and lyrics, lifetime access.',
            )
      }
      primaryLabel={
        busy
          ? tr('Открываем оплату…', 'Opening payment…')
          : tr(`Оплатить ${money(amount)}`, `Pay ${money(amount)}`)
      }
      onPrimary={() => void pay()}
      primaryDisabled={!offerAgreed || !dataAgreed || busy}
    >
      <div className="rounded-2xl border border-[#EFE4D2] bg-white p-4">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-sm text-[#6b6259]">{tr('К оплате', 'Total')}</span>
          <span className="text-2xl font-bold text-[#151210]">
            {money(amount)}
            {/* Зачёркнутая — цена разовой песни; рядом с ценой в месяц она путает. */}
            {original && original > amount && !perMonth ? (
              <span className="ml-2 text-sm font-normal text-[#b4a893] line-through">{formatMoney(original, currency)}</span>
            ) : null}
          </span>
        </div>
      </div>

      {/* Условия автосписания до оплаты — то же, что в разделе «Подписка» оферты. */}
      {perMonth ? (
        <p className="mt-4 rounded-2xl border border-[#EFE4D2] bg-[#FDFBF7] p-3.5 text-xs leading-relaxed text-[#6b6259]">
          {tr(
            `Подписка продлевается автоматически: ${formatMoney(amount, currency)} списывается с карты каждый месяц, пока вы её не отмените. Отменить можно в любой момент в личном кабинете или по ссылке в письме — доступ сохранится до конца оплаченного периода.`,
            `Your subscription renews automatically: ${formatMoney(amount, currency)} is charged to your card every month until you cancel. You can cancel anytime in your account or via the link in our emails, and access continues until the end of the paid period.`,
          )}
        </p>
      ) : null}

      {/* Российская ветка: VPN ломает оплату — банк видит зарубежный IP и
          отклоняет платёж. Предупреждаем до нажатия «Оплатить», а не после. */}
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

      {consentsMoved ? (
        <p className="mt-4 rounded-2xl border border-[#EFE4D2] bg-[#FDFBF7] p-3.5 text-xs leading-relaxed text-[#6b6259]">
          {offerAgreed && dataAgreed
            ? tr(
                'Согласия с офертой и обработкой персональных данных приняты на предыдущем шаге.',
                'The terms and data-processing consents were accepted on the previous step.',
              )
            : tr(
                'Вернитесь на предыдущий шаг и примите условия — без этого оплатить нельзя.',
                'Go back one step and accept the terms — payment is unavailable without them.',
              )}
        </p>
      ) : (
        <PaymentConsents
          entity={entity}
          offerAgreed={offerAgreed}
          dataAgreed={dataAgreed}
          onOfferChange={(checked) => {
            setOfferAgreed(checked)
            setError(null)
          }}
          onDataChange={(checked) => {
            setDataAgreed(checked)
            setError(null)
          }}
        />
      )}

      <p className="mt-4 text-xs text-[#6b6259]">
        {provider === 'stripe'
          ? tr('Оплата картой проходит на защищённой форме Stripe прямо на сайте.', 'Card payment is processed in Stripe’s secure form right on this site.')
          : provider === 'yookassa'
            ? tr('Оплата картой или через СБП проходит на защищённой форме ЮKassa прямо на сайте.', 'Card or SBP payment is processed in YooKassa’s secure form right on this site.')
            : tr('Оплата проходит в защищённом окне UnitPay прямо на сайте.', 'Payment is processed in UnitPay’s secure window right on this site.')}
      </p>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
        <p className="inline-flex items-center gap-1.5 text-xs text-[#9c9186]">
          <ShieldCheck className="h-3.5 w-3.5" />{' '}
          {tr('Данные карты мы не видим — их обрабатывает платёжный провайдер (PCI DSS).', 'We never see your card details — they are handled by the payment provider (PCI DSS).')}
        </p>
        {provider === 'stripe' ? <StripeLogos /> : provider === 'yookassa' ? <RuLogos /> : <PaymentLogos />}
      </div>
    </StepShell>
  )
}

function RuLogos() {
  // На EN названия методов латиницей: кириллица там читается как ошибка вёрстки.
  const lang = useLang()
  const methods = lang === 'en' ? ['Mir', 'SBP', 'SberPay', 'T-Pay', 'YooMoney'] : ['Мир', 'СБП', 'SberPay', 'T-Pay', 'ЮMoney']
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-semibold text-[#5d554b]">
      {methods.map((m) => (
        <span key={m} className="rounded-md border border-[#E7DAC5] bg-white px-1.5 py-0.5">{m}</span>
      ))}
    </div>
  )
}

function StripeLogos() {
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-semibold text-[#5d554b]">
      {['Visa', 'Mastercard', 'Apple Pay', 'Google Pay'].map((m) => (
        <span key={m} className="rounded-md border border-[#E7DAC5] bg-white px-1.5 py-0.5">{m}</span>
      ))}
    </div>
  )
}

import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Loader2 } from 'lucide-react'

import { apiGet, apiPatch, apiPost } from '@/lib/http'
import { getAttribution } from '@/lib/attribution'
import { reportFlowStep } from '@/lib/flowSteps'
import { trackPixelEvent } from '@/features/analytics/MetaPixel'
import { trackTikTokEvent } from '@/features/analytics/TikTokPixel'
import { CREAM } from '@/routes/create/StepShell'
import type { FlowConfig } from './useFlowConfig'
import { getLang, localePath, useLang, useTr } from '@/lib/lang'
import { CUSTOM_GENRE, EMPTY_ANSWERS, GENRES, answerFromWire, answerText, type FlowAnswers } from './types'
import { clearFlowDraft, loadFlowDraft, saveFlowDraft, searchWithStep, stepFromSearch } from './draft'
import { EmailStep, EmotionStep, OccasionStep, RecipientStep, StoryStep, answersGenre } from './steps/BriefSteps'
import { GeneratingStep, PreviewStep, SpeedupStep } from './steps/GenerationSteps'
import { CheckoutStep, CompareStep } from './steps/PaymentSteps'
import { PaymentMethodStep, type PaymentBranch } from '@/features/payment/PaymentMethodStep'
import { PaymentConsents } from '@/features/payment/PaymentConsents'
import { canSellSubscription } from '@/features/payment/capabilities'
import { currencyForLang } from '@/lib/currency'
import { legalEntityForBranch } from '@/lib/site'
import type { PaymentMode, PaymentStart } from '@/features/payment/UnitPayCheckout'
import { SETTLED_ERRORS, paymentErrorText, startProviderPayment } from '@/features/payment/paymentStart'

/**
 * Флоу варианта 1 (см. CLAUDE.md, «A/B-тесты флоу»).
 *
 * Отдельный компонент, а не режим ConfigRoute: у плеч разный порядок экранов и
 * разный момент создания заказа, а легаси-форма остаётся живым фолбэком на
 * случай, если /api/public/flow недоступен. Смешивать их в одном файле значило
 * бы рисковать работающими продажами ради нового теста.
 *
 * Оплата — виджет ЮKassa: в ценовых плечах её открывает выбор тарифа, в
 * остальных — шаг payment (редирект — фолбэк). Шаги после оплаты (апсейл
 * подписки, стемы, готово) — на /order/{ref}: этот компонент владеет всем до
 * оплаты включительно.
 */

/** Шаги, которые рисует этот компонент. Остальные из config.steps — чужие. */
const OWNED_STEPS = ['recipient', 'occasion', 'email', 'emotion', 'story', 'generating', 'preview', 'paymethod', 'speedup', 'compare', 'payment']

/**
 * Режим подписчика (кабинет, кнопка «Новая песня»): анкета без выбора ветки,
 * оплаты и превью — песня создаётся сразу по подписке. Состав шагов здесь
 * фиксированный: серверный набор шагов описывает A/B-тесты воронки продаж, а в
 * этом режиме продавать нечего.
 */
const SUBSCRIBER_STEPS = ['recipient', 'occasion', 'email', 'emotion', 'story']

// Стрелку к подписи дорисовывает StepShell.
const NEXT_LABEL: Record<string, [string, string]> = {
  recipient: ['Далее', 'Next'],
  occasion: ['Далее', 'Next'],
  email: ['Продолжить', 'Continue'],
  emotion: ['Далее', 'Next'],
  story: ['Создать песню', 'Create my song'],
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Как часто опрашиваем готовность песни во время генерации до оплаты. */
const STATUS_POLL_MS = 3000

type OrderContent = {
  orders: unknown[]
  previewUrl: string | null
}

type PaymentChoice = {
  branch: PaymentBranch
  currency: 'RUB' | 'USD'
  provider: string
  amount: number
  /** Цена разовой покупки — для карточки «разовая» на экране сравнения. */
  oneTimeAmount: number
  subscriptionAmount: number
}

export function FlowRoute({
  config,
  sessionId,
  subscriberMode = false,
}: {
  config: FlowConfig
  sessionId: string
  subscriberMode?: boolean
}) {
  const navigate = useNavigate()
  const { pathname, search } = useLocation()
  const tr = useTr()
  const lang = useLang()

  // Черновик (см. draft.ts) восстанавливается один раз при монтировании. Шаг
  // берётся из адреса (`?s=N` — «назад»/«вперёд» браузера), иначе из черновика.
  // Черновик уже оплаченного заказа годится только для хода по истории: новый
  // заход на /config без `?s=` — это новая песня, а не возврат к оплаченной.
  const [fromHistory] = useState(() => stepFromSearch(search) !== null)
  // `?order=<ref>` — ссылка «продолжить оформление» из письма или со страницы
  // заказа: анкета восстанавливается по ref с сервера, черновик браузера в
  // расчёт не идёт (на чужом устройстве его нет, а свой может быть от другого
  // заказа).
  const [resumeRef] = useState(() => new URLSearchParams(search).get('order'))
  const [draft] = useState(() => {
    // Подписчику черновик из этого браузера не нужен: анкета начинается с
    // чистого листа, а подмешивание чужой анкеты выдало бы её ответы за его.
    if (subscriberMode) return null
    const d = loadFlowDraft(config.flowVariant)
    if (resumeRef && d?.orderRef !== resumeRef) return null
    return d?.paid && !fromHistory ? null : d
  })
  // Оплаченный черновик, не восстановленный выше, больше не нужен. В режиме
  // подписчика черновик не читается, но и не стирается: он принадлежит
  // обычной воронке, куда человек может вернуться.
  useEffect(() => {
    if (subscriberMode || draft) return
    clearFlowDraft()
  }, [subscriberMode, draft])
  const [answers, setAnswers] = useState<FlowAnswers>(draft?.answers ?? EMPTY_ANSWERS)
  const [stepIndex, setStepIndex] = useState(() => stepFromSearch(search) ?? draft?.stepIndex ?? 0)
  const [orderRef, setOrderRef] = useState<string | null>(draft?.orderRef ?? null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [generationError, setGenerationError] = useState<string | null>(null)
  /**
   * Что оплачивается на шаге payment: сама песня или, после экрана сравнения
   * ценового плеча, первый платёж подписки вместо разовой покупки.
   */
  const [payVia, setPayVia] = useState<'order' | 'subscription'>(draft?.payVia ?? 'order')
  const [paymentChoice, setPaymentChoice] = useState<PaymentChoice | null>(null)
  // Галочки согласий живут на шаге перед оплатой (compare или paymethod), а не
  // на самом платёжном экране: так они видны до кнопки «Оплатить» и не
  // удлиняют экран оплаты.
  const [offerAgreed, setOfferAgreed] = useState(false)
  const [dataAgreed, setDataAgreed] = useState(false)

  // Список своих шагов считается ПОСЛЕ хуков состояния: вызов filter до них
  // сбивает React Compiler, и он бросает мемоизацию всего компонента.
  //
  // Экран сравнения живёт только там, где подписку можно оплатить: в ветке
  // UnitPay (рекуррентка не включена) выбор подписки вернул бы 503, и человек
  // выбирал бы план, который нельзя купить. До выбора ветки шаг остаётся —
  // убираем его, когда провайдер уже известен.
  const branchSellsSubscription = paymentChoice ? canSellSubscription(paymentChoice.provider) : true
  // В режиме подписчика шаги фиксированы и все свои: серверный состав шагов и
  // ценовое плечо относятся к воронке продаж, которой здесь нет.
  const steps = subscriberMode ? SUBSCRIBER_STEPS : config.steps
  const ownSteps = subscriberMode
    ? [...SUBSCRIBER_STEPS]
    : config.steps.filter(
        (step) => OWNED_STEPS.includes(step) && (step !== 'compare' || branchSellsSubscription),
      )
  const lastStep = ownSteps.length - 1
  const paymentIdx = ownSteps.indexOf('payment')
  // Откуда начинается оплата: у ценовых плеч отдельного экрана payment нет,
  // и стартовая точка — compare (последний свой шаг).
  const checkoutIdx = paymentIdx >= 0 ? paymentIdx : lastStep
  const paymentMethodIdx = ownSteps.indexOf('paymethod')
  const current = ownSteps[Math.min(stepIndex, lastStep)] ?? 'recipient'
  // Куда переносим галочки: compare (ценовые плечи) или paymethod (990), что
  // стоит перед оплатой. В режиме подписчика оплаты нет.
  const consentStep = subscriberMode
    ? null
    : ownSteps.includes('compare')
      ? 'compare'
      : ownSteps.includes('paymethod')
        ? 'paymethod'
        : null

  /** Смена шага: состояние + запись в историю браузера, чтобы «назад» вёл на предыдущий шаг. */
  const stepRef = useRef(stepIndex)
  useEffect(() => {
    stepRef.current = stepIndex
  }, [stepIndex])
  // Индекс истории на входе в воронку: по нему отличаем «назад внутри шагов»
  // от «назад на лендинг». Без этого внутренняя кнопка «Назад» на первом шаге
  // уводила бы со страницы.
  const flowBaseIdx = useRef<number | null>(
    typeof (window.history.state as { idx?: number } | null)?.idx === 'number'
      ? (window.history.state as { idx: number }).idx
      : null,
  )
  const setStep = useCallback(
    (next: number, replace = false) => {
      const idx = Math.min(Math.max(next, 0), lastStep)
      const urlStep = stepFromSearch(window.location.search)
      // Дубли одной и той же записи ломают «назад»: браузер возвращает на тот
      // же шаг, и кажется, что он «не работает».
      if (!replace && urlStep === idx) return
      setStepIndex(idx)
      window.scrollTo(0, 0)
      navigate({ pathname, search: searchWithStep(window.location.search, idx) }, { replace })
    },
    [navigate, pathname, lastStep],
  )

  // Адрес без номера шага (первый заход, восстановление черновика) — дописываем
  // его заменой, чтобы у текущего шага была своя запись в истории.
  useEffect(() => {
    if (stepFromSearch(window.location.search) === null) {
      navigate({ pathname, search: searchWithStep(window.location.search, stepRef.current) }, { replace: true })
    }
  }, [navigate, pathname])

  // «Назад»/«вперёд» браузера меняют `?s=` — идём на этот шаг. Свои переходы
  // через setStep сюда тоже попадают, но там номер уже совпадает.
  const urlStep = stepFromSearch(search)
  useEffect(() => {
    if (urlStep === null || urlStep === stepRef.current) return
    setStepIndex(Math.min(urlStep, lastStep))
    window.scrollTo(0, 0)
  }, [urlStep, lastStep])

  // Восстановились с уже заведённым заказом (вернулись из банка или «назад» со
  // страницы заказа): пока не узнаем, оплачен ли он, шаги не рисуем — на шаге
  // оплаты initiate ответил бы already_paid и снова увёл на /order, и «назад»
  // ходило бы по кругу. Оплачен и пришли по истории — встаём не дальше шага
  // перед оплатой: ответы видно, «Далее» вернёт на страницу заказа. Оплачен и
  // заход новый — это новая песня: черновик стирается, анкета с начала.
  const [checkingPaid, setCheckingPaid] = useState(() => !subscriberMode && Boolean(draft?.orderRef))
  const draftOrderRef = draft?.orderRef ?? null
  useEffect(() => {
    if (!checkingPaid || !draftOrderRef) return
    let alive = true
    apiGet<{ paymentStatus?: string }>(`/api/public/order/${encodeURIComponent(draftOrderRef)}/status`)
      .then((st) => {
        if (!alive) return
        if (st.paymentStatus !== 'paid') {
          // ЮKassa отменяет неоплаченный платёж примерно через два часа, после
          // чего payment-branch и initiate-payment по заказу отвечают 409:
          // выбрать способ оплаты уже нельзя. Ответы не теряем, а мёртвый
          // заказ выбрасываем — новый заведёт chooseBranch, когда человек
          // подтвердит ветку на шаге оплаты.
          if (st.paymentStatus === 'pending') return
          setOrderRef(null)
          setPaymentChoice(null)
          setPayVia('order')
          if (paymentMethodIdx >= 0 && stepRef.current > paymentMethodIdx) setStep(paymentMethodIdx, true)
          setError(
            tr(
              'Прошлая оплата отменена. Выберите способ оплаты ещё раз.',
              'The previous payment was canceled. Please choose a payment method again.',
            ),
          )
          return
        }
        if (!fromHistory) {
          clearFlowDraft()
          setAnswers(EMPTY_ANSWERS)
          setOrderRef(null)
          setPayVia('order')
          setStep(0, true)
          return
        }
        // Без отдельного экрана оплаты (ценовые плечи) возвращаемся на
        // сравнение тарифов, а не на шаг перед ним.
        const back = Math.min(
          stepRef.current,
          paymentIdx >= 0 ? Math.max(paymentIdx - 1, 0) : lastStep,
        )
        saveFlowDraft({ flowVariant: config.flowVariant, answers, orderRef, stepIndex: back, payVia, paid: true })
        setStep(back, true)
      })
      .catch(() => {
        // статус не ответил — ведём себя как раньше: показываем оплату
      })
      .finally(() => {
        if (alive) setCheckingPaid(false)
      })
    return () => {
      alive = false
    }
  }, [checkingPaid, draftOrderRef, fromHistory, setStep, paymentIdx, lastStep, paymentMethodIdx, config.flowVariant, answers, orderRef, payVia, tr])

  // Возврат с оплаты или по ссылке из письма: ветка и валюта уже записаны в
  // заказ. Восстанавливаем их, чтобы человек попал в свою ветку, а не увидел
  // цену в чужой валюте.
  useEffect(() => {
    if (!orderRef) return
    let alive = true
    apiGet<{
      paymentBranch?: string | null
      currency?: string | null
      paymentAmount?: number | null
      oneTimeAmount?: number | null
      subscriptionAmount?: number | null
      paymentPlan?: string | null
      provider?: string | null
    }>(`/api/public/order/${encodeURIComponent(orderRef)}/status`)
      .then((st) => {
        if (!alive) return
        if (st.paymentBranch !== 'ru' && st.paymentBranch !== 'intl') return
        if (st.currency !== 'RUB' && st.currency !== 'USD') return
        setPaymentChoice({
          branch: st.paymentBranch,
          currency: st.currency,
          provider: typeof st.provider === 'string' ? st.provider : '',
          amount: typeof st.paymentAmount === 'number' ? st.paymentAmount : 0,
          oneTimeAmount: typeof st.oneTimeAmount === 'number' ? st.oneTimeAmount : 0,
          subscriptionAmount: typeof st.subscriptionAmount === 'number' ? st.subscriptionAmount : 0,
        })
        if (st.paymentPlan === 'subscription') setPayVia('subscription')
      })
      .catch(() => {
        // статус не ответил — человек выберет ветку заново
      })
    return () => {
      alive = false
    }
  }, [orderRef])

  // Восстановление по ref: ответы с сервера, шаг — первый незаполненный после
  // email. Заказ другого плеча, оплаченный или уже в генерации восстановить
  // нельзя: оплаченный ведём на страницу заказа, остальное — анкета с начала.
  // Режиму подписчика это не нужно: ссылку «продолжить оформление» шлют из
  // обычной воронки, и `?order=` у него не появится.
  const [resuming, setResuming] = useState(() => !subscriberMode && Boolean(resumeRef) && !draft)
  useEffect(() => {
    if (!resuming || !resumeRef) return
    let alive = true
    apiGet<{ flowVariant: string; answers: Partial<FlowAnswers> }>(`/api/public/order/${encodeURIComponent(resumeRef)}/resume`)
      .then((res) => {
        if (!alive) return
        if (res.flowVariant !== config.flowVariant) return
        const genre = res.answers.genre ?? ''
        const known = GENRES.some((g) => g.id === genre)
        // Заказ мог быть создан на английской версии: её подписи возвращаем к ключам.
        const restored: FlowAnswers = {
          ...EMPTY_ANSWERS,
          ...res.answers,
          relationship: answerFromWire(res.answers.relationship ?? ''),
          occasion: answerFromWire(res.answers.occasion ?? ''),
          emotion: answerFromWire(res.answers.emotion ?? ''),
          genre: genre && !known ? CUSTOM_GENRE : genre,
          customStyle: genre && !known ? genre : '',
        }
        setAnswers(restored)
        setOrderRef(resumeRef)
        const emailIdx = ownSteps.indexOf('email')
        let next = emailIdx + 1
        if (restored.emotion || restored.genre) next = ownSteps.indexOf('story')
        if (restored.story) next = ownSteps.indexOf('story') + 1
        setStep(Math.max(next, 0), true)
      })
      .catch((err: unknown) => {
        // 409 not_resumable — заказ оплачен или в генерации: его место на /order.
        if (alive && err instanceof Error && err.message === 'not_resumable') {
          navigate(localePath(`/order/${encodeURIComponent(resumeRef)}`), { replace: true })
        }
      })
      .finally(() => {
        if (alive) setResuming(false)
      })
    return () => {
      alive = false
    }
    // ownSteps пересчитывается каждый рендер, а восстановление — одноразовое.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resuming, resumeRef, config.flowVariant, setStep, navigate])

  // Черновик пишется при каждом изменении: ответы, заказ, шаг, что оплачиваем.
  // В режиме подписчика не пишется вовсе — иначе анкета кабинета подменила бы
  // черновик обычной воронки того же браузера.
  useEffect(() => {
    if (subscriberMode || checkingPaid || resuming) return
    saveFlowDraft({ flowVariant: config.flowVariant, answers, orderRef, stepIndex, payVia, paid: draft?.paid })
  }, [subscriberMode, checkingPaid, resuming, config.flowVariant, answers, orderRef, stepIndex, payVia, draft?.paid])

  // Номер шага — из полного списка, а не из своего: покупатель видит «шаг 3 из
  // 13», где 13 включает оплату и экраны после неё.
  const globalStep = steps.indexOf(current) + 1

  // Показ шага уходит на сервер: из этого дашборд строит «где отпадают люди».
  // Флоу помечается как variant1 — это воронка /config, а не движок /create.
  // В режиме подписчика шаг не отправляем: это не воронка продаж, и её метрики
  // по плечам он бы только испортил.
  useEffect(() => {
    if (subscriberMode) return
    reportFlowStep('variant1', current, steps.indexOf(current), config.flowVariant)
  }, [subscriberMode, current, steps, config.flowVariant])

  // Существующая цель GTM «дошёл до выбора стиля» (см. ANALYTICS.md §3): в новом
  // флоу этот шаг четвёртый, но событие обязано остаться тем же — иначе триггер
  // и цель Метрики перестанут срабатывать, а воронка разойдётся с легаси-плечом.
  const styleStepTracked = useRef(false)
  useEffect(() => {
    if (subscriberMode || current !== 'emotion' || styleStepTracked.current) return
    styleStepTracked.current = true
    const dataLayer = ((window as unknown as { dataLayer?: Record<string, unknown>[] }).dataLayer ??= [])
    dataLayer.push({ event: 'reach_style_step', flow_variant: config.flowVariant, language: getLang() })
  }, [subscriberMode, current, config.flowVariant])

  const patch = useCallback((fields: Partial<FlowAnswers>) => {
    setAnswers((prev) => ({ ...prev, ...fields }))
    setError(null)
  }, [])

  /** Прыжок сразу на оплату (сбой генерации, отказ от превью и т.п.). */
  const goToCheckout = useCallback(
    (_ref: string) => {
      // Автоматический прыжок: заменяем запись, чтобы «назад» не возвращал
      // на экран генерации, который тут же прыгнет вперёд снова.
      setStep(checkoutIdx, true)
    },
    [setStep, checkoutIdx],
  )

  /** Переход к следующему своему шагу. */
  const advance = useCallback(
    (_ref: string | null, replace = false) => {
      setStep(stepRef.current + 1, replace)
    },
    [setStep],
  )

  /** Платёж за заказ; return_url ставит сервер (/order/{ref}). */
  const startPayment = useCallback(
    (mode: PaymentMode, plan: 'onetime' | 'subscription' = 'onetime') => {
      if (!orderRef) return Promise.reject(new Error('no_order'))
      return apiPost<PaymentStart>(`/api/orders/${encodeURIComponent(orderRef)}/initiate-payment`, { mode, plan })
    },
    [orderRef],
  )

  /**
   * Заказ создаётся на шаге email: дальше он и есть черновик.
   *
   * `track=false` — заказ заводится вместо отменённого (см. chooseBranch):
   * анкету человек уже отправил, и повторный Lead исказил бы конверсию формы.
   */
  const createOrder = useCallback(async (track = true) => {
    const attribution = getAttribution()
    const gaMatch = typeof document !== 'undefined' ? document.cookie.match(/_ga=GA\d\.\d\.(\d+\.\d+)/) : null
    const ymMatch = typeof document !== 'undefined' ? document.cookie.match(/_ym_uid=(\d+)/) : null

    const res = await apiPost<{ orderId: string; flowVariant?: string; basePrice?: number }>('/api/orders/draft', {
      sessionId,
      email: answers.email.trim(),
      whatsappNumber: answers.phone.trim() || null,
      recipientName: answers.recipientName.trim(),
      yourName: answers.recipientName.trim(),
      occasion: answerText(answers.occasion, lang),
      relationship: answerText(answers.relationship, lang),
      ...(answers.recipientGender ? { recipientGender: answers.recipientGender } : {}),
      ...(gaMatch ? { gaClientId: gaMatch[1] } : {}),
      ...(ymMatch ? { ymClientId: ymMatch[1] } : {}),
      ...(attribution ? { attribution } : {}),
    })
    setOrderRef(res.orderId)
    if (track) {
      trackPixelEvent('Lead', { content_name: 'AI Song', currency: 'USD', value: 0 }, `order_created:${res.orderId}`)
      trackTikTokEvent('SubmitForm', { content_name: 'AI Song', currency: 'USD', value: 0 })
      const dataLayer = ((window as unknown as { dataLayer?: Record<string, unknown>[] }).dataLayer ??= [])
      dataLayer.push({ event: 'flow_order_created', flow_variant: config.flowVariant })
    }
    return res.orderId
  }, [answers, sessionId, config.flowVariant, lang])

  /** Платить нечего (dev-режим, уже оплачен, подписка активна) — на страницу заказа. */
  const goToOrder = useCallback(() => {
    if (orderRef) navigate(localePath(`/order/${encodeURIComponent(orderRef)}`))
  }, [orderRef, navigate])

  /**
   * Заказ больше не принимает ни ветку, ни тариф (payment-branch ответил 409
   * not_pending). Причин две: заказ оплачен или отменён — ЮKassa закрывает
   * неоплаченный платёж примерно через два часа.
   *
   * Оплаченный заказ второй раз не оформляем: деньги прошли, песня делается,
   * и место человека — на странице заказа (true). Отменённый возвращает false:
   * вызывающий заведёт вместо него новый черновик с теми же ответами.
   */
  const orderAlreadyPaid = useCallback(
    async (ref: string) => {
      const st = await apiGet<{ paymentStatus?: string }>(`/api/public/order/${encodeURIComponent(ref)}/status`)
      if (st.paymentStatus !== 'paid') return false
      goToOrder()
      return true
    },
    [goToOrder],
  )

  /**
   * Выбор ветки оплаты: фиксирует валюту и цену в заказе.
   *
   * Заказ мог отмениться, пока человек шёл по шагам: ЮKassa закрывает
   * неоплаченный платёж примерно через два часа, и на отменённый заказ
   * payment-branch отвечает 409 not_pending. Тогда заводим новый черновик с
   * теми же ответами и повторяем выбор — иначе шаг оплаты упирается в тупик.
   * Оплаченный заказ не заменяем: человека уводит на его страницу
   * orderAlreadyPaid.
   */
  const chooseBranch = useCallback(
    async (branch: PaymentBranch) => {
      const save = (ref: string) =>
        apiPost<PaymentChoice>(`/api/orders/${encodeURIComponent(ref)}/payment-branch`, { branch })
      setBusy(true)
      setError(null)
      try {
        let ref = orderRef
        let res: PaymentChoice | null = null
        if (ref) {
          try {
            res = await save(ref)
          } catch (err) {
            // 409 not_pending — заказ оплачен или отменён; no_arm — старый
            // черновик без плеча. В обоих случаях оплаченный уводит на свою
            // страницу, остальное заменяется новым черновиком.
            const code = err instanceof Error ? err.message : ''
            if (code !== 'not_pending' && code !== 'no_arm') throw err
            if (code === 'not_pending' && (await orderAlreadyPaid(ref))) return
          }
        }
        if (!res) {
          ref = await createOrder(false)
          res = await save(ref)
        }
        setPaymentChoice(res)
        advance(ref)
      } catch {
        setError(tr('Не получилось сохранить способ оплаты. Попробуйте ещё раз.', "Couldn't save the payment method. Please try again."))
      } finally {
        setBusy(false)
      }
    },
    [orderRef, orderAlreadyPaid, createOrder, advance, tr],
  )

  /**
   * Выбор тарифа на экране сравнения: цена и план фиксируются, и сразу
   * открывается форма оплаты. Отдельного экрана «Ваш заказ» в ценовых плечах
   * нет — лишний шаг только терял людей перед оплатой.
   *
   * Переход на этот экран по истории браузера после оплаты — штатный: «назад»
   * со страницы заказа встаёт на шаг перед оплатой, а в ценовом плече это и
   * есть сравнение. План в оплаченный заказ уже не пишется, поэтому 409
   * not_pending разбираем так же, как выбор ветки: оплаченный уводит на
   * страницу заказа, отменённый заменяется новым черновиком.
   */
  const choosePlan = useCallback(
    async (plan: 'onetime' | 'subscription') => {
      if (!orderRef) return
      const branch = paymentChoice?.branch ?? 'ru'
      const save = (ref: string) =>
        apiPost<PaymentChoice>(`/api/orders/${encodeURIComponent(ref)}/payment-branch`, { branch, plan })
      setPayVia(plan === 'subscription' ? 'subscription' : 'order')
      setBusy(true)
      setError(null)
      let ref = orderRef
      try {
        let res: PaymentChoice
        try {
          res = await save(ref)
        } catch (err) {
          const code = err instanceof Error ? err.message : ''
          if (code !== 'not_pending' && code !== 'no_arm') throw err
          if (code === 'not_pending' && (await orderAlreadyPaid(ref))) return
          ref = await createOrder(false)
          res = await save(ref)
        }
        setPaymentChoice(res)
        // Провайдер ветки: у только что сохранённого тарифа он уже посчитан
        // сервером, запасной вариант — настройка ветки из конфига плеча.
        const provider =
          res.provider === 'yookassa' || res.provider === 'stripe' || res.provider === 'unitpay'
            ? res.provider
            : res.currency === 'RUB'
              ? config.ruProvider
              : config.intlProvider
        const outcome = await startProviderPayment(
          (mode) =>
            apiPost<PaymentStart>(`/api/orders/${encodeURIComponent(ref)}/initiate-payment`, { mode, plan }),
          { provider, orderRef: ref },
        )
        if (outcome.kind === 'redirected') return
        if (outcome.kind === 'existing') {
          // Песня уже входит в активную подписку — платить нечего.
          navigate(localePath(`/order/${encodeURIComponent(outcome.orderId)}`))
          return
        }
        if (outcome.kind === 'paid') {
          navigate(localePath(`/order/${encodeURIComponent(ref)}`))
          return
        }
        if (outcome.kind === 'failed' && outcome.stripeNotConfigured) {
          setError(tr('Stripe не настроен. Попробуйте другой способ оплаты.', 'Stripe is not configured. Please choose another payment method.'))
          return
        }
        setError(tr('Не получилось перейти к оплате. Попробуйте ещё раз.', "Couldn't open payment. Please try again."))
      } catch (e) {
        const msg = e instanceof Error ? e.message : ''
        if (SETTLED_ERRORS.includes(msg)) {
          navigate(localePath(`/order/${encodeURIComponent(ref)}`))
          return
        }
        setError(paymentErrorText(msg, tr))
      } finally {
        setBusy(false)
      }
    },
    [orderRef, paymentChoice?.branch, orderAlreadyPaid, createOrder, navigate, config.ruProvider, config.intlProvider, tr],
  )

  /**
   * Песня по подписке: сервер сам делает заказ оплаченным (base_price=0, метка
   * SUBSCRIPTION) и запускает генерацию, поэтому ни ветки, ни оплаты, ни превью
   * здесь нет. Email в теле нужен только анкете — сервер заменит его на адрес
   * подписки, куда и уйдёт готовый трек.
   */
  const createSubscriptionOrder = useCallback(async () => {
    const attribution = getAttribution()
    const res = await apiPost<{ orderId: string }>('/api/subscription/orders/draft', {
      email: answers.email.trim(),
      recipientName: answers.recipientName.trim(),
      yourName: answers.recipientName.trim(),
      occasion: answerText(answers.occasion, lang),
      relationship: answerText(answers.relationship, lang),
      ...(answers.recipientGender ? { recipientGender: answers.recipientGender } : {}),
      emotion: answerText(answers.emotion, lang),
      musicPreferences: { genre: answersGenre(answers), language: 'Russian' },
      story: answers.story.trim(),
      whatsappNumber: answers.phone.trim() || null,
      ...(attribution ? { attribution } : {}),
    })
    navigate(localePath(`/order/${encodeURIComponent(res.orderId)}`, 'ru'))
  }, [answers, lang, navigate])

  const validate = useCallback((): string | null => {
    if (current === 'recipient') {
      if (!answers.relationship) return tr('Выберите, кому дарим песню.', 'Choose who the song is for.')
      if (!answers.recipientName.trim()) return tr('Укажите имя.', 'Enter a name.')
      if (!answers.recipientGender && (answers.relationship === 'Друг' || answers.relationship === 'Другое')) {
        return tr('Уточните, ему или ей.', 'Please specify: him or her.')
      }
    }
    if (current === 'occasion' && !answers.occasion) return tr('Выберите повод.', 'Choose an occasion.')
    if (current === 'email' && !EMAIL_RE.test(answers.email.trim())) return tr('Укажите корректный email.', 'Enter a valid email.')
    if (current === 'emotion' && !answers.emotion && !answersGenre(answers)) {
      return tr('Выберите эмоцию или жанр.', 'Choose an emotion or a genre.')
    }
    return null
  }, [current, answers, tr])

  /**
   * Один заказ на нажатие: «Создать песню» дважды в один тик иначе завёл бы два
   * оплаченных нулём заказа — два слота суточного лимита и две генерации.
   */
  const creatingRef = useRef(false)

  const handleNext = useCallback(async () => {
    if (subscriberMode) {
      // Промежуточные шаги ничего не пишут на сервер: заказ создаётся один раз,
      // на последнем шаге, уже с готовой анкетой целиком.
      const subscriberInvalid = validate()
      if (subscriberInvalid) {
        setError(subscriberInvalid)
        return
      }
      if (current === 'story') {
        if (creatingRef.current) return
        creatingRef.current = true
        setBusy(true)
        setError(null)
        try {
          // Ошибку разбираем по коду ответа: исчерпанный суточный лимит — это
          // не сбой, а понятное человеку ограничение, а unauthorized — кончившаяся
          // сессия подписки, её место в кабинете.
          await createSubscriptionOrder()
        } catch (err) {
          const code = err instanceof Error ? err.message : ''
          if (code === 'unauthorized') {
            // Сессия подписки кончилась (кука истекла, подписка отменена):
            // вводить email заново незачем — вход живёт в кабинете.
            navigate(localePath('/account', 'ru'), { replace: true })
          } else if (code === 'daily_limit_reached') {
            setError(
              tr(
                'Суточный лимит песен по подписке исчерпан — возвращайтесь завтра',
                'Daily limit of subscription songs reached — come back tomorrow',
              ),
            )
          } else {
            setError(tr('Не получилось создать песню. Попробуйте ещё раз.', "Couldn't create the song. Please try again."))
          }
        } finally {
          creatingRef.current = false
          setBusy(false)
        }
        return
      }
      advance(null)
      return
    }
    const invalid = validate()
    if (invalid) {
      setError(invalid)
      return
    }
    setBusy(true)
    setError(null)
    try {
      let ref = orderRef
      if (current === 'email' && !ref) {
        ref = await createOrder()
      }
      if (current === 'emotion' && ref) {
        await apiPatch(`/api/orders/${encodeURIComponent(ref)}/brief`, {
          emotion: answerText(answers.emotion, lang),
          musicPreferences: { genre: answersGenre(answers), language: tr('Russian', 'English') },
        })
      }
      if (current === 'story' && ref) {
        await apiPatch(`/api/orders/${encodeURIComponent(ref)}/brief`, { story: answers.story.trim() })
      }
      advance(ref)
    } catch {
      setError(tr('Не получилось сохранить. Попробуйте ещё раз.', "Couldn't save that. Please try again."))
    } finally {
      setBusy(false)
    }
  }, [
    subscriberMode,
    validate,
    current,
    createSubscriptionOrder,
    navigate,
    orderRef,
    createOrder,
    answers,
    advance,
    lang,
    tr,
  ])

  const handleBack = useCallback(() => {
    setError(null)
    if (stepRef.current <= 0) return
    const idx = typeof (window.history.state as { idx?: number } | null)?.idx === 'number'
      ? (window.history.state as { idx: number }).idx
      : null
    // Внутри воронки есть своя запись — идём браузером назад, чтобы не плодить
    // дубли. Прямой заход на ?s=5 (записи нет) — заменяем текущий шаг.
    if (idx !== null && flowBaseIdx.current !== null && idx > flowBaseIdx.current) {
      window.history.back()
      return
    }
    setStep(stepRef.current - 1, true)
  }, [setStep])

  // Шаг 6: запуск генерации до оплаты и опрос статуса. Отказ по крану — не
  // ошибка: шаги генерации и превью пропускаются, покупатель идёт к оплате.
  const generationStarted = useRef(false)
  useEffect(() => {
    if (current !== 'generating' || !orderRef || generationStarted.current) return
    generationStarted.current = true
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined

    // Готовность определяется по контенту, а не по order.status: в mock-api
    // готовый заказ остаётся в processing, и опрос по статусу в dev не
    // завершился бы никогда.
    const poll = async () => {
      if (!alive) return
      try {
        const content = await apiGet<OrderContent>(`/api/public/order/${encodeURIComponent(orderRef)}/content`)
        if (!alive) return
        const ready = (content.orders?.length ?? 0) > 0 || Boolean(content.previewUrl)
        if (ready) {
          if (content.previewUrl) {
            setPreviewUrl(content.previewUrl)
            // Готовность пришла сама — заменяем запись, а не пушим: «назад» с
            // превью не должен снова вставать на экран генерации.
            advance(orderRef, true)
          } else {
            // Песня готова, а отрывок не собрался (нет MinIO, не тот формат) —
            // держать человека на пустом плеере незачем, ведём к оплате.
            goToCheckout(orderRef)
          }
          return
        }
      } catch {
        // Сеть моргнула — продолжаем опрос, страница уже показывает ожидание.
      }
      timer = setTimeout(poll, STATUS_POLL_MS)
    }

    apiPost(`/api/orders/${encodeURIComponent(orderRef)}/generate-preview`, { sessionId })
      .then(() => poll())
      .catch(() => {
        if (alive) goToCheckout(orderRef)
      })

    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [current, orderRef, sessionId, advance, goToCheckout])

  const buySpeedup = useCallback(async () => {
    if (!orderRef) return
    setBusy(true)
    try {
      await apiPost(`/api/orders/${encodeURIComponent(orderRef)}/speedup`, {})
    } catch {
      // Ускорение не купилось — это не повод не дать оплатить песню.
    } finally {
      setBusy(false)
      advance(orderRef)
    }
  }, [orderRef, advance])

  // Оболочку карточки (прогресс, заголовок, навигацию) рисует StepShell внутри
  // каждого шага — дизайн 1:1 с движком /create. Номер шага глобальный:
  // покупатель видит «шаг 3 из 13», где 13 включает оплату и экраны после неё.
  const shell = {
    stepIndex: globalStep - 1,
    stepTotal: steps.length,
    onBack: stepIndex === 0 ? () => navigate(localePath('/')) : handleBack,
    canGoBack: true,
    busy,
    error,
  }
  const nextLabel = NEXT_LABEL[current] ?? ['Далее', 'Next']
  const briefProps = { answers, patch, shell, onNext: handleNext, primaryLabel: tr(nextLabel[0], nextLabel[1]) }

  if (checkingPaid || resuming) {
    return (
      <div className="flex min-h-screen items-center justify-center" style={{ background: CREAM }}>
        <Loader2 className="h-8 w-8 animate-spin text-[#B9852E]" />
      </div>
    )
  }

  return (
    <div className="min-h-screen font-sans" style={{ background: CREAM }}>
      {current === 'recipient' && <RecipientStep {...briefProps} />}
      {current === 'occasion' && <OccasionStep {...briefProps} />}
      {current === 'email' && <EmailStep {...briefProps} />}
      {current === 'emotion' && <EmotionStep {...briefProps} />}
      {current === 'story' && <StoryStep {...briefProps} />}
      {current === 'generating' && (
        <GeneratingStep
          shell={shell}
          error={generationError}
          onRetry={() => {
            setGenerationError(null)
            generationStarted.current = false
          }}
        />
      )}
      {current === 'preview' && (
        <PreviewStep
          shell={shell}
          previewUrl={previewUrl}
          recipientName={answers.recipientName}
          occasion={answers.occasion}
          onUnlock={() => advance(orderRef)}
        />
      )}
      {current === 'paymethod' && (
        <PaymentMethodStep
          shell={shell}
          value={paymentChoice?.branch ?? null}
          onChoose={(branch) => void chooseBranch(branch)}
          renderConsents={
            consentStep === 'paymethod'
              ? (branch) => (
                  <PaymentConsents
                    entity={legalEntityForBranch(branch)}
                    offerAgreed={offerAgreed}
                    dataAgreed={dataAgreed}
                    onOfferChange={setOfferAgreed}
                    onDataChange={setDataAgreed}
                  />
                )
              : undefined
          }
          consentsAgreed={consentStep === 'paymethod' ? offerAgreed && dataAgreed : undefined}
        />
      )}
      {current === 'speedup' && (
        <SpeedupStep
          shell={shell}
          price={config.speedupPrice}
          basePrice={paymentChoice?.amount ?? config.price}
          currency={paymentChoice?.currency ?? currencyForLang(lang)}
          hidden={paymentChoice?.branch === 'intl'}
          delayHours={config.deliveryDelayHours}
          busy={busy}
          onAccept={buySpeedup}
          onSkip={() => advance(orderRef)}
        />
      )}
      {current === 'compare' && (
        <CompareStep
          shell={shell}
          oneTimePrice={paymentChoice?.oneTimeAmount || config.price}
          subscriptionPrice={paymentChoice?.subscriptionAmount ?? config.subscriptionPrice}
          currency={paymentChoice?.currency ?? currencyForLang(lang)}
          defaultChoice={config.compareDefault === 'onetime' ? 'onetime' : 'subscription'}
          busy={busy}
          onSubscribe={() => void choosePlan('subscription')}
          onOneTime={() => void choosePlan('onetime')}
          consents={
            consentStep === 'compare' ? (
              <PaymentConsents
                entity={legalEntityForBranch(paymentChoice?.branch ?? 'ru')}
                offerAgreed={offerAgreed}
                dataAgreed={dataAgreed}
                onOfferChange={setOfferAgreed}
                onDataChange={setDataAgreed}
              />
            ) : undefined
          }
          consentsAgreed={consentStep === 'compare' ? offerAgreed && dataAgreed : undefined}
        />
      )}
      {current === 'payment' && (
        <CheckoutStep
          shell={shell}
          amount={paymentChoice?.amount ?? config.price}
          currency={paymentChoice?.currency ?? currencyForLang(lang)}
          orderRef={orderRef}
          offerAgreed={offerAgreed}
          dataAgreed={dataAgreed}
          onOfferAgreedChange={setOfferAgreed}
          onDataAgreedChange={setDataAgreed}
          consentsMoved={consentStep !== null}
          provider={
            paymentChoice?.provider === 'yookassa' ||
            paymentChoice?.provider === 'stripe' ||
            paymentChoice?.provider === 'unitpay'
              ? paymentChoice.provider
              : (paymentChoice?.currency ?? currencyForLang(lang)) === 'RUB'
                ? config.ruProvider
                : config.intlProvider
          }
          legalEntity={paymentChoice?.branch ? legalEntityForBranch(paymentChoice.branch) : undefined}
          original={
            paymentChoice?.currency === 'USD'
              ? config.originalPrice
              : paymentChoice?.currency === 'RUB' ? (config.originalPriceRub ?? null) : null
          }
          perMonth={payVia === 'subscription'}
          start={(mode) => startPayment(mode, payVia === 'subscription' ? 'subscription' : 'onetime')}
          onPaid={goToOrder}
        />
      )}
    </div>
  )
}

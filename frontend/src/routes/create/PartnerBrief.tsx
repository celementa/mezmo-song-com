/**
 * Анкета песни для предоплаченных партнёрских заказов (QR-стикеры): песня уже
 * оплачена партнёром, но вопросов о получателе не было — их задаёт страница
 * заказа /order/{ref}, пока сервер отвечает needsBrief.
 *
 * Экраны — те же, что в воронке /create (кому / повод / эмоция / история):
 * один набор вопросов на все пути к песне. Отправка — POST /api/orders/{ref}/config,
 * он же запускает генерацию; дальше страница заказа показывает обычный прогресс.
 */

import { useCallback, useState } from 'react'

import { answerText, resolveGenre } from '@/flow/types'
import { apiPost } from '@/lib/http'
import { currencyForLang } from '@/lib/currency'
import { getLang, useTr } from '@/lib/lang'

import type { StepTracker } from './analytics'
import { EmotionStep, OccasionStep, RecipientStep, StoryStep } from './steps/SongSteps'
import { EMPTY_FORM, type FlowFormState, type FlowOrderState, type StepProps } from './types'

const STEPS = ['recipient', 'occasion', 'emotion', 'story'] as const

const noopTrack: StepTracker = () => {}

export function PartnerBrief({ orderRef, onDone }: { orderRef: string; onDone: () => void }) {
  const tr = useTr()
  const [form, setFormState] = useState<FlowFormState>(EMPTY_FORM)
  const [index, setIndex] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const setForm = useCallback((patch: Partial<FlowFormState>) => {
    setFormState((f) => ({ ...f, ...patch }))
    setError(null)
  }, [])

  const submit = useCallback(async () => {
    setBusy(true)
    setError(null)
    const lang = getLang()
    try {
      await apiPost(`/api/orders/${encodeURIComponent(orderRef)}/config`, {
        recipientName: form.recipientName.trim(),
        // Ответы анкеты уходят в промпт песни: на EN — английский текст ответа.
        relationship: answerText(form.relationship, lang),
        occasion: answerText(form.occasion, lang),
        story: form.story.trim(),
        emotion: answerText(form.emotion, lang),
        musicPreferences: {
          genre: resolveGenre(form.genre, form.customStyle),
          language: lang === 'en' ? 'English' : 'Russian',
        },
      })
      onDone()
    } catch (e) {
      // Ответы уже приняты (вторая вкладка, двойной клик) — просто к прогрессу.
      if (e instanceof Error && e.message === 'already_processing') {
        onDone()
        return
      }
      setError(tr('Не получилось сохранить ответы. Попробуйте ещё раз.', "Couldn't save your answers. Please try again."))
    } finally {
      setBusy(false)
    }
  }, [orderRef, form, onDone, tr])

  const stepId = STEPS[Math.min(index, STEPS.length - 1)]
  const currency = currencyForLang(getLang())
  const order: FlowOrderState = {
    orderId: orderRef,
    paymentStatus: 'paid',
    extras: [],
    extraPrices: {},
    paymentAmount: 0,
    currency,
    paymentBranch: null,
    paymentPlan: null,
    subscriptionAmount: null,
    oneTimeAmount: null,
    provider: null,
    discountCode: null,
    deliveryHeld: false,
    deliverAt: null,
    subscribed: false,
  }
  const props: StepProps = {
    variant: 'v2',
    stepId,
    stepIndex: index,
    stepTotal: STEPS.length,
    form,
    setForm,
    order,
    price: 0,
    currency,
    subscriptionAmount: 0,
    provider: 'unitpay',
    originalPrice: 0,
    onNext: () => {
      if (index < STEPS.length - 1) {
        setIndex(index + 1)
        window.scrollTo({ top: 0 })
      } else if (!busy) {
        void submit()
      }
    },
    onBack: () => setIndex((i) => Math.max(i - 1, 0)),
    canGoBack: index > 0 && !busy,
    // Оплата прошла у партнёра — шаговых отбивок в нашу аналитику воронок нет.
    track: noopTrack,
    error,
    busy,
  }

  switch (stepId) {
    case 'recipient':
      return <RecipientStep {...props} />
    case 'occasion':
      return <OccasionStep {...props} />
    case 'emotion':
      return <EmotionStep {...props} />
    case 'story':
      return <StoryStep {...props} />
    default:
      return null
  }
}

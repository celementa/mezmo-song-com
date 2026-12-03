/**
 * Запуск оплаты у провайдера: заводит платёж и уводит на его форму.
 *
 * Вынесено из UnitPayCheckout: тот же переход начинает экран выбора тарифа —
 * в ценовых плечах отдельного экрана «Ваш заказ» нет, и выбранный план сразу
 * открывает оплату.
 */

import { localePath } from '@/lib/lang'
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

/** Заказ уже оплачен — уведомление провайдера просто не доехало до сервера. */
export const SETTLED_ERRORS = ['already_paid', 'not_pending']

/** Куда привёл запуск оплаты. */
export type PaymentOpenResult =
  | { kind: 'redirected' }
  | { kind: 'paid' }
  | { kind: 'existing'; accessUntil: string | null; orderId: string }
  | { kind: 'failed'; stripeNotConfigured?: boolean }

/**
 * Текст на отказ сервера. Отказы разных причин раньше выглядели одинаково
 * («Не получилось перейти к оплате»), и человек не понимал, что именно
 * произошло и что делать дальше.
 */
export function paymentErrorText(msg: string, tr: (ru: string, en: string) => string): string {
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

/**
 * Заводит платёж и открывает форму провайдера. Ошибки ручки пробрасываются
 * вызывающему: у него есть tr и контекст, чтобы показать текст отказа.
 */
export async function startProviderPayment(
  start: (mode: PaymentMode) => Promise<PaymentStart>,
  opts: { provider: 'yookassa' | 'stripe' | 'unitpay'; orderRef?: string | null },
): Promise<PaymentOpenResult> {
  // ЮKassa и Stripe показывают свою форму прямо на сайте; UnitPay —
  // редиректом (в тестовом режиме) либо своим виджетом (widgetUrl).
  //
  // На мобильном для ЮKassa выбираем redirect: виджет с СБП уводит оплату
  // в банк/новую вкладку, и `success` в исходной вкладке не приходит.
  // Redirect-страница ЮKassa сама возвращает на return_url.
  const mobile = window.matchMedia('(max-width: 767px)').matches
  const mode: PaymentMode =
    opts.provider === 'stripe' || (opts.provider === 'yookassa' && !mobile) ? 'embedded' : 'redirect'
  const res = await start(mode)
  if ((res.provider === 'stripe' || opts.provider === 'stripe') && res.clientSecret) {
    if (!res.publishableKey || !res.returnUrl) {
      return { kind: 'failed', stripeNotConfigured: true }
    }
    // Форма Stripe открывается на отдельной странице: на экране только она,
    // без сводки, согласия и прокрутки. client_secret — в sessionStorage.
    saveStripeSession({
      clientSecret: res.clientSecret,
      publishableKey: res.publishableKey,
      returnUrl: res.returnUrl,
      ...(opts.orderRef ? { orderRef: opts.orderRef } : {}),
    })
    window.location.assign(localePath('/pay/stripe'))
    return { kind: 'redirected' }
  }
  if (res.confirmationToken && res.returnUrl) {
    // Форма ЮKassa открывается на отдельной странице: на экране только она,
    // без сводки и автоскролла. confirmation_token — в sessionStorage.
    saveYookassaSession({
      confirmationToken: res.confirmationToken,
      returnUrl: res.returnUrl,
      ...(opts.orderRef ? { orderRef: opts.orderRef } : {}),
    })
    window.location.assign(localePath('/pay/yookassa'))
    return { kind: 'redirected' }
  }
  if (res.widgetUrl && res.returnUrl) {
    // Форма UnitPay тоже открывается отдельным экраном: на странице только
    // iframe провайдера, без сводки заказа под ним.
    saveUnitpaySession({
      widgetUrl: res.widgetUrl,
      returnUrl: res.returnUrl,
      ...(opts.orderRef ? { orderRef: opts.orderRef } : {}),
    })
    window.location.assign(localePath('/pay/unitpay'))
    return { kind: 'redirected' }
  }
  if (res.confirmationUrl) {
    window.location.assign(res.confirmationUrl)
    return { kind: 'redirected' }
  }
  if (res.existing && res.orderId) {
    return { kind: 'existing', accessUntil: res.accessUntil ?? null, orderId: res.orderId }
  }
  if (res.paid || res.activated) {
    return { kind: 'paid' }
  }
  return { kind: 'failed' }
}

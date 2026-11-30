import { useEffect } from 'react'

import { apiGet } from '@/lib/http'

/**
 * Возврат с оплаты, когда провайдер не позвал return_url.
 *
 * Мобильный сценарий ЮKassa/СБП часто уводит оплату в банк или новую вкладку:
 * событие `success` виджета в исходной вкладке не приходит, и человек остаётся
 * на форме, хотя вебхук уже подтвердил платёж. Поэтому страницы /pay/* не
 * полагаются только на событие провайдера, а опрашивают статус заказа (или
 * подписки) и сами уводят на returnUrl.
 *
 * Проверка не бесконечная: через MAX_WAIT_MS страница остаётся с ручной
 * кнопкой «Вернуться», чтобы вкладка не жила вечно.
 */
const POLL_MS = 2500
const MAX_WAIT_MS = 15 * 60 * 1000

export function usePaidStatusRedirect({
  orderRef,
  subscriptionId,
  returnUrl,
}: {
  orderRef?: string | null
  subscriptionId?: string | null
  returnUrl?: string | null
}) {
  useEffect(() => {
    if (!returnUrl || (!orderRef && !subscriptionId)) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const startedAt = Date.now()

    const redirect = () => {
      try {
        const target = new URL(returnUrl, window.location.origin)
        if (target.href === window.location.href) return
        window.location.assign(target.href)
      } catch {
        window.location.assign(returnUrl)
      }
    }

    const check = async () => {
      if (!alive) return
      try {
        if (orderRef) {
          const st = await apiGet<{ paymentStatus?: string }>(
            `/api/public/order/${encodeURIComponent(orderRef)}/status`,
          )
          if (alive && st.paymentStatus === 'paid') {
            redirect()
            return
          }
        } else if (subscriptionId) {
          const st = await apiGet<{ active?: boolean }>(
            `/api/subscription/status?sid=${encodeURIComponent(subscriptionId)}`,
          )
          if (alive && st.active) {
            redirect()
            return
          }
        }
      } catch {
        // сеть моргнула — следующая попытка
      }
      if (!alive) return
      if (Date.now() - startedAt > MAX_WAIT_MS) return
      timer = setTimeout(check, POLL_MS)
    }

    void check()
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      if (timer) clearTimeout(timer)
      void check()
    }
    window.addEventListener('pageshow', onVisible)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
      window.removeEventListener('pageshow', onVisible)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [orderRef, subscriptionId, returnUrl])
}

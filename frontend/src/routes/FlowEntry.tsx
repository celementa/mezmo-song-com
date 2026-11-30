import { useEffect } from 'react'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { Loader2 } from 'lucide-react'

import { useFlowConfig } from '@/flow/useFlowConfig'
import { FlowRoute } from '@/flow/FlowRoute'
import { localePath, useTr } from '@/lib/lang'

/**
 * Вход в /config: сервер решает, какое плечо A/B-теста показать этой сессии.
 *
 * Легаси-формы, на которую mezmo.ru откатывается при недоступном
 * /api/public/flow, у .com нет: без сервера заказ не создать, поэтому человек
 * видит просьбу обновить страницу.
 *
 * `subscriberMode` — вход из кабинета подписки («Новая песня»): плечо A/B-теста
 * и адресная метка `?arm` здесь не нужны, человек пришёл из кабинета, а не из
 * рекламы, и редирект на движок /create увёл бы его в обычную воронку с оплатой.
 */
export function FlowEntry({ subscriberMode = false }: { subscriberMode?: boolean }) {
  const state = useFlowConfig({ trackAssignment: !subscriberMode })
  const { pathname, search, hash } = useLocation()
  const navigate = useNavigate()
  const tr = useTr()

  // Назначенное плечо показывается в адресе (/config?arm=variant1-990): команда
  // видит, куда попала, и ссылку можно скопировать. Сервер это же плечо
  // сессии заново не закрепляет, ротация не ломается.
  //
  // В адрес пишется ИМЯ плеча (armName), а не технический id: имя стоит в
  // рекламных ссылках, и раньше клик по кнопке лендинга подменял `?arm=` на id
  // — в GA и Метрике всплывали адреса вида ?arm=v1_price, которых нет ни в
  // одной кампании.
  const armName =
    state.status === 'ready' && !state.config.route && !subscriberMode
      ? state.config.armName || state.config.flowVariant
      : null
  useEffect(() => {
    if (!armName) return
    const params = new URLSearchParams(search)
    if (params.get('arm') === armName) return
    params.set('arm', armName)
    navigate({ pathname, search: `?${params.toString()}` }, { replace: true })
  }, [armName, pathname, search, navigate])

  if (state.status === 'loading') {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-gray-400" />
      </div>
    )
  }

  if (state.status === 'unavailable') {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center px-4 text-center">
        <p className="text-lg font-semibold text-gray-800">
          {tr('Не удалось загрузить оформление заказа', "Couldn't load checkout")}
        </p>
        <p className="mt-2 text-sm text-gray-600">
          {tr('Проверьте соединение и обновите страницу.', 'Check your connection and refresh the page.')}
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="mt-6 rounded-lg bg-[var(--theme-accent,#D4AF37)] px-6 py-2.5 text-sm font-semibold text-white hover:opacity-90"
        >
          {tr('Обновить', 'Refresh')}
        </button>
      </div>
    )
  }

  // Плечи варианта 2 живут на движке /create — сервер присылает их путь.
  // ?v закрепится там через variant.ts, так что человек останется в своём
  // варианте и при прямом возврате на /create.
  if (state.config.route && !subscriberMode) {
    // route приходит как "/create?v=2": ?v — часть пути, а рекламные ?arm/UTM
    // должны доехать до воронки, иначе тест теряет плечо и источник.
    const [routePath, routeQuery = ''] = state.config.route.split('?')
    const params = new URLSearchParams(routeQuery)
    new URLSearchParams(search).forEach((value, key) => {
      if (!params.has(key)) params.set(key, value)
    })
    // Плечо из ответа сервера — в адрес, даже если его не было в исходной
    // ссылке: иначе /create?v=2 создаёт заказ без flow_variant и оплата падает.
    if (!params.has('arm') && state.config.flowVariant) params.set('arm', state.config.flowVariant)
    const query = params.toString()
    return <Navigate to={{ pathname: localePath(routePath), search: query ? `?${query}` : '', hash }} replace />
  }

  return (
    <FlowRoute
      config={state.config}
      sessionId={state.sessionId}
      subscriberMode={subscriberMode}
    />
  )
}

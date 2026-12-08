/**
 * Заглушки внешних API для локального стенда: ЮKassa, Kie.ai и OpenRouter на
 * одном порту.
 *
 * Зачем: главные дыры воронок живут ровно там, где локальный стенд был слепым.
 * Без ключей ЮKassa заказ создаётся сразу оплаченным — значит не существует ни
 * редиректа на оплату, ни возврата по return_url, ни вебхука. Без Kie.ai нет
 * колбэка, а значит трек не попадает в MinIO и прокси-ссылка не проверяется.
 * Настоящие сервисы для этого не годятся: ЮKassa не достучится вебхуком до
 * localhost, а Kie.ai требует публичный адрес колбэка и белый список IP.
 * OpenRouter заглушен потому, что без его ключа Trigger выходит рано и до Kie
 * дело не доходит вообще — то есть весь конвейер оставался бы непроверенным
 * из-за отсутствия одного секрета. Настоящий ключ в .env.stand отключает эту
 * заглушку: стенд начинает ходить в живую модель за настоящим текстом.
 *
 * Заглушки повторяют ровно те поля, которые читает наш код (см.
 * internal/payment/yookassa.go и internal/relay/client.go), и ничего больше.
 *
 * Запуск: node scripts/stand-stubs.mjs   (порт STUBS_PORT, по умолчанию 9099)
 */

import http from 'node:http'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'

const PORT = Number(process.env.STUBS_PORT || 9099)
const APP_URL = (process.env.STAND_APP_URL || 'http://localhost:8090').replace(/\/$/, '')
const SELF_URL = (process.env.STUBS_SELF_URL || `http://localhost:${PORT}`).replace(/\/$/, '')
/**
 * Сэмпл, который «сгенерировал» Kie: отдаём его сами, с диска репозитория.
 * Сервер скачивает трек по этому адресу и кладёт в MinIO — так проверяется
 * весь путь до прокси-ссылки. Загрузчик (T-007) по умолчанию отказывается
 * соединяться с приватными адресами, поэтому стенд поднимает сервер с
 * AUDIO_ALLOW_PRIVATE=1 (только стенд, см. storage.AllowPrivateAudioTargets).
 * Публичный URL сюда не годится: демо-трек проекта, который тут стоял раньше,
 * с некоторых пор отдаёт 404 — стенд не должен зависеть от чужого хостинга.
 */
const SAMPLE_FILE = process.env.STUBS_SAMPLE_FILE || 'frontend/public/audio/sample-maxim.mp3'
const SAMPLE_AUDIO = process.env.STUBS_SAMPLE_AUDIO || `${SELF_URL}/sample.mp3`
/** Задержка «генерации» до колбэка — столько же ждёт живой Kie.ai (минуты→секунды). */
const KIE_DELAY_MS = Number(process.env.STUBS_KIE_DELAY_MS || 6000)

/** @type {Map<string, any>} */
const payments = new Map()
// Режим отказа банка для автосписаний по сохранённой карте: переключается
// GET /stub/rebill?fail=1|0 — так на стенде проверяется ветка past_due/ретраев.
let rebillFail = false
/** @type {Map<string, any>} */
const refunds = new Map()
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)

function json(res, code, body) {
  const raw = JSON.stringify(body)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(raw) })
  res.end(raw)
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return {}
  }
}

// --- ЮKassa ---

/** Ответ, по форме совпадающий с объектом платежа ЮKassa. */
function paymentObject(p) {
  return {
    id: p.id,
    status: p.status,
    paid: p.status === 'succeeded',
    amount: { value: p.value, currency: 'RUB' },
    metadata: p.metadata,
    refunded_amount: { value: p.refunded.toFixed(2), currency: 'RUB' },
    payment_method: p.methodSaved ? { id: p.methodId, saved: true, type: 'bank_card' } : undefined,
    // У автосписания подтверждения нет — ЮKassa решает его сразу, без страницы.
    confirmation: p.rebill
      ? undefined
      : p.mode === 'redirect'
        ? { type: 'redirect', confirmation_url: `${SELF_URL}/pay/${p.id}` }
        : { type: 'embedded', confirmation_token: `stub-token-${p.id}` },
  }
}

function createPayment(body) {
  const id = 'stub-' + randomUUID().replace(/-/g, '').slice(0, 20)
  const mode = body?.confirmation?.type === 'embedded' ? 'embedded' : 'redirect'
  const p = {
    id,
    status: 'pending',
    value: String(body?.amount?.value ?? '0.00'),
    metadata: body?.metadata ?? {},
    mode,
    returnURL: body?.confirmation?.return_url || `${APP_URL}/`,
    refunded: 0,
    methodSaved: Boolean(body?.save_payment_method),
    methodId: 'stub-method-' + id,
    rebill: false,
    description: body?.description ?? '',
  }
  // Автосписание по сохранённой карте (payment_method_id, без confirmation):
  // как у живой ЮKassa, исход известен сразу в ответе, вебхук приходит следом.
  if (body?.payment_method_id) {
    p.rebill = true
    p.methodSaved = true
    p.methodId = body.payment_method_id
    p.status = rebillFail ? 'canceled' : 'succeeded'
    setTimeout(() => void sendWebhook(p.status === 'succeeded' ? 'payment.succeeded' : 'payment.canceled', paymentObject(p)), 50)
  }
  payments.set(id, p)
  log(`[yoo] создан платёж ${id} на ${p.value} ₽ (${p.rebill ? 'автосписание → ' + p.status : mode}) meta=${JSON.stringify(p.metadata)}`)
  return p
}

/** Вебхук в приложение — так же, как это делает живая ЮKassa. */
async function sendWebhook(event, object) {
  const url = `${APP_URL}/api/webhooks/yookassa`
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event, object }),
    })
    log(`[yoo] вебхук ${event} по ${object.id} → ${res.status}`)
  } catch (e) {
    log(`[yoo] вебхук ${event} не доставлен: ${e.message}`)
  }
}

/** Страница оплаты: то, что покупатель видит на домене ЮKassa. */
function payPage(p) {
  const paid = p.status === 'succeeded'
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Оплата (заглушка ЮKassa)</title>
<style>
 body{font:15px/1.5 system-ui,sans-serif;margin:0;background:#f4f5f7;color:#151210;
      display:flex;min-height:100vh;align-items:center;justify-content:center}
 .card{background:#fff;border-radius:16px;padding:28px;max-width:380px;width:100%;
       box-shadow:0 8px 30px rgba(0,0,0,.08)}
 h1{font-size:18px;margin:0 0 4px} .muted{color:#6b6259;font-size:13px}
 .sum{font-size:30px;font-weight:700;margin:14px 0}
 button{width:100%;border:0;border-radius:10px;padding:13px;font-size:15px;font-weight:600;cursor:pointer}
 .pay{background:#0a7c3e;color:#fff;margin-top:8px} .cancel{background:#eee;color:#333;margin-top:8px}
 .note{margin-top:14px;font-size:12px;color:#8a8279}
</style></head><body><div class="card">
 <h1>Заглушка ЮKassa</h1>
 <div class="muted">${p.description || 'Оплата заказа'}</div>
 <div class="sum">${p.value} ₽</div>
 ${paid ? '<div class="muted">Платёж уже оплачен.</div>' : ''}
 <form method="post" action="/pay/${p.id}/succeed"><button class="pay">Оплатить</button></form>
 <form method="post" action="/pay/${p.id}/cancel"><button class="cancel">Отменить платёж</button></form>
 <div class="note">Платёж ${p.id}. После нажатия — вебхук в приложение и возврат
 на <code>${p.returnURL}</code>, как у живой ЮKassa.</div>
</div></body></html>`
}

// --- OpenRouter ---

/**
 * Канонический ответ модели. Шаг определяем по промпту: style.md просит одно
 * короткое описание, lyrics.md/edit.md — текст песни. Знаки ударения (U+0301)
 * в тексте стоят намеренно: их вычищает store.StripStressMarks, и стенд должен
 * проверять и этот путь.
 */
function openRouterReply(prompt) {
  const isStyle = prompt.includes('описание настроения и стиля')
  const content = isStyle
    ? 'Тёплая поп-баллада: акустическая гитара, мягкое фортепиано, неспешный темп, женский вокал с камерным звучанием.'
    : [
        '[Куплет 1]',
        'Ты́ проснёшься, и у́тро сту́чит в окно́,',
        'Э́та пе́сня — про на́с, про одно́ на двои́х.',
        '',
        '[Припев]',
        'Оста́нься со мно́ю ещё на куплет,',
        'Здесь ка́ждое сло́во — про на́с двои́х.',
        '',
        '[Куплет 2]',
        'Мы́ считали года́ по у́тренним чашкам,',
        'И ка́ждая бы́ла тепле́е други́х.',
      ].join('\n')
  return {
    id: 'stub-completion',
    object: 'chat.completion',
    model: 'stub/local',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: prompt.length, completion_tokens: content.length },
  }
}

// --- Kie.ai ---

/** Постановка генерации: отвечаем как Kie, колбэк присылаем спустя задержку. */
function queueKie(body) {
  const taskId = 'stub-task-' + randomUUID().replace(/-/g, '').slice(0, 12)
  const callback = body?.callBackUrl
  log(`[kie] задача ${taskId} принята, колбэк через ${KIE_DELAY_MS / 1000} с → ${callback ?? 'нет адреса'}`)
  if (callback) {
    setTimeout(async () => {
      const payload = {
        code: 200,
        msg: 'success',
        data: {
          callbackType: 'complete',
          task_id: taskId,
          data: [
            { id: taskId + '-1', audio_url: SAMPLE_AUDIO, title: body?.title ?? 'Персональная песня' },
            { id: taskId + '-2', audio_url: SAMPLE_AUDIO, title: body?.title ?? 'Персональная песня' },
          ],
        },
      }
      try {
        const res = await fetch(callback, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
        log(`[kie] колбэк по ${taskId} → ${res.status}`)
      } catch (e) {
        log(`[kie] колбэк по ${taskId} не доставлен: ${e.message}`)
      }
    }, KIE_DELAY_MS)
  }
  return { code: 200, msg: 'success', data: { taskId } }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', SELF_URL)
  const path = url.pathname
  const method = req.method || 'GET'

  // --- API ЮKassa ---
  if (method === 'POST' && path === '/v3/payments') {
    return json(res, 200, paymentObject(createPayment(await readBody(req))))
  }
  const get = path.match(/^\/v3\/payments\/([^/]+)$/)
  if (method === 'GET' && get) {
    const p = payments.get(get[1])
    if (!p) return json(res, 404, { type: 'error', code: 'not_found' })
    return json(res, 200, paymentObject(p))
  }
  const cancel = path.match(/^\/v3\/payments\/([^/]+)\/cancel$/)
  if (method === 'POST' && cancel) {
    // Живая ЮKassa отменить обычный pending-платёж НЕ даёт (см. CLAUDE.md,
    // T-019) — заглушка ведёт себя так же, иначе стенд разрешал бы то, чего
    // на проде нет.
    return json(res, 400, { type: 'error', code: 'invalid_request', description: 'Payment cannot be canceled' })
  }
  if (method === 'POST' && path === '/v3/refunds') {
    const body = await readBody(req)
    const p = payments.get(body?.payment_id)
    if (!p) return json(res, 404, { type: 'error', code: 'not_found' })
    const amount = Number(body?.amount?.value ?? p.value)
    p.refunded = Math.min(Number(p.value), p.refunded + amount)
    const id = 'stub-refund-' + randomUUID().replace(/-/g, '').slice(0, 12)
    refunds.set(id, { id, paymentID: p.id, amount })
    log(`[yoo] возврат ${amount} ₽ по платежу ${p.id} (всего возвращено ${p.refunded})`)
    void sendWebhook('refund.succeeded', {
      id,
      status: 'succeeded',
      payment_id: p.id,
      amount: { value: amount.toFixed(2), currency: 'RUB' },
    })
    return json(res, 200, { id, status: 'succeeded', payment_id: p.id, amount: { value: amount.toFixed(2), currency: 'RUB' } })
  }

  // --- страница оплаты ---
  const page = path.match(/^\/pay\/([^/]+)$/)
  if (method === 'GET' && page) {
    const p = payments.get(page[1])
    if (!p) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end('платёж не найден')
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    return res.end(payPage(p))
  }
  const succeed = path.match(/^\/pay\/([^/]+)\/succeed$/)
  if (method === 'POST' && succeed) {
    const p = payments.get(succeed[1])
    if (!p) return json(res, 404, { type: 'error', code: 'not_found' })
    if (p.status !== 'succeeded') {
      p.status = 'succeeded'
      // Вебхук уходит ДО редиректа, как на проде: приложение обычно узнаёт об
      // оплате раньше, чем покупатель возвращается на сайт.
      await sendWebhook('payment.succeeded', paymentObject(p))
    }
    res.writeHead(302, { Location: p.returnURL })
    return res.end()
  }
  const cancelPay = path.match(/^\/pay\/([^/]+)\/cancel$/)
  if (method === 'POST' && cancelPay) {
    const p = payments.get(cancelPay[1])
    if (!p) return json(res, 404, { type: 'error', code: 'not_found' })
    if (p.status === 'pending') {
      p.status = 'canceled'
      await sendWebhook('payment.canceled', paymentObject(p))
    }
    res.writeHead(302, { Location: p.returnURL })
    return res.end()
  }

  // --- API OpenRouter ---
  if (method === 'POST' && path === '/api/v1/chat/completions') {
    const body = await readBody(req)
    const prompt = String(body?.messages?.[0]?.content ?? '')
    const step = prompt.includes('описание настроения и стиля') ? 'style' : 'lyrics'
    log(`[or] запрос модели: шаг=${step} промпт=${prompt.length} симв.`)
    return json(res, 200, openRouterReply(prompt))
  }

  // --- API Kie.ai ---
  if (method === 'POST' && path === '/api/v1/generate') {
    return json(res, 200, queueKie(await readBody(req)))
  }

  // Файл «готовой песни»: его скачивает сервер после колбэка Kie.
  if (method === 'GET' && path === '/sample.mp3') {
    let data
    try {
      data = fs.readFileSync(SAMPLE_FILE)
    } catch (e) {
      log(`[kie] сэмпл ${SAMPLE_FILE} не прочитан: ${e.message}`)
      res.writeHead(404)
      return res.end()
    }
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': data.length })
    return res.end(data)
  }

  if (path === '/stub/rebill') {
    if (url.searchParams.has('fail')) rebillFail = url.searchParams.get('fail') === '1'
    log(`[yoo] автосписания: ${rebillFail ? 'ОТКАЗ банка' : 'успех'}`)
    return json(res, 200, { rebillFail })
  }
  if (path === '/health') return json(res, 200, { ok: true, payments: payments.size })
  // Браузер просит иконку у страницы оплаты; 404 в консоли валит смоук.
  if (path === '/favicon.ico') { res.writeHead(204); return res.end() }

  log(`[?] необработанный запрос ${method} ${path}`)
  return json(res, 404, { type: 'error', code: 'not_found', path })
})

server.listen(PORT, '127.0.0.1', () => {
  log(`заглушки ЮKassa + Kie.ai на http://127.0.0.1:${PORT}`)
  log(`  приложение: ${APP_URL}   сэмпл трека: ${SAMPLE_AUDIO.slice(0, 60)}…`)
})

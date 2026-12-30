# mezmo-song.com

Сайт сервиса персональных песен. Два юрлица по платёжным веткам:
**Celementa FZCO** (Dubai Silicon Oasis, ОАЭ) — международная ветка, доллары,
**Stripe** или **UnitPay**; **ООО «МБК»** (Москва, РФ) — рублёвая ветка,
**ЮKassa**. Юрдокументы выбираются по ветке оплаты (`?entity=ru|en`), а не по
языку страницы: на `/en` с российской картой показываются документы МБК.

Код — перенос из [ai-songs](https://github.com/gr1ffonner/ai-songs) (коммит
`a2d3ad2`): фронт (`frontend/`, `packages/shared/`) и Go-бэкенд (`cmd/`,
`internal/`, `data/prompts/`); всё, что отличается от mezmo.ru, — правки поверх.

## Команды

```bash
npm install
npm run dev        # Vite на :5173, /api проксируется на BACKEND_PORT (8080)
npm run build      # frontend/dist
npm run check      # проверка бандла перед выкладкой
npm run typecheck
go test ./internal/...
go run ./cmd/server   # бэкенд; без UNITPAY_* заказы создаются сразу оплаченными (mock)
```

## Тестирование и статус

- `scripts/e2e-stand.sh` — бесплатный сквозной прогон: заглушки ЮKassa/Kie/
  OpenRouter, настоящий Go-сервер и SQLite, без реальных денег и токенов
  генерации. Проверяет draft → оплату → webhook → генерацию → доставку треков →
  серверную аналитику; логи в `data/e2e/`.
- `scripts/e2e-flow.mjs` — сам сценарий; умеет публиковать результат в
  `POST /api/status/runs` статус-хаба WebBuddies (`STATUS_INGEST_URL`,
  `STATUS_INGEST_TOKEN`).
- `GET /api/health` и `GET /api/health/integrations` (bearer `STATUS_TOKEN`) —
  подробный health для монитора: БД, диск, почта, генерация, аналитика, платежи
  и небиллинговые проверки провайдеров. Публичный `/health` не менялся.
- Ночной прогон — `.github/workflows/status-canary.yml` (04:00 МСК).

## Воронки и плечи

| Плечо (`?arm=`) | Воронка | Цена |
|---|---|---|
| `variant3-990` | `/config`: анкета → оплата | $25 |
| `variant3-500-750s` | `/config`: анкета → оплата | разовая $19 (подписка $15 — после включения подписок) |
| `variant4-990` | `/create?v=2`: email → оплата → анкета | $25 |
| `variant4-500-750s` | `/create?v=2`: email → оплата → анкета | разовая $19 |

Плечи и их цены включаются на `/admin/settings` (по умолчанию в ротации только
`variant3-990`). Определения — `internal/httpserver/flow.go`. В имени плеча —
рублёвые цены mezmo.ru (500 → $15, 750 → $19, 990 → $25), так их называет реклама.

**Подписки работают в рублёвой ветке ЮKassa**: страницы `/subscribe`, `/ru/account`,
`/ru/subscription/cancel`, `/ru/subscription-offer`, отмена стирает привязку карты. В ветке
UnitPay подписок нет, пока их служба безопасности не включит рекуррентные платежи: экран
сравнения и апсейл подписки скрыты, ручки оформления отвечают `503 subscriptions_unavailable`
(`requireSubscriptions`).

**Prepay (`variant4`):** после оплаты UnitPay возвращает на `/create?order=…&paid=1`
— воронка встаёт на первый вопрос анкеты; одновременно уходит письмо «Оплата
получена» со ссылкой на продолжение (`needs_story`). Генерация ждёт анкету
(`POST /api/orders/{id}/config`).

### Партнёрская ручка QR-стикеров

`POST /api/partner/orders` (`internal/httpserver/partner.go`) создаёт предоплаченный
заказ без анкеты и отдаёт подписанную ссылку `/order/{ref}` для QR-кода (наклейки на
букеты и т.п.). Заказ: `payment_status=paid`, `status=created`, `flow=prepaid`,
`base_price=0`, `discount_code=PARTNER`, `language=en` по умолчанию. Пока анкета пуста,
`/status` отдаёт `needsBrief: true` → страница заказа рисует `PartnerBrief` (те же
экраны, что у `/create`); `POST /api/orders/{ref}/config` запускает генерацию.

- **Доступ:** роль `partner` (`PARTNER_USER`/`PARTNER_PASS`, HTTP Basic Auth) — только
  эта ручка; админка и `/api/admin/*` недоступны, админские креды тоже принимаются.
  Если креды пусты — 503. На сервере их можно задать в `.env` или файлами
  `PARTNER_USER`/`PARTNER_PASS` в `/opt/mezmo-com/incoming` (их кладёт CI из secrets).
- **Запрос:** `{"tag":"<id магазина>","lang":"en|ru"}` (`tag` обязателен до 64
  символов, `lang` по умолчанию `en`). Тег пишется в `orders.attribution` как
  `{"ref":"<tag>"}` — в `/admin/orders` колонка «Откуда» показывает `ref:<tag>`.
- **Ответ:** `{"orderId":"<ref>","url":"https://mezmo-song.com/en/order/<ref>","tag":"...","lang":"en"}`.
- Партнёрские заказы (`partnerOf`) не получают задержку доставки, апсейлы, письма и
  события Unisender; `purchase_tracked_at`/`server_tracked_at` ставятся сразу, поэтому
  конверсии в аналитику не уходят. В `/admin/analytics` они исключены (`base_price=0`),
  в Grafana основные панели их не считают (`COALESCE(flow,'') <> 'prepaid'`).
- **Гайд для заказчика:** `PARTNER-QR-API.md`.

## Оплата: UnitPay

`internal/payment/unitpay.go` (клиент API), `internal/httpserver/unitpay.go`
(выставление счёта, уведомления, сверка).

- Счёт — `initPayment` по кнопке на шаге оплаты, после обязательной галочки
  оферты; покупатель уходит на форму UnitPay. Повторный заход в течение 50 минут
  получает тот же счёт (две открытые формы — две оплаты одной песни).
- Уведомления — `GET /api/webhooks/unitpay` (`check` / `pay` / `error`):
  проверяются IP UnitPay, подпись, сумма и валюта. Ошибочный ответ на `pay`
  помечает платёж «Не завершён», повтор — из кабинета UnitPay.
- Потерянное уведомление подбирает фоновая сверка (`getPayment` раз в 5 минут).
- Двойная оплата не возвращается автоматически — в логе `[pay] unitpay dup`,
  возврат вручную в кабинете.
- **Тестовый режим** (`UNITPAY_TEST=1`): UnitPay принимает только RUB и карту,
  поэтому сумма пересчитывается по `UNITPAY_TEST_RUB_RATE` ($25 → 2 138 ₽).
  Тестовые платежи UnitPay не сохраняет (id после оплаты меняется); приходят ли
  по ним уведомления, документация не говорит — путь уведомлений покрыт тестами
  (`unitpay_test.go`), а `settleUnitPayPayment` принимает и незнакомый id.

**В кабинете UnitPay** (настройки проекта): URL обработчика
`https://mezmo-song.com/api/webhooks/unitpay`, Success/Fail URL —
`https://mezmo-song.com/`.

## Выкладка

Пуш в `main` → GitHub Actions (`.github/workflows/deploy.yml`): сборка фронта,
тесты и сборка бэкенда, проверка бандла, **сначала бэкенд**, потом статика, смоук.

- **Статика** — rsync в `/var/www/mezmo-song.com` ключом `DEPLOY_SSH_KEY`
  (пользователь `deploy-intl`, `rrsync /var/www/mezmo-song.com`).
- **Бэкенд** — бинарь и промпты в `/opt/mezmo-com/incoming` ключом
  `DEPLOY_API_SSH_KEY` (тот же пользователь, `rrsync /opt/mezmo-com/incoming`);
  файл `READY` запускает `mezmo-com-install.path` → `install-release.sh` ставит
  бинарь и перезапускает `mezmo-com.service`. CI ждёт, пока `/health` отдаст
  `X-Build` нового коммита, и только потом выкладывает статику.
- nginx проксирует `/api`, `/admin`, `/health` на `127.0.0.1:8080`
  (`deploy/nginx-api.conf`) и **перезаписывает** `X-Forwarded-For` адресом
  клиента — на нём держится проверка IP UnitPay.
- Ключ хоста — в `DEPLOY_KNOWN_HOSTS`. Правки руками на сервере стираются
  следующей выкладкой — всё меняется только в коде; секреты — в `/opt/mezmo-com/.env`
  (шаблон — `.env.example`).
- Откат — `git revert` и пуш; бэкенд вручную — `bin/server.prev` (см. `install-release.sh`).
- Разовая настройка сервера — `deploy/setup-server.sh`.

Сервер: Ubuntu 20.04, nginx 1.18 из apt (`/etc/nginx/sites-available/mezmo-song.com`,
страницы SPA проксируются в Go — `location @spa`, английский head для `/en` и 404 — `internal/httpserver/spa.go`), Let's Encrypt через certbot с автопродлением.
БД (SQLite) и песни — `/opt/mezmo-com/data`. DNS в GoDaddy: `@` и `www` → `109.248.42.189`.

## Что где

| Что | Где |
|---|---|
| Реквизиты компании, список юридических страниц | `frontend/src/lib/site.ts` |
| Тексты оферты, политик и согласия | `frontend/src/legal/*.md` (рендер — `routes/LegalPage.tsx`) |
| Дизайн и тексты лендинга | `frontend/intl/settings.json` — снимок настроек mezmo.ru, вшивается в `index.html` при сборке; цена плеча из `?arm=` берётся с сервера |
| Валюта показа и курс ₽/$ | `frontend/src/lib/currency.ts` (`RUB_PER_USD`); пересчёт — в `fmtCurrency` (`routes/config/utils.ts`), переключатель — `components/CurrencySwitch.tsx` |
| Воронка `/config` | `frontend/src/flow/FlowRoute.tsx` (вход — `routes/FlowEntry.tsx`) |
| Воронка `/create` (prepay) | `frontend/src/routes/create/` |
| Шаг оплаты (обе воронки) | `frontend/src/features/payment/UnitPayCheckout.tsx` |
| Формы оплаты на отдельных экранах | `frontend/src/routes/PayStripeRoute.tsx`, `frontend/src/routes/PayYookassaRoute.tsx`, `frontend/src/routes/PayUnitpayRoute.tsx` (сессии — `features/payment/*Session.ts`); без автоскролла и сводки заказа |
| Страница заказа | `frontend/src/routes/OrderDeliveryRoute.tsx` |
| Язык сайта (RU на корне, EN под `/en`) | `frontend/src/lib/lang.ts` (`tr('рус', 'eng')`, `localePath`), переключатель — `components/LangSwitch.tsx`, ранний редирект по языку браузера — `index.html` |
| Английские тексты лендинга | `frontend/intl/landing.en.json` — оверлей поверх `publicSiteConfig` (`useLandingData`) |
| Английские документы | `frontend/src/legal/en/*.md` |
| Промпты песни по-английски | `data/prompts/en/*.md`; язык заказа — `orders.language` (заголовок `X-Site-Lang` с фронта) |
| Письма на английском | `/admin/emails` — отдельный id шаблона Unisender Go для EN; без него уходит английский текст из кода |
| Cookie-баннер, Consent Mode v2 | `frontend/src/lib/consent.ts`, `components/CookieBanner.tsx`, умолчания — `index.html` до GTM |
| Админка | `/admin/orders` (тип оплаты, провайдер, URL захода, «Скачать CSV»), `/admin/analytics`, `/admin/settings`, `/admin/emails` |
| Футер с реквизитами и логотипами | `frontend/src/templates/gold.tsx`, `components/landing/PaymentLogos.tsx` |

Сайт закрыт от индексации (`noindex`, `robots.txt`).

## Требования банка и UnitPay

| Требование | Где закрыто |
|---|---|
| Реквизиты юрлица и орган регистрации | футер, `/contacts`, оферта и политики (МИФНС № 46 у МБК, DSOA у FZCO) |
| Описание услуги и цена | лендинг (цена у кнопки «Создать песню»), шаг оплаты |
| Цены в рублях для РФ | переключатель «$ / ₽» в шапке и на шаге оплаты; оферта, п. 3.1 |
| Два юрлица: МБК / РФ и FZCO / ОАЭ | `/ru/terms`, `/en/terms`; в оплате — `?entity=ru|en` по ветке |
| Оферта, юрисдикция ОАЭ / суды Дубая | `/terms` (английская версия) |
| Условия возврата, отмены, доставки, оплаты | `/terms`, разделы 3, 5, 6 |
| Политика информационной безопасности в тексте оферты | `/terms` — Приложение 1 встроено в страницу, отдельная копия — `/security` |
| Антифрод, лимиты и защитные действия от несанкционированных платежей | `/terms` (Приложение 1, раздел 6), `/security` |
| Политика обработки персональных данных | `/privacy` |
| Согласие на обработку, передачу и хранение ПДн | `/consent` |
| Согласие с офертой и обработка ПДн при оплате | две обязательные галочки: оферта (+ политика ИБ) и согласие на обработку ПДн (+ политика конфиденциальности); без обеих кнопка неактивна; ссылки ведут на документы выбранной ветки |
| Логотипы платёжных систем | футер и шаг оплаты |

## Открытые вопросы

- Номер лицензии Celementa FZCO — если отличается от регистрационного, добавить
  в `site.ts` и в `legal/terms.md`.
- Контакт для запросов по персональным данным — сейчас `support@mezmo-song.com`.
- Тексты документов не вычитаны юристом; присланный банком антифрод-текст был
  про Республику Узбекистан — в документах он адаптирован под РФ и ОАЭ.
- Зачёркнутая цена $75 — подобрана пропорционально mezmo.ru (990 / 2990 ₽).

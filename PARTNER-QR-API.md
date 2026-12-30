# Партнёрская ручка предоплаченных заказов (QR-стикеры) — mezmo-song.com

`POST https://mezmo-song.com/api/partner/orders` создаёт **уже оплаченный** заказ
на песню и возвращает подписанную ссылку для QR-кода. Покупатель по ссылке
заполняет форму (кому песня, повод, эмоция, история) → запускается генерация →
та же ссылка открывает прослушивание и скачивание. Один вызов = один уникальный
заказ = одна ссылка (на 150 стикеров — 150 вызовов). Оплата покупателем не требуется.

## Доступ
HTTP Basic Auth с партнёрскими `PARTNER_USER` / `PARTNER_PASS` (выдаются отдельно;
админка и другие разделы по ним недоступны). Заголовки:
`Content-Type: application/json`, `Authorization: Basic <base64(логин:пароль)>`.

## Запрос
Обязательное поле — `tag`: идентификатор магазина (до 64 символов). Пишется в
источник заказа (`ref:<tag>` в `/admin/orders`), ищется поиском по таблице.
Необязательное `lang` — язык песни и страницы: `en` (по умолчанию) или `ru`.

```json
{"tag": "store-1", "lang": "en"}
```

## Ответ
```json
{"orderId":"ord_398b07a5989fc2ac-8f681c8e3f3f1d65","url":"https://mezmo-song.com/en/order/ord_398b07a5989fc2ac-8f681c8e3f3f1d65","tag":"store-1","lang":"en"}
```
`url` — ссылка для QR-кода; она подписана, символы вручную не менять.

## Пример
```bash
curl -X POST https://mezmo-song.com/api/partner/orders -u "$PARTNER_USER:$PARTNER_PASS" \
  -H "Content-Type: application/json" -d '{"tag":"store-1"}'
```

150 стикеров (3 магазина × 50), по строке JSON в `links.jsonl`:
```bash
for store in store-1 store-2 store-3; do for i in $(seq 1 50); do
  curl -sS --fail-with-body -X POST https://mezmo-song.com/api/partner/orders \
    -u "$PARTNER_USER:$PARTNER_PASS" -H "Content-Type: application/json" \
    -d "{\"tag\":\"$store\"}"
done; done > links.jsonl
```

## Ошибки
| HTTP | Ответ | Причина |
|---|---|---|
| 400 | `tag_required` / `tag_too_long` / `bad_json` | нет тега / длиннее 64 / битый JSON |
| 401 | `unauthorized` | неверные или отсутствующие логин/пароль |
| 503 | `partner api disabled...` | ручка выключена на сервере |
| 500 | `db` | временная ошибка — повторить запрос |

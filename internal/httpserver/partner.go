package httpserver

// Предоплаченные партнёрские заказы (QR-стикеры на букетах и т.п.).
//
// Ручка создаёт заказ, который уже оплачен, но ещё не знает, для кого песня:
// покупатель сканирует QR, отвечает на вопросы о песне на /order/{ref}, и
// только после этого стартует генерация — тот же путь, что у плеча «оплата в
// начале» (needsBrief / PartnerBrief / POST /api/orders/{id}/config). Ссылка
// подписанная — тот же public ref, что у писем и страниц заказа.
//
// Тег магазина кладётся в attribution.ref: так он виден в /admin/orders в
// колонке «Откуда» как ref:<тег>, ищется поиском по таблице и попадает в
// отчёты без отдельной колонки и миграции.

import (
	"database/sql"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"mezmo-song-com/internal/store"
)

const (
	// PartnerDiscountCode помечает заказ партнёрской ручки в админке. Он не
	// даёт безлимит доработок (это только INTERNAL) и не участвует в расчёте
	// цены: BasePrice = 0, чтобы офлайн-предоплата не попадала в выручку
	// онлайн-воронки.
	PartnerDiscountCode = "PARTNER"

	partnerTagMaxRunes = 64
)

// partnerOf — партнёр, продавший заказ; пусто у наших собственных заказов.
func partnerOf(o store.Order) string {
	if o.Flow.Valid && o.Flow.String == store.FlowPrepaid {
		return store.FlowPrepaid
	}
	return ""
}

// handlePartnerOrders создаёт предоплаченный заказ и отдаёт подписанную ссылку
// для QR-кода. Доступ к ручке даёт роль partner (PARTNER_USER/PARTNER_PASS),
// см. cmd/server/adminauth.go.
//
// Запрос: {"tag": "идентификатор магазина", "lang": "en|ru"} — tag обязателен,
// lang необязателен (по умолчанию en — сайт .com международный).
// Ответ:  {"orderId": "<ref>", "url": "<сайт>/order/<ref>", "tag": "...", "lang": "en"}.
func (s *Server) handlePartnerOrders(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var body struct {
		Tag  string `json:"tag"`
		Lang string `json:"lang"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, 400, map[string]string{"error": "bad_json"})
		return
	}
	tag := strings.TrimSpace(body.Tag)
	if tag == "" {
		writeJSON(w, 400, map[string]string{"error": "tag_required"})
		return
	}
	if utf8.RuneCountInString(tag) > partnerTagMaxRunes {
		writeJSON(w, 400, map[string]string{"error": "tag_too_long"})
		return
	}
	// Язык заказа: от него зависят промпты песни, тексты страницы и префикс
	// ссылки (/en/order/... или /ru/order/...). Для .com по умолчанию — en.
	lang := store.LangEN
	if strings.EqualFold(strings.TrimSpace(body.Lang), store.LangRU) {
		lang = store.LangRU
	}

	attr, err := json.Marshal(map[string]string{"ref": tag})
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": "internal"})
		return
	}
	o := store.Order{
		ID:               newOrderID(),
		Status:           "created",
		DeliveryStatus:   store.DeliveryPending,
		PaymentStatus:    store.PaymentPaid,
		InputPayloadJSON: "{}",
		CustomerJSON:     "{}",
		BasePrice:        0,
		DiscountCode:     sql.NullString{String: PartnerDiscountCode, Valid: true},
		AttributionJSON:  sql.NullString{String: string(attr), Valid: true},
		Flow:             sql.NullString{String: store.FlowPrepaid, Valid: true},
		FunnelStage:      sql.NullString{String: store.StagePaid, Valid: true},
		Language:         sql.NullString{String: lang, Valid: true},
		CreatedAt:        time.Now(),
	}
	if err := store.CreatePartnerOrder(ctx, s.DB, o); err != nil {
		log.Printf("[partner] create order err=%v tag=%s", err, tag)
		writeJSON(w, 500, map[string]string{"error": "db"})
		return
	}
	ref := publicOrderRef(s.Config.WebhookSecret, o.ID)
	link := s.publicOrderURL(o.ID)
	log.Printf("[partner] order=%s tag=%s lang=%s created", o.ID, tag, lang)
	writeJSON(w, 200, map[string]any{"orderId": ref, "url": link, "tag": tag, "lang": lang})
}

package httpserver

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"mezmo-song-com/internal/store"
)

func TestPartnerOrdersCreatesPrepaidOrder(t *testing.T) {
	s := orderRefTestServer(t)
	mux := http.NewServeMux()
	s.Register(mux)
	ctx := t.Context()

	rec := postJSON(t, mux, "/api/partner/orders", `{"tag":" store-1 "}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body=%s", rec.Code, rec.Body.String())
	}
	var resp struct {
		OrderID string `json:"orderId"`
		URL     string `json:"url"`
		Tag     string `json:"tag"`
		Lang    string `json:"lang"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.Tag != "store-1" || resp.Lang != store.LangEN {
		t.Fatalf("tag=%q lang=%q, want store-1/en", resp.Tag, resp.Lang)
	}
	if resp.OrderID == "" {
		t.Fatal("empty orderId")
	}
	if want := "http://localhost:8080/en/order/" + resp.OrderID; resp.URL != want {
		t.Fatalf("url = %q, want %q", resp.URL, want)
	}
	id, ok := resolveOrderRef(s.Config.WebhookSecret, resp.OrderID)
	if !ok {
		t.Fatalf("orderId %q is not a signed ref", resp.OrderID)
	}
	o, err := store.GetOrder(ctx, s.DB, id)
	if err != nil {
		t.Fatalf("get order: %v", err)
	}
	if o.PaymentStatus != store.PaymentPaid {
		t.Fatalf("payment_status = %q, want paid", o.PaymentStatus)
	}
	if o.Status != "created" {
		t.Fatalf("status = %q, want created", o.Status)
	}
	if o.Flow.String != store.FlowPrepaid {
		t.Fatalf("flow = %q, want %q", o.Flow.String, store.FlowPrepaid)
	}
	if o.BasePrice != 0 {
		t.Fatalf("base_price = %d, want 0", o.BasePrice)
	}
	if o.DiscountCode.String != PartnerDiscountCode {
		t.Fatalf("discount_code = %q, want %q", o.DiscountCode.String, PartnerDiscountCode)
	}
	if o.Lang() != store.LangEN {
		t.Fatalf("lang = %q, want en", o.Lang())
	}
	if hasSongConfig(o) {
		t.Fatal("prepaid order must start without song config")
	}
	if !strings.Contains(o.AttributionJSON.String, `"ref":"store-1"`) {
		t.Fatalf("attribution = %q, want ref store-1", o.AttributionJSON.String)
	}
	// Конверсии помечены отправленными сразу: офлайн-предоплата не наша реклама.
	if !o.PurchaseTrackedAt.Valid || !o.ServerTrackedAt.Valid {
		t.Fatal("partner order must be marked purchase/server tracked")
	}

	// Статус говорит фронту, что заказ партнёрский и нужна анкета.
	rec = partnerGetJSON(t, mux, "/api/public/order/"+resp.OrderID+"/status")
	if rec.Code != http.StatusOK {
		t.Fatalf("status endpoint: code=%d body=%s", rec.Code, rec.Body.String())
	}
	var st struct {
		Partner       string `json:"partner"`
		NeedsBrief    bool   `json:"needsBrief"`
		Flow          string `json:"flow"`
		PaymentStatus string `json:"paymentStatus"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if st.Partner != store.FlowPrepaid || !st.NeedsBrief || st.Flow != store.FlowPrepaid || st.PaymentStatus != store.PaymentPaid {
		t.Fatalf("status payload = %+v", st)
	}

	// Авто-подтверждение не должно генерировать песню по пустому брифу.
	rec = postJSON(t, mux, "/api/orders/"+resp.OrderID+"/confirm", `{}`, nil)
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "needs_config") {
		t.Fatalf("confirm before config: code=%d body=%s", rec.Code, rec.Body.String())
	}
	o, _ = store.GetOrder(ctx, s.DB, id)
	if o.Status != "created" {
		t.Fatalf("order started generation before config: status=%s", o.Status)
	}

	// Анкета запускает генерацию.
	configBody := `{"recipientName":"Anna","relationship":"Wife","occasion":"Birthday",` +
		`"emotion":"Love","story":"She loves white roses and morning coffee",` +
		`"musicPreferences":{"genre":"Pop","language":"English"}}`
	rec = postJSON(t, mux, "/api/orders/"+resp.OrderID+"/config", configBody, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("config: code=%d body=%s", rec.Code, rec.Body.String())
	}
	o, _ = store.GetOrder(ctx, s.DB, id)
	if !hasSongConfig(o) {
		t.Fatalf("config not saved: payload=%s", o.InputPayloadJSON)
	}
	if o.Status == "created" {
		t.Fatalf("config did not start generation: status=%s", o.Status)
	}

	rec = partnerGetJSON(t, mux, "/api/public/order/"+resp.OrderID+"/status")
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode status after config: %v", err)
	}
	if st.NeedsBrief {
		t.Fatalf("needsBrief still true after config: %+v", st)
	}
}

func TestPartnerOrdersLanguage(t *testing.T) {
	s := orderRefTestServer(t)
	mux := http.NewServeMux()
	s.Register(mux)

	rec := postJSON(t, mux, "/api/partner/orders", `{"tag":"store-ru","lang":"ru"}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body=%s", rec.Code, rec.Body.String())
	}
	var resp struct {
		OrderID string `json:"orderId"`
		URL     string `json:"url"`
		Lang    string `json:"lang"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.Lang != store.LangRU || !strings.Contains(resp.URL, "/ru/order/"+resp.OrderID) {
		t.Fatalf("lang=%q url=%q, want ru + /ru/order/", resp.Lang, resp.URL)
	}
}

func TestPartnerOrdersValidatesTag(t *testing.T) {
	s := orderRefTestServer(t)
	mux := http.NewServeMux()
	s.Register(mux)

	cases := []struct {
		name string
		body string
		want int
	}{
		{"missing tag", `{}`, http.StatusBadRequest},
		{"blank tag", `{"tag":"   "}`, http.StatusBadRequest},
		{"too long tag", `{"tag":"` + strings.Repeat("x", partnerTagMaxRunes+1) + `"}`, http.StatusBadRequest},
		{"bad json", `not-json`, http.StatusBadRequest},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := postJSON(t, mux, "/api/partner/orders", tc.body, nil)
			if rec.Code != tc.want {
				t.Fatalf("status = %d, want %d, body=%s", rec.Code, tc.want, rec.Body.String())
			}
		})
	}
}

func partnerGetJSON(t *testing.T, mux *http.ServeMux, path string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"mezmo-song-com/internal/config"
)

func TestBearerRole(t *testing.T) {
	cfg := config.Config{AnalystAccessToken: "read-only-token"}

	cases := []struct {
		name   string
		header string
		want   string
	}{
		{name: "точный токен", header: "Bearer read-only-token", want: roleAnalyst},
		{name: "схема в другом регистре", header: "bearer read-only-token", want: roleAnalyst},
		{name: "лишние пробелы", header: "  Bearer   read-only-token  ", want: roleAnalyst},
		{name: "чужой токен", header: "Bearer another-token", want: ""},
		{name: "пустой токен", header: "Bearer ", want: ""},
		{name: "basic auth — не токен", header: "Basic dXNlcjpwYXNz", want: ""},
		{name: "без заголовка", header: "", want: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/api/admin/analytics", nil)
			if tc.header != "" {
				r.Header.Set("Authorization", tc.header)
			}
			if got := bearerRole(cfg, r); got != tc.want {
				t.Fatalf("bearerRole = %q, want %q", got, tc.want)
			}
		})
	}

	// Пустой env не должен пускать никого.
	empty := config.Config{}
	r := httptest.NewRequest(http.MethodGet, "/api/admin/analytics", nil)
	r.Header.Set("Authorization", "Bearer read-only-token")
	if got := bearerRole(empty, r); got != "" {
		t.Fatalf("bearerRole без токена в конфиге = %q, want пусто", got)
	}
}

func TestSignedAnalystToken(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_800_000_000, 0)
	sign := func(role string, exp int64) string {
		claims, _ := json.Marshal(map[string]any{"role": role, "exp": exp})
		payload := base64.RawURLEncoding.EncodeToString(claims)
		signed := "v1." + payload
		sig := ed25519.Sign(priv, []byte(signed))
		return signed + "." + base64.RawURLEncoding.EncodeToString(sig)
	}

	valid := sign(roleAnalyst, now.Unix()+60)
	if got := verifyAnalystToken(valid, now, pub); got != roleAnalyst {
		t.Fatalf("валидный токен = %q, ожидалась роль analyst", got)
	}
	if got := verifyAnalystToken(sign(roleAnalyst, now.Unix()), now, pub); got != "" {
		t.Fatalf("истёкший токен = %q, ожидался отказ", got)
	}
	if got := verifyAnalystToken(sign(roleAdmin, now.Unix()+60), now, pub); got != "" {
		t.Fatalf("токен с чужой ролью = %q, ожидался отказ", got)
	}

	// Подмена payload ломает подпись.
	parts := strings.Split(valid, ".")
	tampered := parts[0] + "." +
		base64.RawURLEncoding.EncodeToString([]byte(`{"role":"analyst","exp":9999999999}`)) + "." + parts[2]
	if got := verifyAnalystToken(tampered, now, pub); got != "" {
		t.Fatalf("подменённый payload = %q, ожидался отказ", got)
	}

	// Чужой ключ не подходит.
	otherPub, _, _ := ed25519.GenerateKey(rand.Reader)
	if got := verifyAnalystToken(valid, now, otherPub); got != "" {
		t.Fatalf("чужой ключ = %q, ожидался отказ", got)
	}

	if got := verifyAnalystToken("Bearer "+valid, now, pub); got != "" {
		t.Fatalf("префикс Bearer попал в токен: %q", got)
	}
}

func TestAnalystScope(t *testing.T) {
	allowed := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/admin/analytics"},
		{http.MethodGet, "/admin/orders"},
		{http.MethodGet, "/api/admin/analytics"},
		{http.MethodGet, "/api/admin/orders"},
		{http.MethodGet, "/api/admin/orders.csv"},
		{http.MethodHead, "/api/admin/analytics"},
	}
	for _, tc := range allowed {
		if !roleAllows(roleAnalyst, tc.method, tc.path) {
			t.Fatalf("analyst: %s %s должно быть разрешено", tc.method, tc.path)
		}
	}

	denied := []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/api/admin/analytics"},
		{http.MethodGet, "/api/admin/settings"},
		{http.MethodPut, "/api/admin/settings"},
		{http.MethodPost, "/api/admin/orders/draft"},
		{http.MethodGet, "/admin/ads"},
		{http.MethodGet, "/admin"},
	}
	for _, tc := range denied {
		if roleAllows(roleAnalyst, tc.method, tc.path) {
			t.Fatalf("analyst: %s %s должно быть запрещено", tc.method, tc.path)
		}
	}

	// Рекламная роль не должна пострадать от новой проверки метода.
	if !roleAllows(roleAds, http.MethodPost, adsDraftPath) {
		t.Fatal("ads: создание заказа перестало работать")
	}
}

func TestAdminAuthAllowsAnalystReadOnly(t *testing.T) {
	cfg := config.Config{
		AdminUser:          "admin",
		AdminPass:          "admin-pass",
		AnalystAccessToken: "read-only-token",
	}
	handler := adminAuth(cfg, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	do := func(method, path, authorization string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, nil)
		if authorization != "" {
			r.Header.Set("Authorization", authorization)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, r)
		return rec
	}

	rec := do(http.MethodGet, "/api/admin/analytics?days=14", "Bearer read-only-token")
	if rec.Code != http.StatusOK {
		t.Fatalf("analyst GET analytics: status = %d, want 200", rec.Code)
	}
	if got := rec.Header().Get("X-Admin-Role"); got != roleAnalyst {
		t.Fatalf("X-Admin-Role = %q, want %q", got, roleAnalyst)
	}
	if rec := do(http.MethodGet, "/api/admin/orders", "Bearer read-only-token"); rec.Code != http.StatusOK {
		t.Fatalf("analyst GET orders: status = %d, want 200", rec.Code)
	}

	// Чтение настроек и любая запись токеном не открываются.
	if rec := do(http.MethodGet, "/api/admin/settings", "Bearer read-only-token"); rec.Code != http.StatusUnauthorized {
		t.Fatalf("analyst GET settings: status = %d, want 401", rec.Code)
	}
	if rec := do(http.MethodPost, "/api/admin/settings", "Bearer read-only-token"); rec.Code != http.StatusUnauthorized {
		t.Fatalf("analyst POST settings: status = %d, want 401", rec.Code)
	}
	if rec := do(http.MethodPost, "/api/admin/orders/draft", "Bearer read-only-token"); rec.Code != http.StatusUnauthorized {
		t.Fatalf("analyst POST draft: status = %d, want 401", rec.Code)
	}
	if rec := do(http.MethodGet, "/api/admin/analytics", "Bearer wrong-token"); rec.Code != http.StatusUnauthorized {
		t.Fatalf("чужой токен: status = %d, want 401", rec.Code)
	}

	// Админский Basic Auth продолжает работать.
	r := httptest.NewRequest(http.MethodGet, "/api/admin/settings", nil)
	r.SetBasicAuth("admin", "admin-pass")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, r)
	if rec.Code != http.StatusOK {
		t.Fatalf("admin basic auth: status = %d, want 200", rec.Code)
	}
}

func TestAdminAuthPartnerScope(t *testing.T) {
	cfg := config.Config{
		AdminUser:    "admin",
		AdminPass:    "admin-pass",
		AdsUser:      "ads",
		AdsPass:      "ads-pass",
		PartnerUser:  "partner",
		PartnerPass:  "partner-pass",
		PublicAppURL: "http://localhost:8080",
	}
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	handler := adminAuth(cfg, next)

	cases := []struct {
		name       string
		method     string
		path       string
		user, pass string
		want       int
	}{
		{"partner can create orders", http.MethodPost, "/api/partner/orders", "partner", "partner-pass", http.StatusOK},
		{"admin can use partner api", http.MethodPost, "/api/partner/orders", "admin", "admin-pass", http.StatusOK},
		{"partner cannot reach admin api", http.MethodGet, "/api/admin/orders", "partner", "partner-pass", http.StatusUnauthorized},
		{"partner cannot reach analytics", http.MethodGet, "/api/admin/analytics", "partner", "partner-pass", http.StatusUnauthorized},
		{"partner redirected out of admin pages", http.MethodGet, "/admin/orders", "partner", "partner-pass", http.StatusSeeOther},
		{"ads cannot use partner api", http.MethodPost, "/api/partner/orders", "ads", "ads-pass", http.StatusUnauthorized},
		{"wrong partner password", http.MethodPost, "/api/partner/orders", "partner", "nope", http.StatusUnauthorized},
		{"no credentials", http.MethodPost, "/api/partner/orders", "", "", http.StatusUnauthorized},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.path, nil)
			if tc.user != "" {
				req.SetBasicAuth(tc.user, tc.pass)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.want {
				t.Fatalf("status = %d, want %d, body=%s", rec.Code, tc.want, rec.Body.String())
			}
		})
	}
}

// Без PARTNER_USER/PARTNER_PASS ручка партнёров закрыта (503), но админские
// креды по-прежнему могут её вызвать.
func TestAdminAuthPartnerDisabledWithoutCreds(t *testing.T) {
	cfg := config.Config{
		AdminUser:    "admin",
		AdminPass:    "admin-pass",
		PublicAppURL: "http://localhost:8080",
	}
	handler := adminAuth(cfg, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodPost, "/api/partner/orders", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("without creds: status = %d, want 503", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/partner/orders", nil)
	req.SetBasicAuth("admin", "admin-pass")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("admin without partner creds: status = %d, want 200", rec.Code)
	}
}

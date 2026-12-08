package httpserver

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestStatusHealthRequiresToken(t *testing.T) {
	s, _ := testServer(t)
	s.Config.StatusToken = "secret"
	rec := httptest.NewRecorder()
	s.handleStatusHealth(rec, httptest.NewRequest(http.MethodGet, "/api/health", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("без токена код %d, ожидался 401", rec.Code)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/health", nil)
	req.Header.Set("Authorization", "Bearer secret")
	rec = httptest.NewRecorder()
	s.handleStatusHealth(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("с токеном код %d, ожидался 200: %s", rec.Code, rec.Body.String())
	}
	var rep statusHealth
	if err := json.Unmarshal(rec.Body.Bytes(), &rep); err != nil {
		t.Fatalf("json: %v", err)
	}
	for _, key := range []string{"db", "disk", "email", "generation", "analytics", "payments", "orders"} {
		if _, ok := rep.Checks[key]; !ok {
			t.Fatalf("в health нет компонента %q: %+v", key, rep.Checks)
		}
	}
	if !rep.OK {
		t.Fatalf("пустая база должна быть healthy: %+v", rep)
	}
}

// Оплаченный заказ без аудио и без серверной конверсии — это зависший pipeline,
// а не «всё хорошо». Health должен покраснеть по generation и analytics.
func TestStatusHealthSeesStuckPipeline(t *testing.T) {
	s, db := testServer(t)
	s.Config.StatusToken = "secret"
	s.Config.AudioDir = t.TempDir()
	seedOrderAt(t, db, "stuck-1", "paid", time.Now().UTC().Add(-time.Hour))

	rep := s.statusHealth(context.Background())
	if rep.Checks["generation"].OK {
		t.Fatalf("generation не увидела зависший заказ: %+v", rep.Checks["generation"])
	}
	if rep.Checks["analytics"].OK {
		t.Fatalf("analytics не увидела заказ без server_tracked_at: %+v", rep.Checks["analytics"])
	}
	if rep.OK {
		t.Fatal("health остался ok при зависшем pipeline")
	}
}

// Если ни один провайдер не настроен, integration-проверка не должна валить
// весь ответ: на стенде и в тестах это нормальное состояние.
func TestStatusIntegrationsWithoutKeysIsNeutral(t *testing.T) {
	s, _ := testServer(t)
	s.Config.StatusToken = "secret"
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/health/integrations", nil)
	req.Header.Set("Authorization", "Bearer secret")
	s.handleStatusIntegrations(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("код %d, ожидался 200: %s", rec.Code, rec.Body.String())
	}
	var rep statusHealth
	if err := json.Unmarshal(rec.Body.Bytes(), &rep); err != nil {
		t.Fatalf("json: %v", err)
	}
	if !rep.OK {
		t.Fatalf("без ключей ответ должен быть нейтральным: %+v", rep)
	}
	for _, key := range []string{"openrouter", "kie", "yookassa", "stripe", "unitpay", "smtp"} {
		c, ok := rep.Checks[key]
		if !ok {
			t.Fatalf("нет компонента %q", key)
		}
		if c.Configured == nil || *c.Configured {
			t.Fatalf("%s должен быть помечен как не настроенный: %+v", key, c)
		}
	}
}

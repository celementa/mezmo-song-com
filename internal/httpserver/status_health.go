package httpserver

// Подробный health для статус-монитора WebBuddies. Публичный /health остаётся
// лёгким (CI и балансировщик), а этот ответ содержит разбивку по компонентам
// и требует bearer-токен: снаружи не видно ни имён таблиц, ни ошибок SMTP.

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type statusComponent struct {
	OK            bool           `json:"ok"`
	Name          string         `json:"name,omitempty"`
	LatencyMS     int64          `json:"latency_ms,omitempty"`
	Error         string         `json:"error,omitempty"`
	Configured    *bool          `json:"configured,omitempty"`
	LastSuccessAt string         `json:"last_success_at,omitempty"`
	Details       map[string]any `json:"details,omitempty"`
}

type statusHealth struct {
	OK        bool                       `json:"ok"`
	Build     string                     `json:"build"`
	CheckedAt string                     `json:"checked_at"`
	Checks    map[string]statusComponent `json:"checks"`
}

func (s *Server) requireStatusToken(w http.ResponseWriter, r *http.Request) bool {
	token := s.Config.StatusToken
	if token == "" {
		http.Error(w, "status token is not configured", http.StatusServiceUnavailable)
		return false
	}
	h := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if !strings.HasPrefix(h, prefix) ||
		subtle.ConstantTimeCompare([]byte(strings.TrimPrefix(h, prefix)), []byte(token)) != 1 {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return false
	}
	return true
}

func (s *Server) handleStatusHealth(w http.ResponseWriter, r *http.Request) {
	if !s.requireStatusToken(w, r) {
		return
	}
	rep := s.statusHealth(r.Context())
	code := http.StatusOK
	if !rep.OK {
		code = http.StatusServiceUnavailable
	}
	writeJSON(w, code, rep)
}

func (s *Server) statusHealth(ctx context.Context) statusHealth {
	checks := map[string]statusComponent{}
	ok := true
	add := func(key string, c statusComponent) {
		checks[key] = c
		if c.Configured != nil && !*c.Configured {
			return
		}
		if !c.OK {
			ok = false
		}
	}

	add("db", s.checkDB(ctx))
	add("disk", s.checkDisk())
	add("email", s.checkEmail(ctx))
	add("generation", s.checkGeneration(ctx))
	add("analytics", s.checkAnalytics(ctx))
	add("payments", s.checkPayments(ctx))
	add("orders", s.checkOrders(ctx))

	return statusHealth{
		OK: ok, Build: BuildSHA, CheckedAt: time.Now().UTC().Format(time.RFC3339), Checks: checks,
	}
}

func (s *Server) checkDB(ctx context.Context) statusComponent {
	start := time.Now()
	c, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	err := s.DB.PingContext(c)
	return statusComponent{OK: err == nil, Name: "База данных", LatencyMS: time.Since(start).Milliseconds(), Error: errText(err)}
}

func (s *Server) checkDisk() statusComponent {
	dir := s.Config.AudioDir
	if dir == "" {
		dir = filepath.Dir(s.Config.DatabasePath)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return statusComponent{OK: false, Name: "Диск и аудио", Error: err.Error()}
	}
	f, err := os.CreateTemp(dir, ".health-*")
	if err != nil {
		return statusComponent{OK: false, Name: "Диск и аудио", Error: err.Error()}
	}
	name := f.Name()
	defer os.Remove(name)
	if _, err := f.WriteString("ok"); err != nil {
		f.Close()
		return statusComponent{OK: false, Name: "Диск и аудио", Error: err.Error()}
	}
	if err := f.Close(); err != nil {
		return statusComponent{OK: false, Name: "Диск и аудио", Error: err.Error()}
	}
	return statusComponent{OK: true, Name: "Диск и аудио"}
}

func (s *Server) checkEmail(ctx context.Context) statusComponent {
	var status, errText, at string
	err := s.DB.QueryRowContext(ctx, `SELECT status, error, created_at FROM email_log ORDER BY id DESC LIMIT 1`).
		Scan(&status, &errText, &at)
	if err == sql.ErrNoRows {
		return statusComponent{OK: true, Name: "Почта", Details: map[string]any{"note": "писем ещё не было"}}
	}
	if err != nil {
		return statusComponent{OK: false, Name: "Почта", Error: err.Error()}
	}
	var failed24 int
	cutoff := time.Now().UTC().Add(-24 * time.Hour).Format(time.RFC3339)
	_ = s.DB.QueryRowContext(ctx, `SELECT COUNT(*) FROM email_log WHERE status='failed' AND created_at>=?`, cutoff).Scan(&failed24)
	if status == "failed" {
		return statusComponent{OK: false, Name: "Почта", Error: firstNonEmpty(errText, "последнее письмо не отправлено"), Details: map[string]any{"failed_24h": failed24}}
	}
	return statusComponent{OK: true, Name: "Почта", LastSuccessAt: at, Details: map[string]any{"failed_24h": failed24}}
}

func (s *Server) checkGeneration(ctx context.Context) statusComponent {
	var last string
	err := s.DB.QueryRowContext(ctx, `SELECT COALESCE(MAX(created_at),'') FROM orders
		WHERE audio_urls IS NOT NULL AND audio_urls NOT IN ('', '[]')`).Scan(&last)
	if err != nil {
		return statusComponent{OK: false, Name: "Генерация песен", Error: err.Error()}
	}
	cutoff := time.Now().UTC().Add(-15 * time.Minute).Format(time.RFC3339)
	// Только свежие заказы: старые paid-заказы без аудио (до генерации/до
	// появления колонки) не должны держать health красным вечно.
	recent := time.Now().UTC().Add(-24 * time.Hour).Format(time.RFC3339)
	var stuck int
	_ = s.DB.QueryRowContext(ctx, `SELECT COUNT(*) FROM orders
		WHERE payment_status='paid' AND (audio_urls IS NULL OR audio_urls='' OR audio_urls='[]')
		  AND created_at < ? AND created_at >= ?`, cutoff, recent).Scan(&stuck)
	c := statusComponent{OK: stuck == 0, Name: "Генерация песен", LastSuccessAt: last,
		Details: map[string]any{"stuck_paid": stuck}}
	if stuck > 0 {
		c.Error = fmt.Sprintf("%d оплаченных заказов без аудио дольше 15 минут", stuck)
	}
	return c
}

func (s *Server) checkAnalytics(ctx context.Context) statusComponent {
	var last string
	err := s.DB.QueryRowContext(ctx, `SELECT COALESCE(MAX(server_tracked_at),'') FROM orders`).Scan(&last)
	if err != nil {
		return statusComponent{OK: false, Name: "Серверная аналитика", Error: err.Error()}
	}
	cutoff := time.Now().UTC().Add(-10 * time.Minute).Format(time.RFC3339)
	recent := time.Now().UTC().Add(-24 * time.Hour).Format(time.RFC3339)
	var untracked int
	_ = s.DB.QueryRowContext(ctx, `SELECT COUNT(*) FROM orders
		WHERE payment_status='paid'
		  AND (server_tracked_at IS NULL OR server_tracked_at='')
		  AND (discount_code IS NULL OR discount_code <> 'INTERNAL')
		  AND created_at < ? AND created_at >= ?`, cutoff, recent).Scan(&untracked)
	c := statusComponent{OK: untracked == 0, Name: "Серверная аналитика", LastSuccessAt: last,
		Details: map[string]any{"untracked_paid": untracked}}
	if untracked > 0 {
		c.Error = fmt.Sprintf("%d оплаченных заказов без серверной конверсии", untracked)
	}
	return c
}

func (s *Server) checkPayments(ctx context.Context) statusComponent {
	configured := (s.Config.YooKassaShopID != "" && s.Config.YooKassaSecretKey != "") ||
		s.Config.StripeSecretKey != "" ||
		(s.Config.UnitPayProjectID != "" && s.Config.UnitPaySecretKey != "")
	if !configured {
		f := false
		return statusComponent{OK: false, Name: "Платёжный контур", Configured: &f, Error: "ни один провайдер не настроен"}
	}
	cutoff := time.Now().UTC().Add(-24 * time.Hour).Format(time.RFC3339)
	var paid int
	_ = s.DB.QueryRowContext(ctx, `SELECT COUNT(*) FROM orders WHERE payment_status='paid' AND created_at>=?`, cutoff).Scan(&paid)
	return statusComponent{OK: true, Name: "Платёжный контур", Details: map[string]any{
		"yookassa": s.Config.YooKassaShopID != "",
		"stripe":   s.Config.StripeSecretKey != "",
		"unitpay":  s.Config.UnitPayProjectID != "",
		"paid_24h": paid,
	}}
}

func (s *Server) checkOrders(ctx context.Context) statusComponent {
	cutoff := time.Now().UTC().Add(-24 * time.Hour).Format(time.RFC3339)
	var created, paid int
	_ = s.DB.QueryRowContext(ctx, `SELECT COUNT(*) FROM orders WHERE created_at>=?`, cutoff).Scan(&created)
	_ = s.DB.QueryRowContext(ctx, `SELECT COUNT(*) FROM orders WHERE payment_status='paid' AND created_at>=?`, cutoff).Scan(&paid)
	return statusComponent{OK: true, Name: "Заказы", Details: map[string]any{
		"created_24h": created,
		"paid_24h":    paid,
	}}
}

func (s *Server) handleStatusIntegrations(w http.ResponseWriter, r *http.Request) {
	if !s.requireStatusToken(w, r) {
		return
	}
	checks := s.integrationChecks(r.Context())
	ok := true
	for _, c := range checks {
		if c.Configured != nil && !*c.Configured {
			continue
		}
		if !c.OK {
			ok = false
		}
	}
	code := http.StatusOK
	if !ok {
		code = http.StatusServiceUnavailable
	}
	writeJSON(w, code, statusHealth{
		OK: ok, Build: BuildSHA, CheckedAt: time.Now().UTC().Format(time.RFC3339), Checks: checks,
	})
}

func (s *Server) integrationChecks(ctx context.Context) map[string]statusComponent {
	type job struct {
		key string
		fn  func(context.Context) statusComponent
	}
	jobs := []job{
		{"openrouter", s.checkOpenRouter},
		{"kie", s.checkKie},
		{"yookassa", s.checkYooKassa},
		{"stripe", s.checkStripe},
		{"unitpay", s.checkUnitPay},
		{"smtp", s.checkSMTP},
	}
	out := map[string]statusComponent{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, j := range jobs {
		j := j
		wg.Add(1)
		go func() {
			defer wg.Done()
			c := j.fn(ctx)
			mu.Lock()
			out[j.key] = c
			mu.Unlock()
		}()
	}
	wg.Wait()
	return out
}

func (s *Server) checkOpenRouter(ctx context.Context) statusComponent {
	if s.Config.OpenRouterAPIKey == "" {
		return notConfigured("OpenRouter")
	}
	return probeHTTP(ctx, "https://openrouter.ai/api/v1/key", map[string]string{
		"Authorization": "Bearer " + s.Config.OpenRouterAPIKey,
	}, "OpenRouter")
}

func (s *Server) checkKie(ctx context.Context) statusComponent {
	if s.Config.KieAPIKey == "" {
		return notConfigured("Kie.ai")
	}
	return probeHTTP(ctx, "https://api.kie.ai/api/v1/chat/credit", map[string]string{
		"Authorization": "Bearer " + s.Config.KieAPIKey,
	}, "Kie.ai")
}

func (s *Server) checkYooKassa(ctx context.Context) statusComponent {
	if s.Config.YooKassaShopID == "" || s.Config.YooKassaSecretKey == "" {
		return notConfigured("ЮKassa")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.yookassa.ru/v3/me", nil)
	if err != nil {
		return statusComponent{OK: false, Name: "ЮKassa", Error: err.Error()}
	}
	req.SetBasicAuth(s.Config.YooKassaShopID, s.Config.YooKassaSecretKey)
	return doProbe(req, "ЮKassa")
}

func (s *Server) checkStripe(ctx context.Context) statusComponent {
	if s.Config.StripeSecretKey == "" {
		return notConfigured("Stripe")
	}
	return probeHTTP(ctx, "https://api.stripe.com/v1/balance", map[string]string{
		"Authorization": "Bearer " + s.Config.StripeSecretKey,
	}, "Stripe")
}

func (s *Server) checkUnitPay(ctx context.Context) statusComponent {
	if s.Config.UnitPayProjectID == "" || s.Config.UnitPaySecretKey == "" {
		return notConfigured("UnitPay")
	}
	// UnitPay не даёт безопасной «дешёвой» ручки статуса, поэтому проверяем
	// доступность API и наличие ключей. Полный платёж на проде не создаём.
	start := time.Now()
	d := net.Dialer{Timeout: 6 * time.Second}
	conn, err := d.DialContext(ctx, "tcp", "api.unitpay.ru:443")
	if err != nil {
		return statusComponent{OK: false, Name: "UnitPay", LatencyMS: time.Since(start).Milliseconds(), Error: err.Error()}
	}
	_ = conn.Close()
	return statusComponent{OK: true, Name: "UnitPay", LatencyMS: time.Since(start).Milliseconds()}
}

func (s *Server) checkSMTP(ctx context.Context) statusComponent {
	if s.Config.SMTPHost == "" {
		return notConfigured("SMTP")
	}
	start := time.Now()
	d := net.Dialer{Timeout: 6 * time.Second}
	conn, err := d.DialContext(ctx, "tcp", net.JoinHostPort(s.Config.SMTPHost, s.Config.SMTPPort))
	if err != nil {
		return statusComponent{OK: false, Name: "SMTP / письма", LatencyMS: time.Since(start).Milliseconds(), Error: err.Error()}
	}
	_ = conn.Close()
	return statusComponent{OK: true, Name: "SMTP / письма", LatencyMS: time.Since(start).Milliseconds()}
}

func notConfigured(name string) statusComponent {
	f := false
	return statusComponent{OK: false, Name: name, Configured: &f, Error: "не настроено"}
}

func probeHTTP(ctx context.Context, url string, headers map[string]string, name string) statusComponent {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return statusComponent{OK: false, Name: name, Error: err.Error()}
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	return doProbe(req, name)
}

func doProbe(req *http.Request, name string) statusComponent {
	start := time.Now()
	client := &http.Client{Timeout: 8 * time.Second}
	var resp *http.Response
	var err error
	// DNS у внешних провайдеров изредка мигает: одна повторная попытка убирает
	// ложные «DNS не разрешается» из статуса.
	for attempt := 0; attempt < 2; attempt++ {
		resp, err = client.Do(req)
		if err == nil {
			break
		}
		if attempt == 0 {
			time.Sleep(500 * time.Millisecond)
		}
	}
	if err != nil {
		return statusComponent{OK: false, Name: name, LatencyMS: time.Since(start).Milliseconds(), Error: err.Error()}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
	c := statusComponent{OK: resp.StatusCode >= 200 && resp.StatusCode < 300,
		Name: name, LatencyMS: time.Since(start).Milliseconds()}
	if !c.OK {
		c.Error = fmt.Sprintf("HTTP %d %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return c
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

package store

import (
	"context"
	"database/sql"
	"time"
)

// FlowPrepaid — предоплаченный партнёрский заказ без привязки к магазину и
// онлайновой оплате: создан партнёрской ручкой (QR-стикеры), оплачен офлайн и
// ждёт анкету. Генерация стартует из /api/orders/{id}/config, как у v2.
const FlowPrepaid = "prepaid"

// CreatePartnerOrder создаёт партнёрский заказ и сразу помечает конверсии
// отправленными: деньги прошли не через онлайн-кассу сайта и не с нашей
// рекламы, отчитываться о них в GA4/VK/Meta/Метрику нельзя — все пути отправки
// смотрят на purchase_tracked_at и server_tracked_at.
func CreatePartnerOrder(ctx context.Context, db *sql.DB, o Order) error {
	if err := CreateOrder(ctx, db, o); err != nil {
		return err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := db.ExecContext(ctx,
		`UPDATE orders SET purchase_tracked_at = ?, server_tracked_at = ? WHERE id = ?`,
		now, now, o.ID)
	return err
}

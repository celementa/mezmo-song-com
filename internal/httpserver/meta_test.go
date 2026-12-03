package httpserver

import "testing"

// Purchase в Meta должен нести выручку, валюту и товар: без value/currency
// рекламный кабинет не видит деньги, без content_ids — подписку отдельно от
// разовой песни.
func TestMetaPurchaseCustomData(t *testing.T) {
	c := conversion{
		Label:    "subscription sub_1 payment pay_1",
		TxID:     "pay_1",
		Value:    500,
		Currency: "RUB",
		ItemID:   "subscription",
		ItemName: "Подписка на песни",
	}
	data := metaPurchaseCustomData(c, "RUB")

	if data["value"] != 500 {
		t.Fatalf("value = %v, ожидалось 500", data["value"])
	}
	if data["currency"] != "RUB" {
		t.Fatalf("currency = %v, ожидалось RUB", data["currency"])
	}
	if data["content_name"] != "Подписка на песни" {
		t.Fatalf("content_name = %v", data["content_name"])
	}
	ids, ok := data["content_ids"].([]string)
	if !ok || len(ids) != 1 || ids[0] != "subscription" {
		t.Fatalf("content_ids = %v, ожидалось [subscription]", data["content_ids"])
	}
	contents, ok := data["contents"].([]map[string]any)
	if !ok || len(contents) != 1 {
		t.Fatalf("contents = %v, ожидался один товар", data["contents"])
	}
	if contents[0]["id"] != "subscription" || contents[0]["item_price"] != 500 || contents[0]["quantity"] != 1 {
		t.Fatalf("contents[0] = %v", contents[0])
	}
	if data["order_id"] != "pay_1" {
		t.Fatalf("order_id = %v, ожидался pay_1", data["order_id"])
	}
}

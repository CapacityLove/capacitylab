package session

import (
	"context"
	"net/http"
	"testing"
)

// Команда потока — запрос того же прогона: заголовки связи берутся у запроса потока, сценарий их не подменяет.
func TestCommandCannotReplaceCorrelationHeaders(t *testing.T) {
	outer, err := http.NewRequest(http.MethodGet, "https://target.test/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	outer.Header.Set("traceparent", "00-run")
	outer.Header.Set("X-CapacityLab-Load-Run-Id", "run_1")
	rs := &streamRunState{st: &state{}, res: &StreamResult{}}
	req, ok := rs.buildSendRequest(context.Background(), outer, "https://target.test", &StreamSend{Method: http.MethodPost, Path: "/say",
		Headers: [][2]string{{"Traceparent", "mine"}, {"tracestate", "mine"}, {"baggage", "mine"}, {"x-capacitylab-load-run-id", "mine"}, {"x-own", "kept"}}})
	if !ok {
		t.Fatal("the command was refused")
	}
	for name, want := range map[string]string{"traceparent": "00-run", "x-capacitylab-load-run-id": "run_1", "tracestate": "", "baggage": "", "x-own": "kept"} {
		if got := req.Header.Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
}

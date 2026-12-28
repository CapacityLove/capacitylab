package summary

import (
	"fmt"
	"math"
	"strings"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/media"
)

// Ряды снимка (live-series): счёт по операциям рядов, p95 последних секунд и транзакции, сходящиеся со сводкой.
func TestLiveSeries(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "s", Duration: 20 * time.Second, TargetRPS: 10}},
		Steps:     []Step{{Name: "search"}, {Name: "skip"}, {Name: "cart"}},
		Workflows: []string{"browse", "bad id", "buy"}, SeriesSteps: []int{0, 2}})
	for sec := range 10 {
		ms := 100
		if sec >= 5 {
			ms = 300
		}
		c.Record(Request{Step: 0, At: time.Duration(sec)*time.Second + 10*time.Millisecond, Actual: time.Duration(ms) * time.Millisecond})
		c.Record(Request{Step: 1, At: time.Duration(sec) * time.Second, Actual: time.Second})
		c.Record(Request{Step: 2, At: time.Duration(sec) * time.Second, Actual: 50 * time.Millisecond, Failed: sec == 3})
		c.RecordWorkflow("browse", 0, 400*time.Millisecond)
	}
	c.RecordWorkflow("buy", 0, time.Second)
	c.RecordWorkflow("bad id", 0, time.Second)
	live := c.Live(10, 5)
	if live.TransactionsTotal != 12 || len(live.Transactions) != 2 || live.Transactions[0] != (LiveTransaction{"browse", 10}) ||
		live.Transactions[1] != (LiveTransaction{"buy", 1}) {
		t.Fatalf("transactions %d %+v", live.TransactionsTotal, live.Transactions)
	}
	if len(live.Operations) != 2 || live.Operations[0].Operation != "search" || live.Operations[1].Operation != "cart" {
		t.Fatalf("operations %+v", live.Operations)
	}
	search, cart := live.Operations[0], live.Operations[1]
	// Последние 5 секунд — после деградации: 300 ms; с начала нагрузки — половина по 100 ms.
	if search.Sent != 10 || search.Failed != 0 || search.RecentP95Ms < 290 || search.RecentP95Ms > 310 ||
		search.P50Ms > 110 || search.MaxMs != 300 {
		t.Fatalf("search %+v", search)
	}
	if cart.Sent != 10 || cart.Failed != 1 {
		t.Fatalf("cart %+v", cart)
	}
	// Окно без ответов — 0.
	if got := c.Live(40, 5).Operations[0].RecentP95Ms; got != 0 {
		t.Fatalf("empty window p95 %v", got)
	}
	// Сумма транзакций снимка в конце равна workflows[].iterations сводки.
	s := c.build(nil, 20*time.Second, DefaultScales)
	byID := map[string]int64{}
	for _, w := range s.Workflows {
		byID[w.Workflow] = w.Iterations
	}
	for _, tx := range live.Transactions {
		if byID[tx.Workflow] != tx.Iterations {
			t.Fatalf("%s: snapshot %d, summary %d", tx.Workflow, tx.Iterations, byID[tx.Workflow])
		}
	}
}

// Ответ старше кольца не портит недавние гистограммы.
func TestLiveSeriesLateAnswer(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "s", Duration: time.Minute}}, Steps: []Step{{Name: "a"}}, SeriesSteps: []int{0}})
	c.Record(Request{At: 20 * time.Second, Actual: 100 * time.Millisecond})
	c.Record(Request{At: 4 * time.Second, Actual: 5 * time.Second}) // тот же слот кольца, но старше
	op := c.Live(21, 5).Operations[0]
	if op.Sent != 2 || op.RecentP95Ms > 110 {
		t.Fatalf("%+v", op)
	}
}

// wideCollector — прогон seconds секунд: ops операций, каждая отвечает раз в секунду за ms(op, sec), wfs транзакций.
func wideCollector(seconds, ops, wfs int, ms func(op, sec int) float64) *Collector {
	cfg := Config{Stages: []Stage{{ID: "s", Duration: time.Duration(seconds) * time.Second, TargetRPS: float64(ops)}}}
	for i := range ops {
		cfg.Steps = append(cfg.Steps, Step{Name: fmt.Sprintf("operation_%02d_%s", i, strings.Repeat("x", 100)), Method: "GET", Path: "/p"})
		cfg.SeriesSteps = append(cfg.SeriesSteps, i)
	}
	for i := range wfs {
		cfg.Workflows = append(cfg.Workflows, fmt.Sprintf("workflow_%02d_%s", i, strings.Repeat("y", 100)))
	}
	c := New(cfg)
	for sec := range seconds {
		at := time.Duration(sec)*time.Second + 100*time.Millisecond
		for op := range ops {
			c.Record(Request{Step: op, At: at, Actual: time.Duration(ms(op, sec) * float64(time.Millisecond)), Failed: sec%97 == 0})
		}
		for w := range wfs {
			c.RecordWorkflow(cfg.Workflows[w], at+time.Duration(w)*300*time.Millisecond, time.Second)
		}
	}
	return c
}

// Scenario: An operation degrades in the middle of a run.
func TestSeriesOperationDegradesInTheMiddle(t *testing.T) {
	c := wideCollector(240, 3, 1, func(op, sec int) float64 {
		if op == 1 && sec >= 100 {
			return 310
		}
		return 120
	})
	s, _, err := c.Build(nil, 240*time.Second)
	if err != nil || s.TimelineSeries == nil || len(s.TimelineSeries.Operations) != 3 {
		t.Fatalf("%v %+v", err, s.TimelineSeries)
	}
	for _, p := range s.Timeline {
		want := 120.0
		if p.TS >= 100 {
			want = 310
		}
		if math.Abs(p.OpP95Ms[1]-want) > want*0.05 || math.Abs(p.OpP95Ms[0]-120) > 6 || math.Abs(p.OpP95Ms[2]-120) > 6 {
			t.Fatalf("point %v: %v", p.TS, p.OpP95Ms)
		}
	}
}

// Scenario: A point between two blocks.
func TestSeriesPointBetweenTwoBlocks(t *testing.T) {
	c := wideCollector(8200, 1, 0, func(int, int) float64 { return 50 })
	if c.ser.blockLen != 16 || len(c.ser.blocks[0]) > maxBlocks {
		t.Fatalf("block %d s, %d blocks", c.ser.blockLen, len(c.ser.blocks[0]))
	}
	s, _, err := c.Build(nil, 8200*time.Second)
	if err != nil || s.Timeline[0].Seconds != 28 {
		t.Fatalf("%v, point %v s", err, s.Timeline[0].Seconds)
	}
	for _, p := range s.Timeline {
		if p.OpP95Ms[0] <= 0 {
			t.Fatalf("point %v without p95", p.TS)
		}
	}
}

// Scenario: Iterations add up.
func TestSeriesIterationsAddUp(t *testing.T) {
	c := wideCollector(700, 4, 3, func(op, sec int) float64 { return float64(10 + op + sec%7) })
	c.RecordWorkflow(c.cfg.Workflows[0], 2000*time.Second, time.Second) // завершилась после последней секунды с запросами
	s, _, err := c.Build(nil, 700*time.Second)
	if err != nil || s.TimelineSeries == nil {
		t.Fatal(err)
	}
	tx := make([]int64, 3)
	sent := make([]int64, 4)
	var total int64
	for _, p := range s.Timeline {
		total += *p.TxTotal
		for k, v := range p.Tx {
			tx[k] += v
		}
		for k, v := range p.OpSent {
			sent[k] += v
		}
	}
	iterations := map[string]int64{}
	var all int64
	for _, w := range s.Workflows {
		iterations[w.Workflow] = w.Iterations
		all += w.Iterations
	}
	for k, id := range s.TimelineSeries.Workflows {
		if tx[k] != iterations[id] {
			t.Fatalf("%s: tx %d, iterations %d", id, tx[k], iterations[id])
		}
	}
	if total != all {
		t.Fatalf("tx_total %d, iterations %d", total, all)
	}
	requests := map[string]int64{}
	for _, o := range s.Operations {
		requests[o.Operation] = o.Requests
	}
	for k, name := range s.TimelineSeries.Operations {
		if sent[k] != requests[name] {
			t.Fatalf("%s: op_sent %d, requests %d", name, sent[k], requests[name])
		}
	}
}

// Scenario: A long soak with a wide scenario.
func TestSeriesLongSoakFits(t *testing.T) {
	c := wideCollector(3*3600, 16, 8, func(op, sec int) float64 { return float64(5+op*13) + float64(sec%300)*1.7 })
	s, b, err := c.Build(nil, 3*time.Hour)
	if err != nil || len(b) > MaxBytes {
		t.Fatalf("%v, %d bytes", err, len(b))
	}
	t.Logf("3 h, 16 operations, 8 workflows: %d bytes, series %v", len(b), s.TimelineSeries != nil)
	if s.TimelineSeries == nil || len(s.TimelineSeries.Operations) != 16 || len(s.TimelineSeries.Workflows) != 8 {
		t.Fatalf("series %+v", s.TimelineSeries)
	}
	// Память блоков: не больше maxBlocks гистограмм на операцию.
	for k, bl := range c.ser.blocks {
		if len(bl) > maxBlocks {
			t.Fatalf("operation %d: %d blocks", k, len(bl))
		}
	}
}

// Первый шаг лестницы размера убирает ряды.
func TestLadderDropsSeriesFirst(t *testing.T) {
	next, ok := DefaultScales.ladder()
	if !ok || !next.NoSeries || next.StepStage != DefaultScales.StepStage || next.Exemplars != DefaultScales.Exemplars {
		t.Fatalf("%+v", next)
	}
	c := wideCollector(60, 2, 1, func(int, int) float64 { return 10 })
	if s := c.build(nil, time.Minute, next); s.TimelineSeries != nil || s.Timeline[0].OpSent != nil {
		t.Fatalf("%+v", s.TimelineSeries)
	}
}

// Причины провалов операций и медиа в снимке (live-failures): по ходу, а не только в сводке.
func TestLiveFailures(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "s", Duration: time.Minute}}, Steps: []Step{{Name: "play"}}, SeriesSteps: []int{0}})
	for i, r := range []string{"media", "media", "media", "", "", "x1", "x2", "x3"} {
		c.Record(Request{At: time.Duration(i) * time.Second, Actual: time.Millisecond, Failed: true, Reason: r, Status: 503})
	}
	for range 3 {
		c.RecordMedia(0, &media.Result{Fail: media.FailToken, FirstMs: -1})
	}
	live := c.Live(10, 5)
	if all := live.Operations[0].Reasons; len(all) != 5 {
		t.Fatalf("reasons %v", all)
	}
	got := CapReasons(live.Operations[0].Reasons)
	if len(got) != LiveReasons || got["media"] != 3 || got["503"] != 2 || got["other"] != 2 {
		t.Fatalf("reasons %v", got)
	}
	if len(live.MediaFailed) != 1 || live.MediaFailed["token"] != 3 {
		t.Fatalf("media %v", live.MediaFailed)
	}
}

// Видео соседей — отдельной video сводки; loss и packets — по аудио.
func TestMediaVideoApart(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "s", Duration: time.Minute}}, Steps: []Step{{Name: "play"}}})
	c.RecordMedia(0, &media.Result{Connected: true, Seconds: 10, Packets: 100, VideoPackets: 900, VideoLost: 100, VideoBytesIn: 1_250_000, BytesIn: 1_300_000})
	c.RecordMedia(0, &media.Result{Connected: true, Seconds: 10, Packets: 100})
	var s Summary
	c.buildMedia(&s)
	if s.Media == nil || s.Media.Loss != 0 || s.Media.Packets != 200 || s.Media.Video == nil ||
		*s.Media.Video != (MediaVideo{Packets: 900, Loss: 0.1, InKbps: 500}) {
		t.Fatalf("%+v %+v", s.Media, s.Media.Video)
	}
}

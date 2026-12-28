package summary

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"math/rand"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/dispatch"
	"capacitylab.dev/engine/internal/histogram"
	"capacitylab.dev/engine/internal/httpc"
	"capacitylab.dev/engine/internal/session"
)

var update = flag.Bool("update", false, "переписать testdata/summary2-sample.json")

// sample — небольшой детерминированный прогон: 3 ступени, 3 шага, ошибки, самоконтроль, остановка по SLO.
// Образец декодирует настоящая схема TS (cli/test/engine-summary.test.ts).
func sample(t *testing.T) []byte {
	stages := []Stage{
		{ID: "s1", Start: 0, Duration: 20 * time.Second, StartRPS: 10, TargetRPS: 10},
		{ID: "s2", Start: 20 * time.Second, Duration: 20 * time.Second, StartRPS: 20, TargetRPS: 20},
		{ID: "s3", Start: 40 * time.Second, Duration: 20 * time.Second, StartRPS: 40, TargetRPS: 40},
	}
	steps := []Step{{"login", "POST", "/login"}, {"list", "GET", "/items"}, {"buy", "POST", "/orders"}}
	c := New(Config{Stages: stages, Steps: steps, Workflows: []string{"checkout", "browse"}, Capabilities: []string{"arrivals.open", "stopConditions"}, Stop: &StopConditions{
		WindowSeconds: 10, Conditions: []StopCondition{{Label: "p95<300ms", Bounds: []Bound{{Metric: MetricLatency, Percentile: 95, MaxMs: 300}}}},
	}})
	rng := rand.New(rand.NewSource(1))
	stats := make([]dispatch.StageStats, len(stages))
	for si, st := range stages {
		stats[si].ID = st.ID
		n := int(st.StartRPS * st.Duration.Seconds())
		for k := 0; k < n; k++ {
			at := st.Start + time.Duration(k)*st.Duration/time.Duration(n)
			delay := time.Duration(200+rng.Intn(800)) * time.Microsecond
			stats[si].Planned++
			stats[si].Sent++
			stats[si].DispatchDelay.Record(histogram.Micros(delay))
			c.RecordTick(at, delay, 0, int64(5+si*3))
			var iteration time.Duration
			for j := range steps {
				// Ступень s3 медленнее: на ней и срабатывает SLO.
				lat := time.Duration(math.Exp(rng.NormFloat64()*0.5)*float64(30+si*si*60)) * time.Millisecond
				r := Request{
					Stage: si, Step: j, Workflow: "checkout", At: at + time.Duration(j)*lat,
					Intended: lat + delay, Actual: lat, Status: 200, Sampled: k%4 != 0,
					Timing: httpc.Timing{TTFB: lat * 9 / 10, Download: lat / 10},
				}
				if k == 0 {
					r.Timing.DNS, r.Timing.Connect, r.Timing.TLS = time.Millisecond, 2*time.Millisecond, 5*time.Millisecond
				}
				rng.Read(r.TraceID[:])
				if rng.Intn(50) == 0 {
					r.Status, r.Failed = 503, true
				}
				c.Record(r)
				iteration += lat
			}
			c.RecordIteration(si)
			c.RecordWorkflow("checkout", 0, iteration+50*time.Millisecond)
		}
	}
	for s := 0; s < 60; s++ {
		self := SelfSample{SchedP99Ms: 0.4, CPUPct: 12.5, RSSMB: 48}
		if s == 45 {
			self.SchedP99Ms = 22 // одна недостоверная секунда
		}
		c.RecordSecond(s, self, 0)
	}
	_, b, err := c.Build(stats, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, b, "", " "); err != nil {
		t.Fatal(err)
	}
	return append(pretty.Bytes(), '\n')
}

func TestSampleFixture(t *testing.T) {
	got := sample(t)
	const path = "testdata/summary2-sample.json"
	if *update {
		if err := os.MkdirAll("testdata", 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (go test -run TestSampleFixture -update)", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatal("сводка разошлась с testdata/summary2-sample.json: go test -run TestSampleFixture -update")
	}
	var s Summary
	if err := json.Unmarshal(got, &s); err != nil {
		t.Fatal(err)
	}
	if s.SloStop == nil || s.SloStop.StageID != "s3" {
		t.Fatalf("slo_stop = %+v, нужна ступень s3", s.SloStop)
	}
	if s.Generator == nil || s.Generator.InvalidSeconds != 1 || s.Stages[2].InvalidSeconds != 1 || s.Stages[2].Seconds != 20 {
		t.Fatalf("самоконтроль: %+v, ступень s3: %d/%d", s.Generator, s.Stages[2].InvalidSeconds, s.Stages[2].Seconds)
	}
	// 1 из 20 секунд — 5%, не больше 5%: ступень достоверна.
	if s.Stages[2].Unreliable {
		t.Fatal("ступень s3 не должна быть недостоверной")
	}
	if len(s.Timeline) < 60 || len(s.Timeline) > maxTimeline || len(s.Exemplars) == 0 || len(s.Exemplars) > maxExemplars {
		t.Fatalf("таймлайн %d, примеров %d", len(s.Timeline), len(s.Exemplars))
	}
	if s.Stages[0].Steps[0].IntendedHist == nil || s.Stages[0].Steps[1].IntendedHist != nil {
		t.Fatal("intended внутри ступени — только у первого шага")
	}
	// browse без итераций в `workflows` не попадает, как у харнесса.
	if len(s.Workflows) != 1 || s.Workflows[0].Workflow != "checkout" || s.Workflows[0].Iterations != *s.BusinessOperations {
		t.Fatalf("workflows = %+v", s.Workflows)
	}
}

// TestWorkflows — блок `workflows`: порядок плана, только с итерациями, фоновые и id вне плана не учитываются,
// id, который харнесс не делает подметрикой, опускается, повтор id — одна строка, не больше 64 строк.
func TestWorkflows(t *testing.T) {
	ids := []string{"b", "a", "idle", "bad id", "a"}
	for i := 0; i < 70; i++ {
		ids = append(ids, "w"+strconv.Itoa(i))
	}
	c := New(Config{Stages: []Stage{{ID: "s", Duration: time.Minute}}, Steps: []Step{{"x", "GET", "/"}}, Workflows: ids})
	for i := 1; i <= 100; i++ {
		c.RecordWorkflow("a", 0, time.Duration(i)*time.Millisecond)
	}
	c.RecordWorkflow("b", 0, 2*time.Second)
	c.RecordWorkflow("bad id", 0, time.Second)
	c.RecordWorkflow("background", 0, time.Second) // фоновый: его нет в Config.Workflows
	for i := 0; i < 70; i++ {
		c.RecordWorkflow("w"+strconv.Itoa(i), 0, time.Millisecond)
	}
	s, _, err := c.Build(nil, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if len(s.Workflows) != maxWorkflowRows || s.Workflows[0].Workflow != "b" || s.Workflows[1].Workflow != "a" || s.Workflows[2].Workflow != "w0" {
		t.Fatalf("строк %d, первые %+v", len(s.Workflows), s.Workflows[:3])
	}
	a := s.Workflows[1]
	if a.Iterations != 100 || math.Abs(a.DurationMs.Med-50) > 1 || math.Abs(a.DurationMs.P95-95) > 1.5 || math.Abs(a.DurationMs.P99-99) > 1.5 {
		t.Fatalf("a = %+v", a)
	}
	if b := s.Workflows[0]; b.Iterations != 1 || math.Abs(b.DurationMs.P99-2000) > 20 {
		t.Fatalf("b = %+v", b)
	}
	// Повторная сборка (лестница размера) даёт тот же блок.
	again, _, _ := c.Build(nil, time.Minute)
	same := len(again.Workflows) == len(s.Workflows) && again.Workflows[1].Workflow == a.Workflow &&
		again.Workflows[1].Iterations == a.Iterations && again.Workflows[1].DurationMs == a.DurationMs
	if !same {
		t.Fatal("повторная сборка изменила workflows")
	}
}

func TestStageUnreliable(t *testing.T) {
	cases := []struct {
		seconds, invalid, planned, unsent int64
		want                              bool
	}{
		{100, 5, 1000, 10, false}, // ровно 5% секунд и 1% плана
		{100, 6, 1000, 0, true},
		{100, 0, 1000, 11, true},
		{0, 0, 0, 0, false},
	}
	for _, c := range cases {
		if got := StageUnreliable(c.seconds, c.invalid, c.planned, c.unsent); got != c.want {
			t.Errorf("%+v: %v", c, got)
		}
	}
}

func TestDeltaP99(t *testing.T) {
	buckets := []float64{0, 0.001, 0.01, math.Inf(1)}
	if got := deltaP99([]uint64{100, 10, 1}, []uint64{50, 10, 0}, buckets); got != 0.01 {
		t.Fatalf("p99 = %v", got)
	}
	if got := deltaP99([]uint64{1000, 5, 0}, []uint64{0, 0, 0}, buckets); got != 0.001 {
		t.Fatalf("p99 = %v", got)
	}
	s := NewSampler()
	if got := s.Sample(); got.CPUPct < 0 {
		t.Fatalf("%+v", got)
	}
}

func TestEncodeDownscaleAndClamp(t *testing.T) {
	var h histogram.Histogram
	for _, v := range []float64{0.1, 1, 1000, 1e13, 0} {
		h.Record(v)
	}
	for _, scale := range []int{7, 4, 0} {
		e := encode(&h, scale)
		var total uint64
		for _, n := range e.Counts {
			total += n
		}
		if total+e.Zero != h.Count || e.Zero != 1 {
			t.Fatalf("scale %d: потеряны счётчики", scale)
		}
		if e.Offset < -(1<<scale) || int(e.Offset)+len(e.Counts) > 40<<scale {
			t.Fatalf("scale %d: корзины за пределами схемы: %d+%d", scale, e.Offset, len(e.Counts))
		}
	}
}

func TestSloWindowFromStageStart(t *testing.T) {
	// Ступень начинается на 7-й секунде: первое окно 7..12 s, а не 5..10 s от начала прогона.
	stages := []Stage{{ID: "a", Duration: 7 * time.Second}, {ID: "b", Start: 7 * time.Second, Duration: 20 * time.Second}}
	c := New(Config{Stages: stages, Steps: []Step{{Name: "x"}}, Stop: &StopConditions{
		WindowSeconds: 5, Conditions: []StopCondition{{Label: "errors", ErrorRatio: 0.5}},
	}})
	// Секунды 7..11 — успех, 12 — одна ошибка из одного: окно 7..12 чистое, окно 12..17 нарушено.
	for s := 7; s < 12; s++ {
		c.Record(Request{Stage: 1, At: time.Duration(s) * time.Second, Actual: time.Millisecond, Status: 200})
	}
	c.RecordSecond(11, SelfSample{}, 0)
	if c.SloStop() != nil {
		t.Fatal("окно 7..12 s без ошибок")
	}
	c.Record(Request{Stage: 1, At: 12 * time.Second, Actual: time.Millisecond, Failed: true})
	c.RecordSecond(16, SelfSample{}, 0)
	if st := c.SloStop(); st == nil || st.StageID != "b" {
		t.Fatalf("нужна остановка на ступени b: %+v", st)
	}
}

// Худший случай размера: 8 шагов × 14 ступеней × 3 часа, широкое распределение, много ошибок.
func TestWorstCaseFitsSize(t *testing.T) {
	if testing.Short() {
		t.Skip()
	}
	const nStages, nSteps = 14, 8
	stages := make([]Stage, nStages)
	stageDur := 3 * time.Hour / nStages
	for i := range stages {
		stages[i] = Stage{ID: "stage-" + string(rune('a'+i)), Start: time.Duration(i) * stageDur, Duration: stageDur, StartRPS: 100, TargetRPS: 100}
	}
	steps := make([]Step, nSteps)
	for i := range steps {
		steps[i] = Step{Name: "step-" + string(rune('a'+i)), Method: "GET", Path: "/api/v1/resource"}
	}
	// 50 workflow (RUN_LIMITS.workflows.ceiling) с id предельной длины.
	workflows := make([]string, 50)
	for i := range workflows {
		workflows[i] = strings.Repeat("w", 117) + strconv.Itoa(100+i)
	}
	c := New(Config{Stages: stages, Steps: steps, Workflows: workflows})
	for _, w := range workflows {
		c.RecordWorkflow(w, 0, time.Second)
	}
	rng := rand.New(rand.NewSource(2))
	for i := 0; i < 400_000; i++ {
		at := time.Duration(rng.Int63n(int64(3 * time.Hour)))
		// Равномерно по логарифму от 1 ms до 60 s.
		lat := time.Duration(math.Exp(math.Log(1e6) + rng.Float64()*math.Log(6e4)))
		r := Request{Stage: stageAt(stages, at), Step: rng.Intn(nSteps), At: at, Intended: lat, Actual: lat, Status: 200}
		if rng.Intn(10) == 0 {
			r.Status, r.Failed = 500+rng.Intn(20), true
		}
		c.Record(r)
		c.RecordTick(at, time.Millisecond, time.Millisecond, 10)
	}
	for s := 0; s < 3*3600; s++ {
		c.RecordSecond(s, SelfSample{SchedP99Ms: 1, CPUPct: 30, RSSMB: 100}, 0)
	}
	s, b, err := c.Build(make([]dispatch.StageStats, nStages), 3*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if len(s.Workflows) != 50 || len(b) > MaxBytes || len(s.Timeline) > maxTimeline || len(s.Exemplars) > maxExemplars || len(s.Statuses) > maxStatuses {
		t.Fatalf("размер %d, таймлайн %d, примеров %d, статусов %d", len(b), len(s.Timeline), len(s.Exemplars), len(s.Statuses))
	}
	t.Logf("худший случай: %d байт, scale ступени %d, шага в ступени %d", len(b), s.Stages[0].LatencyHist.Scale, s.Stages[0].Steps[0].LatencyHist.Scale)
}

func TestSloStragglerCountsInItsWindow(t *testing.T) {
	stages := []Stage{{ID: "a", Duration: 60 * time.Second}}
	c := New(Config{Stages: stages, Steps: []Step{{Name: "x"}}, RequestTimeout: 10 * time.Second, Stop: &StopConditions{
		WindowSeconds: 10, Conditions: []StopCondition{{Label: "p50<100ms", Bounds: []Bound{{Metric: MetricLatency, Percentile: 50, MaxMs: 100}}}},
	}})
	fast := func(at time.Duration) Request {
		return Request{At: at, Actual: time.Millisecond, Status: 200, Sent: true}
	}
	send := func(at time.Duration) { c.slo.sent(0, at, "x", "", 1) }
	// Окно 0..10: один быстрый ответ; окно 10..20: два быстрых.
	for _, at := range []time.Duration{time.Second, 11 * time.Second, 12 * time.Second} {
		send(at)
		c.Record(fast(at))
	}
	// Медленные запросы окна 0..10, отправленные на 9-й секунде, приходят на 15-й — после ответов окна 10..20.
	for i := 0; i < 3; i++ {
		send(9 * time.Second)
	}
	c.RecordSecond(13, SelfSample{}, 0)
	if c.SloStop() != nil {
		t.Fatal("окно 0..10 проверено, пока его запросы без ответа")
	}
	for i := 0; i < 3; i++ {
		c.Record(Request{At: 9 * time.Second, Actual: 6 * time.Second, Status: 200, Sent: true})
	}
	// Окно 10..20 не сброшено опоздавшими: два его ответа там и остались.
	if w := c.slo.open[winKey{0, 1}]; w == nil || w[0].requests != 2 {
		t.Fatalf("окно 10..20: %+v", w)
	}
	// Все ответы окна 0..10 пришли: оно проверяется сразу, не дожидаясь конца + таймаута (20 s).
	c.RecordSecond(14, SelfSample{}, 0)
	if st := c.SloStop(); st == nil || len(st.Breached) != 1 {
		t.Fatalf("медленные ответы окна 0..10 потеряны: %+v", st)
	}
}

// Запрос без ответа держит окно не дольше таймаута запроса после его конца; окна проверяются по порядку: следующее,
// уже полное, ждёт предыдущее.
func TestSloWindowWaitsAtMostRequestTimeout(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "a", Duration: 60 * time.Second}}, Steps: []Step{{Name: "x"}}, RequestTimeout: 10 * time.Second,
		Stop: &StopConditions{WindowSeconds: 10, Conditions: []StopCondition{{Label: "p50", Bounds: []Bound{{Metric: MetricLatency, Percentile: 50, MaxMs: 100}}}}}})
	c.slo.sent(0, 5*time.Second, "x", "", 1) // без ответа
	c.slo.sent(0, 12*time.Second, "x", "", 1)
	c.Record(Request{At: 12 * time.Second, Actual: time.Second, Status: 200, Sent: true})
	c.RecordSecond(18, SelfSample{}, 0)
	if c.SloStop() != nil {
		t.Fatal("окно 10..20 проверено раньше окна 0..10")
	}
	c.RecordSecond(19, SelfSample{}, 0) // 20 s: конец окна 0..10 + таймаут и конец полного окна 10..20
	if st := c.SloStop(); st == nil || st.Breached[0] != "p50: p50 1000 ms > 100 ms" {
		t.Fatalf("окно 10..20: %+v", st)
	}
}

// Сессия WebSocket, учтённая по концу в том же окне, не заменяет недошедший ответ обычного запроса: окно ждёт его.
func TestSloSessionDoesNotMaskPendingRequest(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "a", Duration: 60 * time.Second}}, Steps: []Step{{Name: "x"}}, RequestTimeout: 10 * time.Second,
		Stop: &StopConditions{WindowSeconds: 10, Conditions: []StopCondition{{Label: "p95", Bounds: []Bound{{Metric: MetricLatency, Percentile: 95, MaxMs: 100}}}}}})
	c.slo.sent(0, 2*time.Second, "x", "", 1) // обычный запрос, ответ ещё в пути
	c.Record(Request{At: 8 * time.Second, Actual: time.Millisecond, Status: 101, WS: &session.WSResult{}})
	c.RecordSecond(10, SelfSample{}, 0)
	if c.SloStop() != nil {
		t.Fatal("окно проверено без ответа обычного запроса")
	}
	c.Record(Request{At: 2 * time.Second, Actual: 9 * time.Second, Status: 200, Sent: true})
	c.RecordSecond(11, SelfSample{}, 0)
	if st := c.SloStop(); st == nil {
		t.Fatal("медленный ответ окна потерян")
	}
}

// Запрос, отмеченный RecordSent после закрытия окон секунды, попадает в окно не раньше этой секунды.
func TestSloSentAfterCloseLandsInOpenWindow(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "a", Duration: 60 * time.Second}}, Steps: []Step{{Name: "x"}},
		Stop: &StopConditions{WindowSeconds: 10, Conditions: []StopCondition{{Label: "p50", Bounds: []Bound{{Metric: MetricLatency, Percentile: 50, MaxMs: 100}}}}}})
	start := time.Now().Add(-10 * time.Second)
	c.slo.sent(0, time.Second, "x", "", 1)
	c.Record(Request{At: time.Second, Actual: time.Millisecond, Status: 200, Sent: true})
	c.RecordSecond(9, SelfSample{}, 0) // окно 0..10 полное и кончилось к 10 s: проверено
	if !c.slo.checked[winKey{0, 0}] {
		t.Fatal("окно 0..10 не проверено")
	}
	at := c.RecordSent(0, start, 0, "").Sub(start)
	if at < 10*time.Second || c.slo.open[winKey{0, 1}] == nil || c.slo.open[winKey{0, 1}][0].sent != 1 {
		t.Fatalf("отправка в %v, окна %+v", at, c.slo.open)
	}
}

// Разгон прогона со ступенью нужной длины окна не судят.
func TestSloSkipsHoldRamp(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "ramp", Duration: 10 * time.Second}}, Steps: []Step{{Name: "x"}},
		Stop: &StopConditions{WindowSeconds: 10, Conditions: []StopCondition{{Label: "p50", Bounds: []Bound{{Metric: MetricLatency, Percentile: 50, MaxMs: 100}}}}}})
	c.SetHoldRamp(0)
	c.slo.sent(0, time.Second, "x", "", 1)
	c.Record(Request{At: time.Second, Actual: time.Second, Status: 200, Sent: true})
	if _, _, err := c.Build(nil, 10*time.Second); err != nil || c.SloStop() != nil {
		t.Fatalf("err %v, slo stop %+v", err, c.SloStop())
	}
}

func TestTailSecondsNotChargedToLastStage(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "a", Duration: 10 * time.Second}}, Steps: []Step{{Name: "x"}}})
	for s := 0; s < 15; s++ {
		c.RecordSecond(s, SelfSample{SchedP99Ms: 20}, 0)
	}
	got, late := c.stageInvalid()
	if got[0] != [2]int64{10, 10} || late[0] != 20 {
		t.Fatalf("секунды ступени: %v, опоздание %v ms, хвост 10..15 s засчитан", got[0], late[0])
	}
}

func TestLadderReducesListsWhenScalesBottomOut(t *testing.T) {
	const nStages, nSteps = 64, 24
	stages := make([]Stage, nStages)
	for i := range stages {
		stages[i] = Stage{ID: strings.Repeat("s", 60) + strconv.Itoa(i), Start: time.Duration(i) * time.Second, Duration: time.Second}
	}
	steps := make([]Step, nSteps)
	for i := range steps {
		steps[i] = Step{Name: strings.Repeat("n", 116) + strconv.Itoa(i), Method: "GET", Path: "/" + strings.Repeat("p", 200)}
	}
	c := New(Config{Stages: stages, Steps: steps})
	rng := rand.New(rand.NewSource(3))
	for si := range stages {
		for j := range steps {
			for k := 0; k < 3; k++ {
				lat := time.Duration(math.Exp(math.Log(1e6) + rng.Float64()*math.Log(6e4)))
				c.Record(Request{Stage: si, Step: j, At: stages[si].Start, Intended: lat, Actual: lat, Status: 500 + k,
					Failed: true, Reason: "r" + strconv.Itoa(rng.Intn(1000))})
			}
		}
	}
	s, b, err := c.Build(nil, nStages*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if len(b) > MaxBytes || len(s.Exemplars) >= maxExemplars {
		t.Fatalf("размер %d, примеров %d: лестница не сократила примеры", len(b), len(s.Exemplars))
	}
	t.Logf("64 × 24: %d байт, примеров %d", len(b), len(s.Exemplars))
}

func TestDeltaP99NoUnderflow(t *testing.T) {
	buckets := []float64{0, 0.001, 0.01}
	// Счётчик меньше прежнего и разные длины: без переполнения uint64.
	if got := deltaP99([]uint64{5, 0, 7}, []uint64{10, 3}, buckets); got != 0.01 {
		t.Fatalf("p99 = %v", got)
	}
}

// invalidOver — недостоверных секунд из n: 22 тика в секунду по 1 ms, кроме поздних (секунда → опоздания).
func invalidOver(n int, late map[int][]time.Duration) int64 {
	c := New(Config{Stages: []Stage{{ID: "a", Duration: time.Duration(n) * time.Second}}, Steps: []Step{{Name: "x"}}})
	for s := 0; s < n; s++ {
		for k := 0; k < 22; k++ {
			delay := time.Millisecond
			if k < len(late[s]) {
				delay = late[s][k]
			}
			c.RecordTick(time.Duration(s)*time.Second+time.Duration(k)*45*time.Millisecond, delay, 0, 1)
		}
		c.RecordSecond(s, SelfSample{SchedP99Ms: 0.5}, 1)
	}
	got, _ := c.stageInvalid()
	return got[0][1]
}

func TestDispatchLatenessJudgedOverTickWindow(t *testing.T) {
	// Один тик 6 ms из 110 в окне 5 s: p99 окна в норме — секунда достоверна (раньше p99 из 22 тиков = худший).
	if got := invalidOver(10, map[int][]time.Duration{3: {6 * time.Millisecond}}); got != 0 {
		t.Fatalf("один поздний тик: %d недостоверных секунд", got)
	}
	// Опоздания каждую секунду: недостоверны все секунды.
	sustained := map[int][]time.Duration{}
	for s := 0; s < 10; s++ {
		sustained[s] = []time.Duration{20 * time.Millisecond, 20 * time.Millisecond}
	}
	if got := invalidOver(10, sustained); got != 10 {
		t.Fatalf("постоянные опоздания: %d из 10", got)
	}
	// Окно опоздало (два тика по 20 ms в секунде 7): недостоверна только секунда с поздними тиками.
	if got := invalidOver(10, map[int][]time.Duration{7: {20 * time.Millisecond, 20 * time.Millisecond}}); got != 1 {
		t.Fatalf("опоздание в одной секунде окна: %d", got)
	}
}

// Ровно 5 ms — ещё достоверна: и по планировщику Go, и по задержке отправки.
func TestInvalidSecondThreshold(t *testing.T) {
	for _, c := range []struct {
		name  string
		sched float64
		delay time.Duration
		want  bool
	}{
		{"обе ровно 5 ms", 5, 5 * time.Millisecond, false},
		{"планировщик 5,01 ms", 5.01, time.Millisecond, true},
		{"отправка 5,5 ms", 1, 5500 * time.Microsecond, true},
	} {
		col := New(Config{Stages: []Stage{{ID: "a", Duration: time.Second}}, Steps: []Step{{Name: "x"}}})
		for k := range 200 {
			col.RecordTick(time.Duration(k)*5*time.Millisecond, c.delay, 0, 1)
		}
		col.RecordSecond(0, SelfSample{SchedP99Ms: c.sched}, 1)
		if got := col.invalidSeconds(); got[0] != c.want {
			t.Errorf("%s: недостоверна %v, ждали %v", c.name, got[0], c.want)
		}
	}
}

func TestDispatchSecondWithManyTicksJudgedAlone(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "a", Duration: 3 * time.Second}}, Steps: []Step{{Name: "x"}}})
	for s := 0; s < 3; s++ {
		for k := 0; k < 200; k++ {
			delay := time.Millisecond
			if s == 1 && k < 5 {
				delay = 30 * time.Millisecond
			}
			c.RecordTick(time.Duration(s)*time.Second+time.Duration(k)*5*time.Millisecond, delay, 0, 1)
		}
		c.RecordSecond(s, SelfSample{}, 1)
	}
	if got := c.invalidSeconds(); got[0] || !got[1] || got[2] {
		t.Fatalf("200 тиков в секунду судятся по секунде: %v", got)
	}
}

func TestTimelineInFlightAfterDispatchEnds(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "a", Duration: 2 * time.Second}}, Steps: []Step{{Name: "x"}}})
	c.RecordTick(0, time.Millisecond, 0, 1)
	c.RecordTick(time.Second, time.Millisecond, 0, 2)
	for s, held := range []int64{1, 2, 2, 2, 1} { // после 2 s тиков нет, сессии ещё держатся
		c.RecordSecond(s, SelfSample{}, held)
	}
	points, _ := c.timeline(nil, maxTimeline)
	got := []int64{}
	for _, p := range points {
		got = append(got, p.InFlight)
	}
	if fmt.Sprint(got) != "[1 2 2 2 1]" {
		t.Fatalf("in_flight по секундам: %v", got)
	}
}

// lowRate — секунды по 5 тиков (1 ms, кроме поздних); ступени по stageS секунд.
func lowRate(n, stageS int, late map[int]int) []bool {
	var stages []Stage
	for s := 0; s < n; s += stageS {
		stages = append(stages, Stage{ID: fmt.Sprint(s), Start: time.Duration(s) * time.Second, Duration: time.Duration(stageS) * time.Second})
	}
	c := New(Config{Stages: stages, Steps: []Step{{Name: "x"}}})
	for s := 0; s < n; s++ {
		for k := 0; k < 5; k++ {
			delay := time.Millisecond
			if k < late[s] {
				delay = 20 * time.Millisecond
			}
			c.RecordTick(time.Duration(s)*time.Second+time.Duration(k)*200*time.Millisecond, delay, 0, 1)
		}
		c.RecordSecond(s, SelfSample{}, 1)
	}
	return c.invalidSeconds()
}

func TestShortTickWindowNeedsTwoLateTicks(t *testing.T) {
	// 25 тиков за 5 s — окно неполное: один поздний тик не в счёт.
	if got := lowRate(5, 5, map[int]int{2: 1}); fmt.Sprint(got) != "[false false false false false]" {
		t.Fatalf("один поздний тик: %v", got)
	}
	// Два поздних тика в разных секундах окна: недостоверны обе, остальные нет.
	if got := lowRate(5, 5, map[int]int{1: 1, 3: 1}); fmt.Sprint(got) != "[false true false true false]" {
		t.Fatalf("два поздних тика: %v", got)
	}
}

func TestTickWindowStopsAtStageBoundary(t *testing.T) {
	// Ступени по 2 s: окна [0,2) и [2,4). По одному позднему тику в секундах 1 и 2 — в разных окнах, не в счёт.
	if got := lowRate(4, 2, map[int]int{1: 1, 2: 1}); fmt.Sprint(got) != "[false false false false]" {
		t.Fatalf("окно пересекло границу ступени: %v", got)
	}
	// Без границы (одна ступень 4 s) те же тики в одном окне: обе секунды недостоверны.
	if got := lowRate(4, 4, map[int]int{1: 1, 2: 1}); fmt.Sprint(got) != "[false true true false]" {
		t.Fatalf("одно окно: %v", got)
	}
}

func TestProgressTotalsAndRecentP99(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "a", Duration: time.Minute}}, Steps: []Step{{Name: "x"}}})
	for s := 0; s < 10; s++ {
		for i := 0; i < 10; i++ {
			// Первые 5 s — по 10 ms, последние — по 100 ms; во 2-й секунде одна ошибка.
			ms := 10 * time.Millisecond
			if s >= 5 {
				ms = 100 * time.Millisecond
			}
			c.Record(Request{At: time.Duration(s)*time.Second + time.Duration(i)*time.Millisecond, Actual: ms, Failed: s == 2 && i == 0})
		}
	}
	sent, failed, p99 := c.Progress(10, 5)
	if sent != 100 || failed != 1 {
		t.Fatalf("накопленные: sent=%d failed=%d", sent, failed)
	}
	if p99 < 90 || p99 > 110 {
		t.Fatalf("p99 последних 5 s: %v, ждали около 100 ms", p99)
	}
	if _, _, early := c.Progress(5, 5); early > 15 {
		t.Fatalf("p99 первых 5 s: %v, ждали около 10 ms", early)
	}
	if _, _, none := c.Progress(30, 5); none != 0 {
		t.Fatalf("p99 без ответов: %v", none)
	}
}

// План допускает 64 ступени и 256 операций: сводка обязана собраться, а операции из SLO — остаться с гистограммой,
// иначе вердикт ступени по ним молча пропал бы.
func TestLargestPlanKeepsSummaryAndSLOSteps(t *testing.T) {
	const nStages, nSteps = 64, 256
	stages := make([]Stage, nStages)
	for i := range stages {
		stages[i] = Stage{ID: "s" + strconv.Itoa(i), Start: time.Duration(i) * time.Second, Duration: time.Second}
	}
	steps := make([]Step, nSteps)
	for i := range steps {
		steps[i] = Step{Name: strings.Repeat("n", 40) + strconv.Itoa(i), Method: "GET", Path: "/" + strings.Repeat("p", 40)}
	}
	judged := steps[200].Name
	c := New(Config{Stages: stages, Steps: steps, SLO: []StopCondition{
		{Label: "p95<1s", Bounds: []Bound{{Metric: MetricLatency, Percentile: 95, MaxMs: 1000}}, Operations: []string{judged}},
	}})
	for si := range stages {
		for j := range steps {
			lat := time.Duration(1+(si*37+j*91)%3000) * time.Millisecond
			c.Record(Request{Stage: si, Step: j, At: stages[si].Start, Intended: lat, Actual: lat, Status: 200})
		}
	}
	s, b, err := c.Build(nil, nStages*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if len(b) > MaxBytes || len(s.Operations) != nSteps {
		t.Fatalf("размер %d, операций %d", len(b), len(s.Operations))
	}
	for _, st := range s.Stages {
		i := slices.IndexFunc(st.Steps, func(x StageStep) bool { return x.Operation == judged })
		if i < 0 || st.Steps[i].LatencyHist == nil {
			t.Fatalf("ступень %s: операция из SLO без гистограммы", st.ID)
		}
	}
}

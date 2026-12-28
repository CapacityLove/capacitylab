package summary

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"time"

	"capacitylab.dev/engine/internal/histogram"
)

// Metric — что ограничивает SLO (`SLO_METRICS` в shared/load-plan.ts).
type Metric uint8

const (
	MetricLatency Metric = iota
	MetricFirstEvent
	MetricFirstText
	MetricFirstTool
	MetricTPOT
	MetricTurn
	MetricReply
	metricCount
)

// metricNames — имя метрики в плане и как в нарушении окна называются её неответы.
var metricNames = [metricCount]struct{ name, missed string }{
	{"latency", "unanswered"}, {"first_event", "no first event"}, {"first_text", ""}, {"first_tool", ""},
	{"tpot", "no_tpot"}, {"turn", "no_audio/timeout"}, {"reply", "unanswered"},
}

func (m Metric) MarshalText() ([]byte, error) { return []byte(metricNames[m].name), nil }

func (m *Metric) UnmarshalText(text []byte) error {
	for i, row := range metricNames {
		if row.name == string(text) {
			*m = Metric(i)
			return nil
		}
	}
	return fmt.Errorf("unknown SLO metric %q", text)
}

// title — перцентиль метрики в словах: «p95», «first event p95».
func (b Bound) title() string {
	if b.Metric == MetricLatency {
		return fmt.Sprintf("p%d", b.Percentile)
	}
	return fmt.Sprintf("%s p%d", strings.ReplaceAll(metricNames[b.Metric].name, "_", " "), b.Percentile)
}

// Bound — граница SLO: перцентиль метрики не выше MaxMs.
type Bound struct {
	Metric     Metric  `json:"metric"`
	Percentile int     `json:"percentile"`
	MaxMs      float64 `json:"maxMs"`
}

// UnmarshalJSON принимает границу только целиком: без метрики, перцентиля или порога она судила бы не то, что задали.
func (b *Bound) UnmarshalJSON(raw []byte) error {
	var in struct {
		Metric     *Metric `json:"metric"`
		Percentile int     `json:"percentile"`
		MaxMs      float64 `json:"maxMs"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		return err
	}
	if in.Metric == nil || in.Percentile < 1 || in.Percentile > 99 || in.MaxMs <= 0 {
		return fmt.Errorf("SLO bound %s: metric, percentile and maxMs are required", raw)
	}
	*b = Bound{*in.Metric, in.Percentile, in.MaxMs}
	return nil
}

// Limit — порог границы как длительность.
func (b Bound) Limit() time.Duration { return time.Duration(b.MaxMs * float64(time.Millisecond)) }

// Target — доля замеров, которая должна уложиться в порог.
func (b Bound) Target() float64 { return float64(b.Percentile) / 100 }

// StopCondition — условие SLO (`StopCondition` в shared/load-plan.ts): границы по метрикам и доля ошибок.
type StopCondition struct {
	Label      string   `json:"label"`
	Bounds     []Bound  `json:"bounds"`
	ErrorRatio float64  `json:"errorRatio,omitempty"`
	Workflows  []string `json:"workflows,omitempty"`
	Operations []string `json:"operations,omitempty"`
}

// Bound — граница условия по метрике.
func (c StopCondition) Bound(m Metric) (Bound, bool) {
	for _, b := range c.Bounds {
		if b.Metric == m {
			return b, true
		}
	}
	return Bound{}, false
}

// StopConditions — окно и условия (`StopConditions` в shared/load-plan.ts).
type StopConditions struct {
	WindowSeconds int             `json:"windowSeconds"`
	Conditions    []StopCondition `json:"conditions"`
}

// ParseStopConditions разбирает условия плана. Незнакомое поле или метрика и условие, которое ничего не ограничивает, —
// ошибка: иначе прогон молча шёл бы без SLO.
func ParseStopConditions(raw json.RawMessage) (*StopConditions, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var out *StopConditions
	if err := dec.Decode(&out); err != nil && !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("stopConditions: %w", err)
	}
	if out == nil {
		return nil, nil
	}
	for _, c := range out.Conditions {
		if len(c.Bounds) == 0 && c.ErrorRatio == 0 {
			return nil, fmt.Errorf("stopConditions: %q sets neither bounds nor errorRatio", c.Label)
		}
		for i, b := range c.Bounds {
			if slices.ContainsFunc(c.Bounds[:i], func(o Bound) bool { return o.Metric == b.Metric }) {
				return nil, fmt.Errorf("stopConditions: %q bounds %s twice", c.Label, metricNames[b.Metric].name)
			}
		}
	}
	return out, nil
}

// Sample — замеры одной метрики: время ответов и число неответов — они вне любого порога.
type Sample struct {
	Hist   histogram.Histogram `json:"h,omitzero"`
	Missed int64               `json:"m,omitempty"`
}

// Merge прибавляет замеры другой секунды или машины.
func (s *Sample) Merge(o *Sample) {
	s.Hist.Merge(&o.Hist)
	s.Missed += o.Missed
}

// Record — ответ за d.
func (s *Sample) Record(d time.Duration) { s.Hist.Record(histogram.Micros(d)) }

// Total — всего замеров вместе с неответами.
func (s *Sample) Total() int64 { return int64(s.Hist.Count) + s.Missed }

// breach — чем замеры нарушают границу; пусто — держат или замеров нет.
func (s *Sample) breach(b Bound) string {
	total := s.Total()
	if total == 0 {
		return ""
	}
	q := b.Target()
	if s.Missed > 0 {
		if float64(s.Hist.Count)/float64(total) < q {
			return fmt.Sprintf("%s exceeded (%s %d of %d)", b.title(), metricNames[b.Metric].missed, s.Missed, total)
		}
		// Неответы — нарушения: ранг среди всех замеров — более высокий квантиль среди ответов.
		q = min(1, q*float64(total)/float64(s.Hist.Count))
	}
	if p := quantileMs(&s.Hist, q); p > b.MaxMs {
		return fmt.Sprintf("%s %.0f ms > %.0f ms", b.title(), p, b.MaxMs)
	}
	return ""
}

// Samples — замеры всех метрик SLO: ими судят и окно остановки, и полка ступени нужной длины.
type Samples [metricCount]Sample

// AddFinished — что известно только по концу запроса: время, TPOT и ходы голоса.
func (s *Samples) AddFinished(r *Request) {
	s[MetricLatency].Record(r.Actual)
	if r.Stream != nil {
		if r.Stream.HasTPOT {
			s[MetricTPOT].Record(r.Stream.TPOT)
		}
		if r.Stream.NoTPOT {
			s[MetricTPOT].Missed++
		}
	}
	if r.Voice != nil {
		for _, ms := range r.Voice.TurnMs {
			s[MetricTurn].Hist.Record(ms * 1000)
		}
		s[MetricTurn].Missed += int64(r.Voice.NoAudio + r.Voice.Timeout)
	}
}

// add — все замеры законченного запроса. Полка события потока и ответы учитывает раньше, по ходу.
func (s *Samples) add(r *Request) {
	s.AddFinished(r)
	replies := func(times []time.Duration, unanswered int64) {
		for _, d := range times {
			s[MetricReply].Record(d)
		}
		s[MetricReply].Missed += unanswered
	}
	if st := r.Stream; st != nil {
		if st.HasFirst {
			s[MetricFirstEvent].Record(st.FirstEvent)
		} else {
			s[MetricFirstEvent].Missed++
		}
		// Поток без текста или вызова инструмента — не нарушение: их в ответе могло и не быть.
		if st.HasFirstText {
			s[MetricFirstText].Record(st.FirstText)
		}
		if st.ToolCalls > 0 && st.HasFirstTool {
			s[MetricFirstTool].Record(st.FirstTool)
		}
		replies(st.Replies, st.ReplyUnanswered)
	}
	if r.WS != nil {
		replies(r.WS.Replies, r.WS.AnswerUnanswered)
	}
}

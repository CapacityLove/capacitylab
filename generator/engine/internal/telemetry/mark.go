package telemetry

import (
	"strings"
	"time"

	"go.opentelemetry.io/otel/attribute"

	"capacitylab.dev/engine/internal/summary"
)

// RunMark — span прогона по его сводке: итог, граница поиска, нарушенное SLO; внутри — span ступеней с частотой,
// исходом ступени нужной длины и нарушением. stages — границы ступеней от начала нагрузки (summary.Collector.Stages).
func RunMark(s *summary.Summary, stages []summary.Stage, start time.Time, duration time.Duration, runID, end string) Mark {
	run := Mark{Name: "capacitylab run", Start: start, End: start.Add(duration),
		Attrs: []attribute.KeyValue{attribute.String("capacitylab.run.id", runID), attribute.String("capacitylab.run.end", end),
			attribute.Int64("capacitylab.requests", s.Requests), attribute.Float64("capacitylab.failed_rate", s.FailedRate),
			attribute.Float64("capacitylab.latency.p99_ms", s.LatencyMs.P99)}}
	if s.Search != nil {
		run.Attrs = append(run.Attrs, attribute.String("capacitylab.search.end", s.Search.End))
		if s.Search.LastPass != nil {
			run.Attrs = append(run.Attrs, attribute.Float64("capacitylab.search.last_pass_rps", *s.Search.LastPass))
		}
		if s.Search.FirstFail != nil {
			run.Attrs = append(run.Attrs, attribute.Float64("capacitylab.search.first_fail_rps", *s.Search.FirstFail))
		}
	}
	if s.SloStop != nil {
		run.Error = "slo_stop: " + strings.Join(s.SloStop.Breached, ", ")
	}
	for i := range s.Stages {
		st := &s.Stages[i]
		if i >= len(stages) || st.Requests == 0 {
			continue // ступень поиска, которой не было, или ступень без запросов
		}
		from := start.Add(stages[i].Start)
		m := Mark{Name: "stage " + st.ID, Start: from, End: from.Add(stages[i].Duration),
			Attrs: []attribute.KeyValue{attribute.String("capacitylab.stage", st.ID),
				attribute.Float64("capacitylab.stage.start_rps", st.StartRPS), attribute.Float64("capacitylab.stage.target_rps", st.TargetRPS),
				attribute.Int64("capacitylab.requests", st.Requests), attribute.Float64("capacitylab.failed_rate", st.FailedRate),
				attribute.Float64("capacitylab.latency.p99_ms", st.LatencyMs.P99), attribute.Bool("capacitylab.stage.unreliable", st.Unreliable)}}
		if st.AdaptiveHold != nil {
			m.Attrs = append(m.Attrs, attribute.String("capacitylab.stage.end", st.AdaptiveHold.End))
		}
		if s.SloStop != nil && s.SloStop.StageID == st.ID {
			m.Error = run.Error
		}
		run.Children = append(run.Children, m)
	}
	return run
}

package job

import (
	"bytes"
	"encoding/json"

	"capacitylab.dev/engine/internal/summary"
)

// ProgressSchema — схема снимка хода.
const ProgressSchema = "capacitylab.progress/2"

// Snapshot — ход прогона за секунду: sent и failed — с начала нагрузки, p99_ms — по ответам последних секунд. Одиночная
// машина шлёт его Worker (Progress), офлайн-раннер печатает (Line), часть собирает из него кадр координатора (frameOf).
type Snapshot struct {
	Schema            string                    `json:"schema"`
	ElapsedS          int                       `json:"elapsed_s"`
	Iterations        int64                     `json:"iterations"`
	InFlight          int64                     `json:"in_flight"`
	Sent              int64                     `json:"sent"`
	Failed            int64                     `json:"failed"`
	P99Ms             float64                   `json:"p99_ms"`
	Stopping          bool                      `json:"stopping,omitempty"`
	TransactionsTotal int64                     `json:"transactions_total"` // ряды live-series: итерации, транзакции, операции
	Transactions      []summary.LiveTransaction `json:"transactions,omitempty"`
	Operations        []summary.LiveOperation   `json:"operations,omitempty"`
	// Stages — последние закрытые полки нужной длины и ступени поиска с вердиктом .
	Stages []LiveStage `json:"stages,omitempty"`
	// RoomMembers — участников комнат в полёте (load-rooms).
	RoomMembers int64 `json:"room_members,omitempty"`
	// Game — ряды игры у прогона с комнатами (game-series).
	Game *summary.LiveGame `json:"game,omitempty"`
	// MediaFailed — провалы медиаучастников по причине (live-failures).
	MediaFailed  map[string]int64 `json:"media_failed,omitempty"`
	QueueBuildup *QueueBuildup    `json:"queue_buildup,omitempty"`
	*Second      `json:"-"`
}

// Second — только что закрытая секунда: из неё часть собирает бакет координатора.
type Second struct {
	LatencyHist        *summary.Hist // ответы, пришедшие за секунду
	StageID            string
	Health             *Health
	DispatchDelayP99Ms float64         // опоздание генератора за секунду
	Evidence           json.RawMessage // замеры полок (раннер); их судит ведущая часть
}

// Health — самоконтроль машины.
type Health struct {
	CPUPct     float64 `json:"cpu_pct"`
	RSSMB      float64 `json:"rss_mb"`
	SchedP99Ms float64 `json:"sched_p99_ms"`
}

// QueueBuildup — сигнал ползущего роста очереди на полке (снимок хода и live-сигналы).
type QueueBuildup struct {
	StageID         string  `json:"stage_id"`
	Windows         int     `json:"windows"`
	P95RiseMs       float64 `json:"p95_rise_ms"`
	P95RisePct      float64 `json:"p95_rise_pct"`
	InFlightRisePct float64 `json:"in_flight_rise_pct,omitempty"`
}

// LiveStage — закрытая ступень в снимке: после перехода (holdTransition) — ответы, ошибки и p95.
type LiveStage struct {
	ID              string                  `json:"id"`
	StartS          float64                 `json:"start_s"`
	DurationS       float64                 `json:"duration_s"`
	RPS             float64                 `json:"rps"`
	Requests        int64                   `json:"requests"`
	Failed          int64                   `json:"failed"`
	P95Ms           float64                 `json:"p95_ms"`
	FirstEventP95Ms *float64                `json:"first_event_p95_ms,omitempty"`
	Verdict         string                  `json:"verdict,omitempty"`
	End             string                  `json:"end"`
	Decision        *summary.SearchDecision `json:"decision,omitempty"`
	// Units — как назвать уровень ступени поиска комнат (rps — число комнат); nil — у полок и поиска частоты.
	Units *summary.UnitNames `json:"units,omitempty"`
	Steps [][3]float64       `json:"steps,omitempty"` // [запросы, ошибки, p95 мс] по `operations` снимка
}

// SnapshotMax — предел JSON снимка с запасом до PROGRESS_MAX_BYTES Worker (16 KB): больше — 413, и команда stop,
// которая приходит только в ответе на снимок, не дошла бы.
const SnapshotMax = 15 * 1024

// Line — JSON снимка не больше SnapshotMax: убираются `steps` старых ступеней, затем старые ступени, у последней
// `steps` — последними (Worker их ещё не видел), затем причины провалов операций (`reasons`). Ход прогона и ряды
// операций и транзакций остаются всегда.
func (s Snapshot) Line() ([]byte, error) {
	s.Operations = append([]summary.LiveOperation(nil), s.Operations...)
	for i := range s.Operations {
		s.Operations[i].Reasons = summary.CapReasons(s.Operations[i].Reasons)
	}
	b, err := fitStages(s)
	if err == nil && len(b) > SnapshotMax {
		for i := range s.Operations {
			s.Operations[i].Reasons = nil
		}
		b, err = fitStages(s)
	}
	return b, err
}

// fitStages — снимок со ступенями, урезанными до SnapshotMax (Line).
func fitStages(s Snapshot) ([]byte, error) {
	b, err := marshalSnapshot(s)
	s.Stages = append([]LiveStage(nil), s.Stages...)
	for i := 0; err == nil && len(b) > SnapshotMax && i < len(s.Stages)-1; i++ {
		if s.Stages[i].Steps != nil {
			s.Stages[i].Steps = nil
			b, err = marshalSnapshot(s)
		}
	}
	for err == nil && len(b) > SnapshotMax && len(s.Stages) > 1 {
		s.Stages = s.Stages[1:]
		b, err = marshalSnapshot(s)
	}
	if err == nil && len(b) > SnapshotMax && len(s.Stages) == 1 {
		s.Stages[0].Steps = nil
		b, err = marshalSnapshot(s)
		if err == nil && len(b) > SnapshotMax {
			s.Stages = nil
			b, err = marshalSnapshot(s)
		}
	}
	return b, err
}

// marshalSnapshot — JSON без экранирования <>&: id плана из API с ними иначе раздули бы снимок за предел Worker.
func marshalSnapshot(s Snapshot) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

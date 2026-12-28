package summary

import (
	"capacitylab.dev/engine/internal/histogram"
	"capacitylab.dev/engine/internal/media"
)

// MediaSummary — `media` сводки и ступени (livekit-media): участники медиашагов, подключение и первый пакет (ms),
// доля потерянных входящих пакетов, p95 джиттера и RTT участников, средний битрейт на участника, треки и провалы.
type MediaSummary struct {
	Step         string           `json:"step"`
	Participants int64            `json:"participants"`
	Cancelled    int64            `json:"cancelled"`
	ConnectMs    Triple           `json:"connect_ms"`
	FirstMs      Triple           `json:"first_ms"`
	Packets      int64            `json:"packets"`
	Loss         float64          `json:"loss"`
	JitterMs     float64          `json:"jitter_ms"`
	RTTMs        *float64         `json:"rtt_ms,omitempty"`
	InKbps       float64          `json:"in_kbps"`
	OutKbps      float64          `json:"out_kbps"`
	Tracks       MediaTracks      `json:"tracks"`
	Failed       map[string]int64 `json:"failed,omitempty"`
	Video        *MediaVideo      `json:"video,omitempty"` // только когда пришло видео соседей
}

// MediaVideo — видео соседей отдельно от голоса (packets, loss, jitter_ms выше — по аудио): пакеты, доля потерь,
// средний входящий битрейт видео на участника (входит и в in_kbps).
type MediaVideo struct {
	Packets int64   `json:"packets"`
	Loss    float64 `json:"loss"`
	InKbps  float64 `json:"in_kbps"`
}

// MediaTracks — треков соседей ожидалось и пришло (хотя бы пакет).
type MediaTracks struct {
	Expected int64 `json:"expected"`
	Received int64 `json:"received"`
}

type mediaStat struct {
	step                    string
	participants, cancelled int64
	connect, first          histogram.Histogram
	jitter, rtt             histogram.Histogram
	packets, lost           int64
	vPackets, vLost         int64
	vInKbps                 float64
	inKbps, outKbps         float64
	timed                   int64 // участников с ненулевым временем соединения (для битрейта)
	expected, received      int64
	failed                  map[string]int64
}

func (s *mediaStat) add(r *media.Result) {
	if s.step == "" {
		s.step = r.Step
	}
	s.participants++
	if r.Cancelled {
		s.cancelled++
	}
	if r.Fail != "" {
		if s.failed == nil {
			s.failed = map[string]int64{}
		}
		s.failed[r.Fail]++
	}
	if !r.Connected {
		return
	}
	s.connect.Record(r.ConnectMs * 1000)
	if r.FirstMs >= 0 {
		s.first.Record(r.FirstMs * 1000)
	}
	if r.TracksReceived > 0 {
		s.jitter.Record(r.JitterMs * 1000)
	}
	if r.RTTMs > 0 {
		s.rtt.Record(r.RTTMs * 1000)
	}
	s.packets += r.Packets
	s.lost += r.Lost
	s.vPackets += r.VideoPackets
	s.vLost += r.VideoLost
	if r.Seconds > 0 {
		s.timed++
		s.inKbps += r.InKbps()
		s.outKbps += r.OutKbps()
		s.vInKbps += r.VideoInKbps()
	}
	s.expected += int64(r.TracksExpected)
	s.received += int64(r.TracksReceived)
}

func (s *mediaStat) build() *MediaSummary {
	if s.participants == 0 {
		return nil
	}
	out := &MediaSummary{Step: s.step, Participants: s.participants, Cancelled: s.cancelled,
		ConnectMs: triple(&s.connect), FirstMs: triple(&s.first), JitterMs: quantileMs(&s.jitter, 0.95),
		Tracks: MediaTracks{Expected: s.expected, Received: s.received}, Failed: s.failed, Packets: s.packets}
	if n := s.packets + s.lost; n > 0 {
		out.Loss = r6(float64(s.lost) / float64(n))
	}
	if s.rtt.Count > 0 {
		v := quantileMs(&s.rtt, 0.95)
		out.RTTMs = &v
	}
	if s.timed > 0 {
		out.InKbps, out.OutKbps = r3(s.inKbps/float64(s.timed)), r3(s.outKbps/float64(s.timed))
	}
	if s.vPackets > 0 {
		out.Video = &MediaVideo{Packets: s.vPackets, Loss: r6(float64(s.vLost) / float64(s.vPackets+s.vLost))}
		if s.timed > 0 {
			out.Video.InKbps = r3(s.vInKbps / float64(s.timed))
		}
	}
	return out
}

func r6(v float64) float64 { return float64(int64(v*1e6+0.5)) / 1e6 }

// RecordMedia — итог медиаучастника ступени stage.
func (c *Collector) RecordMedia(stage int, r *media.Result) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.x.media.add(r)
	if stage >= 0 && stage < len(c.x.stageMedia) {
		c.x.stageMedia[stage].add(r)
	}
}

func (c *Collector) buildMedia(s *Summary) {
	s.Media = c.x.media.build()
	for i := range s.Stages {
		if i < len(c.x.stageMedia) {
			s.Stages[i].Media = c.x.stageMedia[i].build()
		}
	}
}

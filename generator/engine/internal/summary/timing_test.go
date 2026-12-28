package summary

import (
	"testing"
	"time"

	"capacitylab.dev/engine/internal/httpc"
)

func histCount(h *Hist) (sum uint64) {
	if h == nil {
		return 0
	}
	for _, n := range h.Counts {
		sum += n
	}
	sum += h.Zero
	return sum
}

func TestTimingErrorSplitBytesAndInFlightAvg(t *testing.T) {
	c := New(Config{
		Stages: []Stage{{ID: "s1", Start: 0, Duration: 3 * time.Second, StartRPS: 10, TargetRPS: 10}},
		Steps:  []Step{{Name: "op", Method: "GET", Path: "/"}},
	})
	c.Record(Request{Stage: 0, Step: 0, At: time.Second, Actual: 30 * time.Millisecond, Status: 200,
		Timing:  httpc.Timing{GotConn: true, Reused: false, DNS: 10 * time.Millisecond, Connect: 5 * time.Millisecond, TLS: 5 * time.Millisecond, TTFB: 20 * time.Millisecond, Download: 30 * time.Millisecond},
		BytesIn: 100})
	c.Record(Request{Stage: 0, Step: 0, At: 2 * time.Second, Actual: 10 * time.Millisecond, Status: 200,
		Timing:  httpc.Timing{GotConn: true, Reused: true, TTFB: 10 * time.Millisecond, Download: 5 * time.Millisecond},
		BytesIn: 50})
	c.Record(Request{Stage: 0, Step: 0, At: 2 * time.Second, Actual: 2 * time.Millisecond, Status: 503, Failed: true, Reason: "503"})
	c.RecordSecond(0, SelfSample{}, 1, 1.5)
	c.RecordSecond(1, SelfSample{}, 1, 2.5)
	c.RecordSecond(2, SelfSample{}, 1, 3.5)
	s, _, err := c.Build(nil, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if s.NewConns == nil || *s.NewConns != 1 || *s.Stages[0].NewConns != 1 || *s.Operations[0].NewConns != 1 {
		t.Fatalf("new_conns root %v stage %v op %v, want 1", s.NewConns, s.Stages[0].NewConns, s.Operations[0].NewConns)
	}
	if s.TimingMs == nil || s.TimingMs.DNS == nil || s.TimingMs.TLS == nil || s.TimingMs.Dial == nil {
		t.Fatalf("timing_ms must keep new-connection phases: %+v", s.TimingMs)
	}
	if s.TimingMs.Dial.Med <= 0 || s.TimingMs.Dial.P95 <= 0 {
		t.Fatalf("dial percentile missing: %+v", s.TimingMs.Dial)
	}
	if s.TimingHist == nil || s.TimingHist.Dial == nil || s.TimingHist.Wait == nil || s.TimingHist.Receive == nil || s.TimingHist.Dial.Scale != 3 {
		t.Fatalf("timing_hist: %+v", s.TimingHist)
	}
	if s.ErrLatencyHist == nil || histCount(s.ErrLatencyHist) != 1 || histCount(s.Stages[0].ErrLatencyHist) != 1 || histCount(s.Operations[0].ErrLatencyHist) != 1 {
		t.Fatalf("err_latency_hist root %v stage %v op %v", histCount(s.ErrLatencyHist), histCount(s.Stages[0].ErrLatencyHist), histCount(s.Operations[0].ErrLatencyHist))
	}
	if s.BytesIn != 150 || s.Stages[0].BytesIn != 150 || s.Operations[0].BytesIn != 150 || s.Stages[0].Steps[0].BytesIn != 150 {
		t.Fatalf("bytes_in root %d stage %d op %d step %d", s.BytesIn, s.Stages[0].BytesIn, s.Operations[0].BytesIn, s.Stages[0].Steps[0].BytesIn)
	}
	if len(s.Timeline) < 3 || s.Timeline[0].InFlightAvg == nil || *s.Timeline[0].InFlightAvg != 1.5 || *s.Timeline[2].InFlightAvg != 3.5 {
		t.Fatalf("timeline in_flight_avg: %+v", s.Timeline)
	}
}

func TestHealthyRunOmitsErrLatencyHist(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "s1", Duration: time.Second}}, Steps: []Step{{Name: "op", Method: "GET", Path: "/"}}})
	for i := 0; i < 3; i++ {
		c.Record(Request{Stage: 0, Step: 0, At: time.Second, Actual: 10 * time.Millisecond, Status: 200,
			Timing: httpc.Timing{GotConn: true, Reused: true, TTFB: 10 * time.Millisecond, Download: 2 * time.Millisecond}})
	}
	s, _, err := c.Build(nil, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if s.ErrLatencyHist != nil || s.Stages[0].ErrLatencyHist != nil || s.Operations[0].ErrLatencyHist != nil {
		t.Fatal("err_latency_hist must be omitted when failed == 0")
	}
}

func TestScalesDropTimingHistBeforeTimelineHist(t *testing.T) {
	next, ok := DefaultScales.ladder()
	if !ok || !next.NoSeries || next.TimingHist != 3 || next.TimelineHist != 3 {
		t.Fatalf("first ladder step: %+v", next)
	}
	next, ok = next.ladder()
	if !ok || next.TimingHist != -1 || next.TimelineHist != 3 {
		t.Fatalf("second ladder step drops timing_hist before timeline_hist: %+v", next)
	}
}

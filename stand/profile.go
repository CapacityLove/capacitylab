package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
)

type Capacity struct {
	Slots          int     `json:"slots"`
	QueueLimit     int     `json:"queue_limit"`
	QueueTimeoutMs int     `json:"queue_timeout_ms"`
	Overload       string  `json:"overload"`
	RejectStatus   int     `json:"reject_status"`
	RejectWaitMs   int     `json:"reject_wait_ms"`
	DegradeFactor  float64 `json:"degrade_factor"`
	DegradeCapMs   int     `json:"degrade_cap_ms"`
}

type HTTPCapacity struct {
	Capacity
	DropAfter int `json:"drop_after"`
}

type HTTPProfile struct {
	Capacity             HTTPCapacity `json:"capacity"`
	DelayMs              int          `json:"delay_ms"`
	JitterMs             int          `json:"jitter_ms"`
	BodyMs               int          `json:"body_ms"`
	BodyChunks           int          `json:"body_chunks"`
	BimodalShare         float64      `json:"bimodal_share"`
	BimodalFastMs        int          `json:"bimodal_fast_ms"`
	BimodalSlowMs        int          `json:"bimodal_slow_ms"`
	ErrorRatio           float64      `json:"error_ratio"`
	ErrorStatus          int          `json:"error_status"`
	ErrorDelayMs         int          `json:"error_delay_ms"`
	ErrorAfterS          float64      `json:"error_after_s"`
	HangRatio            float64      `json:"hang_ratio"`
	HangMs               int          `json:"hang_ms"`
	CacheShare           float64      `json:"cache_share"`
	CloseConnection      bool         `json:"close_connection"`
	PayloadBaseBytes     int          `json:"payload_base_bytes"`
	PayloadAfterRequests int          `json:"payload_after_requests"`
	PayloadChangeRatio   float64      `json:"payload_change_ratio"`
}

type StreamCapacity struct {
	Slots          int     `json:"slots"`
	QueueLimit     int     `json:"queue_limit"`
	QueueTimeoutMs int     `json:"queue_timeout_ms"`
	Overload       string  `json:"overload"`
	RejectStatus   int     `json:"reject_status"`
	RejectWaitMs   int     `json:"reject_wait_ms"`
	DegradeFactor  float64 `json:"degrade_factor"`
	DegradeCapMs   int     `json:"degrade_cap_ms"`
}

type StreamProfile struct {
	Capacity               StreamCapacity `json:"capacity"`
	FirstMs                int            `json:"first_ms"`
	ChunkMs                int            `json:"chunk_ms"`
	Chunks                 int            `json:"chunks"`
	ChunksMin              int            `json:"chunks_min"`
	ChunksMax              int            `json:"chunks_max"`
	FirstJitterMs          int            `json:"first_jitter_ms"`
	ChunkJitterMs          int            `json:"chunk_jitter_ms"`
	FirstBimodalShare      float64        `json:"first_bimodal_share"`
	FirstBimodalFastMs     int            `json:"first_bimodal_fast_ms"`
	FirstBimodalSlowMs     int            `json:"first_bimodal_slow_ms"`
	ChunkBimodalShare      float64        `json:"chunk_bimodal_share"`
	ChunkBimodalFastMs     int            `json:"chunk_bimodal_fast_ms"`
	ChunkBimodalSlowMs     int            `json:"chunk_bimodal_slow_ms"`
	InputTokens            int            `json:"input_tokens"`
	OutputTokens           int            `json:"output_tokens"`
	NoUsage                bool           `json:"no_usage"`
	Finish                 string         `json:"finish"`
	ToolCalls              bool           `json:"tool_calls"`
	Reasoning              bool           `json:"reasoning"`
	ErrorAfter             int            `json:"error_after"`
	ErrorStyle             string         `json:"error_style"`
	DropAfter              int            `json:"drop_after"`
	StallAfter             int            `json:"stall_after"`
	StallMs                int            `json:"stall_ms"`
	NoOutput               bool           `json:"no_output"`
	HTTPErrorRatio         float64        `json:"http_error_ratio"`
	HTTPErrorStatus        int            `json:"http_error_status"`
	HTTPErrorRetryAfterS   int            `json:"http_error_retry_after_s"`
	HTTPErrorAfterRequests int            `json:"http_error_after_requests"`
	HTTPErrorDelayMs       int            `json:"http_error_delay_ms"`
	HTTPErrorAfterS        float64        `json:"http_error_after_s"`
	CommandReplyMs         int            `json:"command_reply_ms"`
}

type Profile struct {
	Seed               uint64        `json:"seed"`
	HTTP               HTTPProfile   `json:"http"`
	Stream             StreamProfile `json:"stream"`
	DriftMsPerSec      float64       `json:"drift_ms_per_sec"`
	ChangepointAfterS  float64       `json:"changepoint_after_s"`
	ChangepointDeltaMs int           `json:"changepoint_delta_ms"`
	SpikePeriodS       float64       `json:"spike_period_s"`
	SpikeMs            int           `json:"spike_ms"`
	SpikeWindowMs      int           `json:"spike_window_ms"`
}

func defaultCapacity() Capacity {
	return Capacity{Slots: 0, QueueLimit: 0, QueueTimeoutMs: 30000, Overload: "queue", RejectStatus: 429, RejectWaitMs: 0, DegradeFactor: 1, DegradeCapMs: 60000}
}

func DefaultProfile() Profile {
	return Profile{
		Seed: 1,
		HTTP: HTTPProfile{
			Capacity:             HTTPCapacity{Capacity: defaultCapacity(), DropAfter: 2},
			DelayMs:              0,
			JitterMs:             0,
			BodyMs:               0,
			BodyChunks:           0,
			BimodalShare:         0,
			BimodalFastMs:        0,
			BimodalSlowMs:        0,
			ErrorRatio:           0,
			ErrorStatus:          503,
			ErrorDelayMs:         0,
			ErrorAfterS:          0,
			HangRatio:            0,
			HangMs:               30000,
			CacheShare:           0,
			CloseConnection:      false,
			PayloadBaseBytes:     64,
			PayloadAfterRequests: 0,
			PayloadChangeRatio:   1,
		},
		Stream: StreamProfile{
			Capacity:               StreamCapacity(defaultCapacity()),
			FirstMs:                40,
			ChunkMs:                20,
			Chunks:                 10,
			ChunksMin:              0,
			ChunksMax:              0,
			FirstJitterMs:          0,
			ChunkJitterMs:          0,
			FirstBimodalShare:      0,
			FirstBimodalFastMs:     0,
			FirstBimodalSlowMs:     0,
			ChunkBimodalShare:      0,
			ChunkBimodalFastMs:     0,
			ChunkBimodalSlowMs:     0,
			InputTokens:            1000,
			OutputTokens:           0,
			NoUsage:                false,
			Finish:                 "stop",
			ToolCalls:              false,
			Reasoning:              false,
			ErrorAfter:             0,
			ErrorStyle:             "openai",
			DropAfter:              0,
			StallAfter:             0,
			StallMs:                0,
			NoOutput:               false,
			HTTPErrorRatio:         0,
			HTTPErrorStatus:        503,
			HTTPErrorRetryAfterS:   0,
			HTTPErrorAfterRequests: 0,
			HTTPErrorDelayMs:       0,
			HTTPErrorAfterS:        0,
			CommandReplyMs:         0,
		},
		DriftMsPerSec:      0,
		ChangepointAfterS:  0,
		ChangepointDeltaMs: 0,
		SpikePeriodS:       0,
		SpikeMs:            0,
		SpikeWindowMs:      500,
	}
}

type apiError struct {
	Status  int
	Code    string
	Message string
}

func (e *apiError) Error() string { return e.Message }

func badRequest(code, msg string) *apiError {
	return &apiError{Status: 400, Code: code, Message: msg}
}

func parseJSONValue(body []byte) (any, error) {
	if len(bytes.TrimSpace(body)) == 0 {
		return nil, errors.New("empty body")
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return nil, errors.New("trailing data after JSON body")
	}
	return v, nil
}

func cloneJSON(v any) any {
	b, _ := json.Marshal(v)
	var out any
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	_ = dec.Decode(&out)
	return out
}

// mergePatch merges patch into base. Unknown keys are refused; null replaces the
// value at that path with the corresponding default (RFC 7396 style object merging
// with the project's null-to-default rule).
func mergePatch(base, patch, defaults any) (any, error) {
	if patch == nil {
		return cloneJSON(defaults), nil
	}
	pm, ok := patch.(map[string]any)
	if !ok {
		return patch, nil
	}
	dm, ok := defaults.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("object expected")
	}
	bm, ok := base.(map[string]any)
	if !ok || bm == nil {
		bm = map[string]any{}
	}
	out := map[string]any{}
	for k, v := range bm {
		if _, known := dm[k]; known {
			out[k] = v
		}
	}
	for k, pv := range pm {
		dv, known := dm[k]
		if !known {
			return nil, fmt.Errorf("unknown field %q", k)
		}
		bv, exists := out[k]
		if !exists {
			bv = cloneJSON(dv)
		}
		mv, err := mergePatch(bv, pv, dv)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", k, err)
		}
		out[k] = mv
	}
	return out, nil
}

func decodeProfile(body []byte, base Profile, replace bool) (Profile, error) {
	raw, err := parseJSONValue(body)
	if err != nil {
		return Profile{}, badRequest("invalid_json", "invalid JSON: "+err.Error())
	}
	if _, ok := raw.(map[string]any); !ok {
		return Profile{}, badRequest("invalid_profile", "profile must be a JSON object")
	}
	defaults := DefaultProfile()
	var baseVal any = base
	if replace {
		baseVal = defaults
	}
	b, _ := json.Marshal(baseVal)
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	_ = dec.Decode(&baseVal)
	d := DefaultProfile()
	db, _ := json.Marshal(d)
	var defaultsVal any
	ddec := json.NewDecoder(bytes.NewReader(db))
	ddec.UseNumber()
	_ = ddec.Decode(&defaultsVal)

	merged, err := mergePatch(baseVal, raw, defaultsVal)
	if err != nil {
		return Profile{}, badRequest("unknown_field", err.Error())
	}
	mb, err := json.Marshal(merged)
	if err != nil {
		return Profile{}, badRequest("invalid_profile", err.Error())
	}
	dec = json.NewDecoder(bytes.NewReader(mb))
	dec.DisallowUnknownFields()
	var p Profile
	if err := dec.Decode(&p); err != nil {
		return Profile{}, badRequest("invalid_profile", "invalid profile: "+err.Error())
	}
	if err := validateProfile(&p); err != nil {
		return Profile{}, err
	}
	return p, nil
}

func checkInt(name string, v, lo, hi int) error {
	if v < lo || v > hi {
		return badRequest("invalid_profile", fmt.Sprintf("%s must be in [%d,%d]", name, lo, hi))
	}
	return nil
}

func checkFloat(name string, v, lo, hi float64) error {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < lo || v > hi {
		return badRequest("invalid_profile", fmt.Sprintf("%s must be in [%g,%g]", name, lo, hi))
	}
	return nil
}

func validateCapacity(name string, c Capacity) error {
	if err := checkInt(name+".slots", c.Slots, 0, 10000); err != nil {
		return err
	}
	if err := checkInt(name+".queue_limit", c.QueueLimit, 0, 100000); err != nil {
		return err
	}
	if err := checkInt(name+".queue_timeout_ms", c.QueueTimeoutMs, 1, 600000); err != nil {
		return err
	}
	switch c.Overload {
	case "queue", "degrade", "reject", "drop":
	default:
		return badRequest("invalid_profile", name+".overload must be queue|degrade|reject|drop")
	}
	if err := checkInt(name+".reject_status", c.RejectStatus, 400, 599); err != nil {
		return err
	}
	if err := checkInt(name+".reject_wait_ms", c.RejectWaitMs, 0, 600000); err != nil {
		return err
	}
	if err := checkFloat(name+".degrade_factor", c.DegradeFactor, 0, 100); err != nil {
		return err
	}
	if err := checkInt(name+".degrade_cap_ms", c.DegradeCapMs, 0, 600000); err != nil {
		return err
	}
	return nil
}

func validateProfile(p *Profile) error {
	if p.Seed == 0 {
		p.Seed = 1
	}
	if err := validateCapacity("http.capacity", p.HTTP.Capacity.Capacity); err != nil {
		return err
	}
	if err := checkInt("http.capacity.drop_after", p.HTTP.Capacity.DropAfter, 0, 10000); err != nil {
		return err
	}
	h := &p.HTTP
	for _, f := range []struct {
		n         string
		v, lo, hi int
	}{
		{"http.delay_ms", h.DelayMs, 0, 60000},
		{"http.jitter_ms", h.JitterMs, 0, 10000},
		{"http.body_ms", h.BodyMs, 0, 60000},
		{"http.body_chunks", h.BodyChunks, 0, 64},
		{"http.bimodal_fast_ms", h.BimodalFastMs, 0, 60000},
		{"http.bimodal_slow_ms", h.BimodalSlowMs, 0, 60000},
		{"http.error_status", h.ErrorStatus, 400, 599},
		{"http.error_delay_ms", h.ErrorDelayMs, 0, 60000},
		{"http.hang_ms", h.HangMs, 1, 600000},
		{"http.payload_base_bytes", h.PayloadBaseBytes, 1, 1048576},
		{"http.payload_after_requests", h.PayloadAfterRequests, 0, 1000000000},
	} {
		if err := checkInt(f.n, f.v, f.lo, f.hi); err != nil {
			return err
		}
	}
	for _, f := range []struct {
		n         string
		v, lo, hi float64
	}{
		{"http.bimodal_share", h.BimodalShare, 0, 1},
		{"http.error_ratio", h.ErrorRatio, 0, 1},
		{"http.error_after_s", h.ErrorAfterS, 0, 3600},
		{"http.hang_ratio", h.HangRatio, 0, 1},
		{"http.cache_share", h.CacheShare, 0, 1},
		{"http.payload_change_ratio", h.PayloadChangeRatio, 0, 100},
	} {
		if err := checkFloat(f.n, f.v, f.lo, f.hi); err != nil {
			return err
		}
	}
	if err := validateCapacity("stream.capacity", Capacity(p.Stream.Capacity)); err != nil {
		return err
	}
	s := &p.Stream
	for _, f := range []struct {
		n         string
		v, lo, hi int
	}{
		{"stream.first_ms", s.FirstMs, 0, 60000},
		{"stream.chunk_ms", s.ChunkMs, 0, 60000},
		{"stream.chunks", s.Chunks, 1, 10000},
		{"stream.chunks_min", s.ChunksMin, 0, 10000},
		{"stream.chunks_max", s.ChunksMax, 0, 10000},
		{"stream.first_jitter_ms", s.FirstJitterMs, 0, 10000},
		{"stream.chunk_jitter_ms", s.ChunkJitterMs, 0, 10000},
		{"stream.first_bimodal_fast_ms", s.FirstBimodalFastMs, 0, 60000},
		{"stream.first_bimodal_slow_ms", s.FirstBimodalSlowMs, 0, 60000},
		{"stream.chunk_bimodal_fast_ms", s.ChunkBimodalFastMs, 0, 60000},
		{"stream.chunk_bimodal_slow_ms", s.ChunkBimodalSlowMs, 0, 60000},
		{"stream.input_tokens", s.InputTokens, 0, 1000000000},
		{"stream.output_tokens", s.OutputTokens, 0, 1000000000},
		{"stream.error_after", s.ErrorAfter, 0, 10000},
		{"stream.drop_after", s.DropAfter, 0, 10000},
		{"stream.stall_after", s.StallAfter, 0, 10000},
		{"stream.stall_ms", s.StallMs, 0, 600000},
		{"stream.http_error_status", s.HTTPErrorStatus, 400, 599},
		{"stream.http_error_retry_after_s", s.HTTPErrorRetryAfterS, 0, 3600},
		{"stream.http_error_after_requests", s.HTTPErrorAfterRequests, 0, 1000000000},
		{"stream.http_error_delay_ms", s.HTTPErrorDelayMs, 0, 60000},
		{"stream.command_reply_ms", s.CommandReplyMs, 0, 60000},
	} {
		if err := checkInt(f.n, f.v, f.lo, f.hi); err != nil {
			return err
		}
	}
	for _, f := range []struct {
		n         string
		v, lo, hi float64
	}{
		{"stream.first_bimodal_share", s.FirstBimodalShare, 0, 1},
		{"stream.chunk_bimodal_share", s.ChunkBimodalShare, 0, 1},
		{"stream.http_error_ratio", s.HTTPErrorRatio, 0, 1},
		{"stream.http_error_after_s", s.HTTPErrorAfterS, 0, 3600},
	} {
		if err := checkFloat(f.n, f.v, f.lo, f.hi); err != nil {
			return err
		}
	}
	if (s.ChunksMin == 0) != (s.ChunksMax == 0) {
		return badRequest("invalid_profile", "stream.chunks_min and stream.chunks_max must be set together or both 0")
	}
	if s.ChunksMin > 0 && s.ChunksMin > s.ChunksMax {
		return badRequest("invalid_profile", "stream.chunks_min must be <= stream.chunks_max")
	}
	switch s.Finish {
	case "stop", "length", "tool_calls", "content_filter":
	default:
		return badRequest("invalid_profile", "stream.finish must be stop|length|tool_calls|content_filter")
	}
	switch s.ErrorStyle {
	case "openai", "anthropic":
	default:
		return badRequest("invalid_profile", "stream.error_style must be openai|anthropic")
	}
	if err := checkFloat("drift_ms_per_sec", p.DriftMsPerSec, 0, 10000); err != nil {
		return err
	}
	if err := checkFloat("changepoint_after_s", p.ChangepointAfterS, 0, 3600); err != nil {
		return err
	}
	if err := checkInt("changepoint_delta_ms", p.ChangepointDeltaMs, -60000, 60000); err != nil {
		return err
	}
	if err := checkFloat("spike_period_s", p.SpikePeriodS, 0, 3600); err != nil {
		return err
	}
	if err := checkInt("spike_ms", p.SpikeMs, 0, 60000); err != nil {
		return err
	}
	if err := checkInt("spike_window_ms", p.SpikeWindowMs, 0, 3600000); err != nil {
		return err
	}
	return nil
}

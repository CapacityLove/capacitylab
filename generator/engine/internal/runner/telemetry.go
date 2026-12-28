package runner

import (
	"crypto/tls"
	"encoding/hex"
	"os"
	"strconv"
	"strings"
	"time"

	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/summary"
	"capacitylab.dev/engine/internal/telemetry"
)

// otlpClose — сколько в конце ждать отправки остатка OTLP; после команды stop — меньше: сводка уходит за ≤ 10 s.
const (
	otlpClose       = 3 * time.Second
	otlpCloseOnStop = time.Second
)

// newTelemetry — экспорт OTLP плана: заголовки — значения слотов секретов задания.
func newTelemetry(o Options, p *plan.Plan, runID string, secrets map[string]string) *telemetry.Exporter {
	t := p.Telemetry
	headers := map[string]string{}
	for _, h := range t.OTLP.Headers {
		headers[h.Name] = secrets[h.Env]
	}
	// Корни TLS — те же, что у цели (корпоративный CA офлайн-входа), но без клиентского сертификата mTLS цели.
	var roots *tls.Config
	if o.TLSConfig != nil && o.TLSConfig.RootCAs != nil {
		roots = &tls.Config{RootCAs: o.TLSConfig.RootCAs.Clone(), MinVersion: tls.VersionTLS12}
	}
	return telemetry.New(telemetry.Config{Endpoint: t.OTLP.Endpoint, Headers: headers,
		ExportRatio: t.Traces.ExportRatio, PropagateSampled: t.Traces.PropagateSampled, RunID: runID,
		Region: os.Getenv("FLY_REGION"), Machine: os.Getenv("FLY_MACHINE_ID"), Policy: o.Policy, TLS: roots,
		Transport: o.OTLPTransport, Logf: o.Logf})
}

// spanOf — span id запроса из его traceparent («00-<trace>-<span>-<flags>»).
func spanOf(traceparent string) (span [8]byte) {
	parts := strings.Split(traceparent, "-")
	if len(parts) == 4 {
		_, _ = hex.Decode(span[:], []byte(parts[2]))
	}
	return span
}

// exportRequest отдаёт ответ шага экспорту OTLP.
func (it *iteration) exportRequest(info sentInfo, req *summary.Request) {
	r := it.r
	if r.tel == nil {
		return
	}
	op := &r.plan.Operations[req.Step]
	stage := ""
	if req.Stage >= 0 {
		stage = r.stages[req.Stage].ID
	}
	errType := req.Reason
	if errType == "" {
		errType = strconv.Itoa(req.Status)
	}
	r.tel.Record(telemetry.Request{Method: op.Method, Host: info.host, Template: op.Path,
		Workflow: it.sc.id, Step: op.ID, Stage: stage, Status: req.Status, Failed: req.Failed, ErrorType: errType,
		Start: info.wall, Duration: req.Actual, Intended: req.Intended, DNS: req.Timing.DNS,
		Connect: req.Timing.Connect, TLS: req.Timing.TLS, TTFB: req.Timing.TTFB, Trace: req.TraceID, Span: info.span})
}

// telemetrySecond — секунда экспорта: самоконтроль и порог медленного span (p99 ответов последних секунд).
func (r *runner) telemetrySecond(sec int, s summary.SelfSample) {
	if r.tel == nil {
		return
	}
	_, _, p99 := r.col.Progress(sec+1, progressRecent)
	r.tel.SetSlow(time.Duration(p99 * float64(time.Millisecond)))
	r.tel.Second(s.CPUPct, s.RSSMB, s.SchedP99Ms, r.inFlight.Load())
}

// finishTelemetry шлёт span прогона со span ступеней и кладёт итог экспорта в сводку.
func (r *runner) finishTelemetry(s *summary.Summary, duration time.Duration) {
	end := r.haltedReason()
	if end == "" {
		end = "completed"
	}
	r.tel.Finish(telemetry.RunMark(s, r.col.Stages(), r.start, duration, r.runID, end))
	wait := otlpClose
	if end == stopCommand {
		wait = otlpCloseOnStop
	}
	s.OTLP = r.tel.Close(wait)
}

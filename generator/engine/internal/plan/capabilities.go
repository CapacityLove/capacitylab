package plan

import "sort"

// Capabilities — поля плана, которые задействует прогон (`capabilities_used` в сводке, правило 6 design.md).
// Перечислены только необязательные возможности: по ним видно, чем клиенты пользуются, а чем нет.
func (p *Plan) Capabilities() []string {
	set := map[string]bool{}
	add := func(ok bool, name string) {
		if ok {
			set[name] = true
		}
	}
	add(p.Setup != nil, "setup")
	add(p.Teardown != nil, "teardown")
	add(len(p.Data) > 0, "data")
	add(len(p.Secrets) > 0, "secrets")
	add(len(p.InputSecretEnvironment) > 0, "inputSecretEnvironment")
	add(p.InsecureSkipTLSVerify, "insecureSkipTLSVerify")
	add(p.ExecutionSegment != "", "executionSegment")
	add(len(p.StopConditions) > 0 && string(p.StopConditions) != "null", "stopConditions")
	add(p.Correlation.TraceContext != "", "correlation.traceContext")
	add(p.AdaptiveHold != nil, "adaptiveHold")
	add(p.Search != nil, "search")
	for i := range p.Operations {
		o := &p.Operations[i]
		add(o.Body != nil && o.Body.Kind != "", "operations.body."+bodyKind(o.Body))
		add(len(o.ResponseChecks) > 0, "operations.responseChecks")
		add(o.BusinessRefusals != nil && len(*o.BusinessRefusals) > 0, "operations.businessRefusals")
	}
	for i := range p.Workflows {
		w := &p.Workflows[i]
		add(w.Arrivals.Kind != "", "arrivals."+w.Arrivals.Kind)
		add(w.Arrivals.Intervals == "poisson", "arrivals.poisson")
		add(w.Role == "background", "workflows.background")
		// search.Expand разворачивает полку нагрузочного workflow в ступени: это search, а не phases.
		add(len(w.Phases) > 1 && (p.Search == nil || w.Role == "background"), "workflows.phases")
		add(w.Role != "background" && w.Connections == "per-iteration", "connections.per-iteration")
		programCaps(&w.Program, add)
	}
	for _, r := range []*RoleWorkflow{p.Setup, p.Teardown} {
		if r != nil {
			programCaps(&r.Program, add)
		}
	}
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	sort.Strings(out)
	// Схема сводки допускает не больше 64 строк.
	if len(out) > MaxCapabilities {
		out = out[:MaxCapabilities]
	}
	return out
}

// MaxCapabilities — предел длины `capabilities_used` (shared/analysis/summary.ts).
const MaxCapabilities = 64

// bodyKinds — известные виды тела; прочие считаются как «other», чтобы строка из плана не попала в сводку.
var bodyKinds = map[string]bool{"json": true, "text": true, "urlencoded": true, "multipart": true}

func bodyKind(b *Body) string {
	if b == nil {
		return ""
	}
	if bodyKinds[b.Kind] {
		return b.Kind
	}
	return "other"
}

func programCaps(pr *Program, add func(bool, string)) {
	for i := range pr.Steps {
		stepCaps(&pr.Steps[i], add)
	}
	if pr.Program == nil {
		return
	}
	add(true, "program.structured")
	for _, w := range pr.Program.Workflows {
		for i := range w.Steps {
			n := &w.Steps[i]
			add(n.Kind == "call", "program.call")
			add(n.Kind == "wait", "program.wait")
			add(n.Controls.Repetition.Kind != "", "program.repetition")
			add(len(n.Controls.OnSuccess)+len(n.Controls.OnFailure) > 0, "program.actions")
			if n.Request != nil {
				stepCaps(n.Request, add)
			}
		}
	}
}

func stepCaps(s *Step, add func(bool, string)) {
	add(s.Stream != "", "steps.stream")
	add(s.Websocket.Set && s.Websocket.V != nil, "steps.websocket")
	add(s.Voice.Set && s.Voice.V != nil, "steps.voice")
	if o := s.Websocket.Object(); o != nil {
		_, media := o.Get("media")
		add(media, "steps.websocket.media")
	}
	add(s.TimeoutMilliseconds != nil, "steps.timeoutMilliseconds")
	add(len(s.SuccessCriteria) > 0, "steps.successCriteria")
	if s.Client != nil {
		add(s.Client.Pause != nil, "client.pause")
		add(s.Client.Retry != nil, "client.retry")
	}
}

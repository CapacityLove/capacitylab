package workflow

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/media"
	"capacitylab.dev/engine/internal/plan"
	"capacitylab.dev/engine/internal/session"
)

var setupRefRe = regexp.MustCompile(`^\$steps\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)$`)

const (
	querystringMaxBytes = 4096
	formMaxParts        = 64
	spanIDHexLength     = 16
	timeoutStatusCode   = 0
)

// exactFailureStatuses — статусы, которые отчёт называет точно (metric-names.js FAILURE_REASONS).
var exactFailureStatuses = map[int]bool{301: true, 302: true, 303: true, 307: true, 308: true,
	400: true, 401: true, 403: true, 404: true, 405: true, 408: true, 409: true, 410: true, 413: true,
	415: true, 422: true, 429: true, 500: true, 502: true, 503: true, 504: true}

// opTemplate — то, что все запросы операции отправляют одинаково (requestTemplate харнесса).
type opTemplate struct {
	op                *plan.Operation
	headers           []Header
	baggage           string
	bodySecrets       []*plan.Secret
	credentialHeaders map[string]bool
	readsBody         bool
	expected          map[int]bool
}

func headerIndex(hs []Header, name string) int {
	for i, h := range hs {
		if h.Name == name {
			return i
		}
	}
	return -1
}

// setHeader — headers[name] = value: точное имя заменяется на месте.
func setHeader(hs []Header, name, value string) []Header {
	if i := headerIndex(hs, name); i >= 0 {
		hs[i].Value = value
		return hs
	}
	return append(hs, Header{name, value})
}

func dropHeaders(hs []Header, drop func(lower string) bool) []Header {
	out := hs[:0]
	for _, h := range hs {
		if !drop(strings.ToLower(h.Name)) {
			out = append(out, h)
		}
	}
	return out
}

func (e *Engine) traceHeaders() map[string]bool {
	return map[string]bool{"traceparent": true, "tracestate": true, "baggage": true,
		strings.ToLower(e.plan.Correlation.LoadRunIDHeader): true}
}

func (e *Engine) template(op *plan.Operation) (*opTemplate, error) {
	if !strings.HasPrefix(op.Path, "/") {
		return nil, fmt.Errorf("plan: operation %q: path must start with \"/\"", op.ID)
	}
	t := &opTemplate{op: op, credentialHeaders: map[string]bool{}, expected: map[int]bool{}}
	for _, s := range op.ExpectedStatuses {
		t.expected[s] = true
	}
	if o := op.Headers.Object(); o != nil {
		for i, k := range o.Keys {
			s, _ := o.Vals[i].(string)
			t.headers = append(t.headers, Header{k, s})
		}
	}
	trace := e.traceHeaders()
	t.headers = dropHeaders(t.headers, func(l string) bool { return trace[l] })
	for i := range e.plan.Secrets {
		s := &e.plan.Secrets[i]
		if s.OperationID != op.ID {
			continue
		}
		if s.Placement.Kind != "header" {
			t.bodySecrets = append(t.bodySecrets, s)
			continue
		}
		name := strings.ToLower(s.Placement.Name)
		t.credentialHeaders[name] = true
		t.headers = dropHeaders(t.headers, func(l string) bool { return l == name })
		t.headers = append(t.headers, Header{s.Placement.Name, s.Placement.Prefix + e.opts.Secrets[s.Env]})
	}
	runID := e.opts.LoadRunID
	t.headers = setHeader(t.headers, e.plan.Correlation.LoadRunIDHeader, runID)
	ua := false
	for _, h := range t.headers {
		ua = ua || strings.ToLower(h.Name) == "user-agent"
	}
	if !ua {
		t.headers = append(t.headers, Header{"User-Agent", "capacitylab-run/" + runID})
	}
	t.baggage = "capacitylab.load_run_id=" + runID + ",capacitylab.operation_id=" + op.ID
	t.readsBody = len(op.ResponseChecks) > 0
	if op.BusinessRefusals != nil {
		for _, r := range *op.BusinessRefusals {
			t.readsBody = t.readsBody || r.Match != nil
		}
	}
	return t, nil
}

// target — запрос шага после параметров и замен (businessStepRequest).
type target struct {
	path        string
	headers     []Header
	cookies     []Header
	body        any
	requestPath *jsonv.Object
	// wsValues — значения уровня итерации для сессии WebSocket (session.Env.Values).
	wsValues map[string]any
	// streamValues — значения уровня итерации для потокового шага (session.Env.Values).
	streamValues map[string]any
}

// stepRequest — шаг, разобранный при загрузке.
type stepRequest struct {
	step         *plan.Step
	op           *opTemplate
	params       []*plan.Parameter
	paramExprs   []*expr
	replacements []*expr
	criteria     []*respSel // критерии простого шага и request.successCriteria
	outputs      []string
	outputSels   []*respSel // выходы простого шага
	outputExprs  []*expr    // выходы шага структурной программы
	readsBody    bool
	websocket    *session.Spec
	wsRefs       []string // ссылки уровня итерации сессии (Spec.References) и их выражения
	wsExprs      []*expr
	streamSpec   *session.StreamSpec
	voice        *media.VoiceSpec
	voiceClips   map[string][][]byte
	streamRefs   []string
	streamExprs  []*expr
}

var (
	placeholderRe = regexp.MustCompile(`\{[^}]+\}`)
	badSegmentRe  = regexp.MustCompile(`[/\\\r\n?#]`)
	cookieBadRe   = regexp.MustCompile(`[^\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]`)
)

// encodeURIComponent — как в JS.
func encodeURIComponent(s string) string {
	const hexd = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hexd[c>>4])
			b.WriteByte(hexd[c&15])
		}
	}
	return b.String()
}

// encodeQueryString — строка запроса по RFC 3986, как encodeQueryString харнесса: байты вне `query`
// и `%` без двух шестнадцатеричных цифр — в %XX; `&`, `=`, `+` и готовые %XX остаются как есть.
func encodeQueryString(s string) string {
	const hexd = "0123456789ABCDEF"
	isHex := func(c byte) bool { return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F' }
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		keep := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("-._~!$&'()*+,;=:@/?", c) >= 0
		if c == '%' {
			keep = i+2 < len(s) && isHex(s[i+1]) && isHex(s[i+2])
		}
		if keep {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hexd[c>>4])
			b.WriteByte(hexd[c&15])
		}
	}
	return b.String()
}

// decodeURIComponent — как в JS; ошибка — неверная последовательность.
func decodeURIComponent(s string) (string, error) {
	if !strings.Contains(s, "%") {
		return s, nil
	}
	var b []byte
	for i := 0; i < len(s); i++ {
		if s[i] != '%' {
			b = append(b, s[i])
			continue
		}
		if i+2 >= len(s) {
			return "", fmt.Errorf("URIError")
		}
		v, err := strconv.ParseUint(s[i+1:i+3], 16, 8)
		if err != nil {
			return "", fmt.Errorf("URIError")
		}
		b = append(b, byte(v))
		i += 2
	}
	out := string(b)
	if !utf8.ValidString(out) {
		return "", fmt.Errorf("URIError")
	}
	return out, nil
}

func decodeQueryPart(s string) string {
	d, err := decodeURIComponent(strings.ReplaceAll(s, "+", " "))
	if err != nil {
		return s
	}
	return d
}

// buildTarget — businessStepRequest харнесса.
func (sr *stepRequest) buildTarget(read func(*expr) (any, error)) (*target, error) {
	path := sr.op.op.Path
	t := &target{requestPath: jsonv.NewObject()}
	vals := make([]any, len(sr.params))
	got := make([]bool, len(sr.params))
	value := func(i int) (any, error) {
		if !got[i] {
			v, err := read(sr.paramExprs[i])
			if err != nil {
				return nil, err
			}
			vals[i], got[i] = v, true
		}
		return vals[i], nil
	}
	for i, p := range sr.params {
		if p.In != "path" {
			continue
		}
		v, err := value(i)
		if err != nil {
			return nil, err
		}
		ph := "{" + p.Name + "}"
		if !strings.Contains(path, ph) {
			return nil, plainErr("Unknown path placeholder: " + p.Name)
		}
		switch v.(type) {
		case string, float64:
		default:
			return nil, plainErr("value_rejected")
		}
		text := jsonv.JSString(v)
		if text == "" || text == "." || text == ".." || badSegmentRe.MatchString(text) {
			return nil, plainErr("value_rejected")
		}
		path = strings.ReplaceAll(path, ph, encodeURIComponent(text))
	}
	if placeholderRe.MatchString(path) {
		return nil, plainErr("Unfilled path placeholder")
	}
	queryParams := false
	for _, p := range sr.params {
		queryParams = queryParams || p.In == "query"
	}
	if queryParams {
		pathname, rawQuery, hasQuery := strings.Cut(path, "?")
		var query []string
		if hasQuery {
			for _, e := range strings.Split(rawQuery, "&") {
				if e != "" {
					query = append(query, e)
				}
			}
		}
		for i, p := range sr.params {
			if p.In != "query" {
				continue
			}
			v, err := value(i)
			if err != nil {
				return nil, err
			}
			text, err := parameterText(v)
			if err != nil {
				return nil, err
			}
			pair := encodeURIComponent(p.Name) + "=" + encodeURIComponent(text)
			index := -1
			for k, entry := range query {
				name, _, _ := strings.Cut(entry, "=")
				d, err := decodeURIComponent(strings.ReplaceAll(name, "+", " "))
				if err != nil {
					return nil, plainErr("URIError")
				}
				if d == p.Name {
					index = k
					break
				}
			}
			if index < 0 {
				query = append(query, pair)
			} else {
				query[index] = pair
			}
		}
		path = pathname + "?" + strings.Join(query, "&")
	}
	for i, p := range sr.params {
		if p.In != "querystring" {
			continue
		}
		v, err := value(i)
		if err != nil {
			return nil, err
		}
		s, ok := v.(string)
		if !ok || strings.ContainsAny(s, "#\r\n\x00") || len(s) > querystringMaxBytes {
			return nil, plainErr("value_rejected")
		}
		base, _, _ := strings.Cut(path, "?")
		path = base
		if s != "" {
			path += "?" + encodeQueryString(s)
		}
		break
	}
	for i, p := range sr.params {
		if p.In == "path" {
			v, _ := value(i)
			t.requestPath.Set(p.Name, v)
		}
	}
	for i, p := range sr.params {
		if p.In != "cookie" {
			continue
		}
		v, err := value(i)
		if err != nil {
			return nil, err
		}
		s, ok := v.(string)
		if !ok || cookieBadRe.MatchString(s) {
			return nil, plainErr("value_rejected")
		}
		t.cookies = setHeader(t.cookies, p.Name, s)
	}
	for i, p := range sr.params {
		if p.In != "header" {
			continue
		}
		v, err := value(i)
		if err != nil {
			return nil, err
		}
		s, err := parameterText(v)
		if err != nil {
			return nil, err
		}
		if strings.ContainsAny(s, "\r\n") {
			return nil, plainErr("value_rejected")
		}
		t.headers = setHeader(t.headers, p.Name, s)
	}
	t.path = path
	t.body = jsonv.Undefined
	if sr.op.op.Body != nil {
		t.body = sr.op.op.Body.Value.Value()
	}
	for k, rep := range sr.step.Replacements {
		if jsonv.IsUndefined(t.body) {
			return nil, plainErr("A replacement needs a body")
		}
		v, err := read(sr.replacements[k])
		if err != nil {
			return nil, err
		}
		body, err := jsonv.SetPointer(t.body, rep.Target, v)
		if err != nil {
			return nil, plainErr(err.Error())
		}
		t.body = body
	}
	if len(sr.wsRefs) > 0 {
		// Значение, которое не вычислилось, сессия не получает: ответ с ним пропускается, подпротокол — refused.
		t.wsValues = map[string]any{}
		for i, ex := range sr.wsExprs {
			if v, err := read(ex); err == nil && !jsonv.IsUndefined(v) {
				t.wsValues[sr.wsRefs[i]] = v
			}
		}
	}
	if len(sr.streamRefs) > 0 {
		t.streamValues = map[string]any{}
		for i, ex := range sr.streamExprs {
			if v, err := read(ex); err == nil && !jsonv.IsUndefined(v) {
				t.streamValues[sr.streamRefs[i]] = v
			}
		}
	}
	return t, nil
}

// parseTarget — origin цели: http(s) без учётных данных, пути, запроса и фрагмента (то же проверяет Worker).
func parseTarget(id, raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil ||
		(u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return nil, fmt.Errorf("plan: target %q must be an http(s) origin", id)
	}
	return u, nil
}

// urlOf — базовый URL цели операции и адрес запроса: база и путь шага. Адрес не на origin цели — ошибка.
func (r *run) urlOf(sr *stepRequest, t *target) (base, full string, err error) {
	deployment := sr.op.op.DeploymentID
	if deployment == "" {
		deployment = r.prog.deploymentID
	}
	origin := r.e.targets[deployment]
	if origin == nil {
		return "", "", plainErr("Unknown deploymentId: " + deployment)
	}
	base = r.e.plan.Targets[deployment]
	full = base + t.path
	u, err := url.Parse(full)
	if err != nil || u.Scheme != origin.Scheme || u.Host != origin.Host || u.User != nil {
		return "", "", plainErr("The request address is not on the target origin")
	}
	return base, full, nil
}

// sent — отправленный запрос и его ответ.
type sent struct {
	resp    *respView
	headers []Header
	cookies []Header
}

// send — отправка запроса операции (send харнесса); attempt — номер попытки с 1: у каждой свой span.
func (r *run) send(sr *stepRequest, t *target, step string, attempt int, timeout time.Duration, read bool) (*sent, error) {
	e := r.e
	tpl := sr.op
	op := tpl.op
	headers := append([]Header(nil), tpl.headers...)
	for _, h := range t.headers {
		headers = setHeader(headers, h.Name, h.Value)
	}
	trace := e.traceHeaders()
	headers = dropHeaders(headers, func(l string) bool { return l == "host" || trace[l] })
	headers = setHeader(headers, e.plan.Correlation.LoadRunIDHeader, e.opts.LoadRunID)
	jsonBody := t.body
	if jsonv.IsUndefined(jsonBody) && len(tpl.bodySecrets) > 0 && op.Body != nil {
		jsonBody = op.Body.Value.Value()
	}
	for _, s := range tpl.bodySecrets {
		var secret any = jsonv.Undefined
		if v, ok := e.opts.Secrets[s.Env]; ok {
			secret = v
		}
		b, err := jsonv.SetPointer(jsonBody, s.Placement.Pointer, secret)
		if err != nil {
			return nil, plainErr(err.Error())
		}
		jsonBody = b
	}
	var body []byte
	hasBody := false
	var textBody any = jsonv.Undefined
	kind := ""
	if op.Body != nil {
		kind = op.Body.Kind
	}
	switch kind {
	case "urlencoded", "multipart":
		parts := jsonBody
		if jsonv.IsUndefined(parts) {
			parts = op.Body.Value.Value()
		}
		contentType, b, err := encodeForm(kind, parts)
		if err != nil {
			return nil, err
		}
		headers = dropHeaders(headers, func(l string) bool { return l == "content-type" })
		headers = append(headers, Header{"Content-Type", contentType})
		body, hasBody = b, true
		if kind == "urlencoded" {
			textBody = string(b)
		}
	case "json":
		if s, ok := jsonv.Stringify(jsonBody); ok {
			body, hasBody, textBody = []byte(s), true, s
		}
	case "text":
		v := t.body
		if jsonv.IsUndefined(v) {
			v = op.Body.Value.Value()
		}
		s, err := parameterText(v)
		if err != nil {
			return nil, err
		}
		body, hasBody, textBody = []byte(s), true, s
	}
	spanSeed := r.it.TraceSeed + ":" + step
	if attempt > 1 {
		spanSeed += fmt.Sprintf(":attempt:%d", attempt)
	}
	span := sha256.Sum256([]byte(spanSeed))
	flags := "-01"
	if r.it.Unsampled {
		flags = "-00"
	}
	headers = append(headers, Header{"traceparent", "00-" + r.it.TraceID + "-" + hex.EncodeToString(span[:])[:spanIDHexLength] + flags})
	headers = setHeader(headers, "baggage", tpl.baggage+",capacitylab.stage_id="+r.phase)
	baseURL, fullURL, err := r.urlOf(sr, t)
	if err != nil {
		return nil, err
	}
	view := &requestView{url: fullURL, method: op.Method, path: t.requestPath,
		query: parseRequestQuery(t.path), header: r.visibleHeaders(tpl, headers)}
	switch {
	case len(tpl.bodySecrets) > 0 || r.prog.secretInputs:
		view.body = jsonv.Undefined
	case kind == "json":
		view.body = jsonBody
	default:
		view.body = textBody
	}
	cookies := r.jar.cookiesFor(view.url)
	for _, c := range t.cookies {
		cookies = setHeader(cookies, c.Name, c.Value)
	}
	readBody := tpl.readsBody || read
	req := &Request{Method: op.Method, URL: view.url, Header: headers, Cookies: cookies, Body: body,
		HasBody: hasBody, Timeout: timeout, ReadBody: readBody, Operation: op.ID, Step: step,
		Stream: sr.step.Stream != "", StreamHold: time.Duration(sr.step.StreamHoldMs) * time.Millisecond,
		StreamSpec: sr.streamSpec, StreamEnv: r.sessionEnv(t.streamValues), ExpectedStatuses: sr.op.expected,
		BaseURL:   baseURL,
		Websocket: sr.websocket, WebsocketEnv: r.sessionEnv(t.wsValues)}
	if sr.streamSpec != nil && len(sr.streamSpec.Commands) > 0 {
		req.OnHeaders = func(h http.Header) { r.jar.keepHeader(view.url, h) }
		req.CookiesFor = r.jar.cookiesForURL
	}
	r.mu.Unlock()
	resp, err := r.it.Sender.Send(r.ctx, req)
	r.mu.Lock()
	if err != nil {
		return nil, plainErr("send_failed")
	}
	if resp.Status > 0 {
		r.jar.keep(view.url, resp.Header)
	}
	rv := &respView{resp: resp, maxBytes: op.MaxResponseBytes, req: view, null: !readBody}
	if readBody {
		rv.body = string(resp.Body)
	}
	return &sent{resp: rv, headers: append([]Header(nil), headers...), cookies: append([]Header(nil), cookies...)}, nil
}

var secretHeaderRe = regexp.MustCompile(`(?i)(authorization|cookie|api[-_]?key|token|secret|password|traceparent|tracestate|baggage)`)

func (r *run) visibleHeaders(tpl *opTemplate, headers []Header) *jsonv.Object {
	o := jsonv.NewObject()
	for _, h := range headers {
		lower := strings.ToLower(h.Name)
		if tpl.credentialHeaders[lower] || r.holdsSecret(h.Value) || secretHeaderRe.MatchString(h.Name) {
			continue
		}
		o.Set(lower, h.Value)
	}
	return o
}

func (r *run) holdsSecret(value string) bool {
	check := func(env string) bool {
		s := r.e.opts.Secrets[env]
		return s != "" && strings.Contains(value, s)
	}
	for _, env := range r.e.plan.InputSecretEnvironment {
		if check(env) {
			return true
		}
	}
	for _, s := range r.e.plan.Secrets {
		if check(s.Env) {
			return true
		}
	}
	return false
}

func parseRequestQuery(path string) *jsonv.Object {
	o := jsonv.NewObject()
	_, query, _ := strings.Cut(path, "?")
	for _, pair := range strings.Split(query, "&") {
		if pair == "" {
			continue
		}
		name, value, _ := strings.Cut(pair, "=")
		key := decodeQueryPart(name)
		if _, ok := o.Get(key); !ok {
			o.Set(key, decodeQueryPart(value))
		}
	}
	return o
}

func formEncode(s string) string {
	enc := encodeURIComponent(s)
	var b strings.Builder
	for i := 0; i < len(enc); i++ {
		switch enc[i] {
		case '!', '\'', '(', ')', '*':
			fmt.Fprintf(&b, "%%%X", enc[i])
		default:
			b.WriteByte(enc[i])
		}
	}
	return strings.ReplaceAll(b.String(), "%20", "+")
}

// encodeForm — тело формы из списка {name, value}; файлы multipart — вне ядра (задача 14).
func encodeForm(kind string, parts any) (string, []byte, error) {
	list, ok := parts.([]any)
	if !ok || len(list) > formMaxParts {
		return "", nil, plainErr("form_rejected")
	}
	field := func(part any, key string) any {
		if o, ok := part.(*jsonv.Object); ok {
			if v, ok := o.Get(key); ok {
				return v
			}
		}
		return jsonv.Undefined
	}
	if kind == "urlencoded" {
		pairs := make([]string, 0, len(list))
		for _, part := range list {
			name, err := parameterText(field(part, "name"))
			if err != nil {
				return "", nil, err
			}
			value, err := parameterText(field(part, "value"))
			if err != nil {
				return "", nil, err
			}
			pairs = append(pairs, formEncode(name)+"="+formEncode(value))
		}
		return "application/x-www-form-urlencoded", []byte(strings.Join(pairs, "&")), nil
	}
	var random [16]byte
	_, _ = rand.Read(random[:])
	boundary := "capacitylab-" + hex.EncodeToString(random[:])
	var b strings.Builder
	for _, part := range list {
		name, ok := field(part, "name").(string)
		if !ok || strings.ContainsAny(name, "\x00\r\n\"\\") {
			return "", nil, plainErr("form_rejected")
		}
		if !jsonv.IsUndefined(field(part, "file")) {
			return "", nil, plainErr("fixture_unavailable")
		}
		value, err := parameterText(field(part, "value"))
		if err != nil {
			return "", nil, err
		}
		fmt.Fprintf(&b, "--%s\r\nContent-Disposition: form-data; name=\"%s\"\r\n\r\n%s\r\n", boundary, name, value)
	}
	fmt.Fprintf(&b, "--%s--\r\n", boundary)
	return "multipart/form-data; boundary=" + boundary, []byte(b.String()), nil
}

// statusFailureReason — класс неожиданного HTTP-статуса для отчёта (общий для шагов и commands[].send).
func statusFailureReason(status int) string {
	if exactFailureStatuses[status] {
		return strconv.Itoa(status)
	}
	switch {
	case status < 300:
		return "2xx"
	case status < 400:
		return "3xx"
	case status < 500:
		return "4xx"
	}
	return "5xx"
}

// streamFailure — явная причина провала потокового шага (sse-two-channel); "" — исход успешен.
func streamFailure(st *session.StreamResult) string {
	if st == nil {
		return ""
	}
	if st.LimitExceeded {
		return "stream_output_limit"
	}
	if st.AssertFailed {
		return "check"
	}
	switch st.End {
	case session.ClosedEarly:
		return "closed_early"
	case session.Refused:
		return "refused"
	case session.Timeout:
		return "timeout"
	case session.Error:
		if st.CommandStatus > 0 {
			return statusFailureReason(st.CommandStatus)
		}
		return "stream_error"
	case session.Broken:
		if st.CommandTransportErr {
			return "no_response"
		}
		return "stream_error"
	}
	return ""
}

// failureReason — класс провала запроса для отчёта.
func failureReason(tpl *opTemplate, resp *Response) string {
	if f := streamFailure(resp.Stream); f != "" {
		return f
	}
	if f := session.Failure(resp.End()); f != "" {
		return f
	}
	if resp.Status == timeoutStatusCode {
		if resp.TimedOut {
			return "timeout"
		}
		return "no_response"
	}
	if tpl.expected[resp.Status] {
		return "check"
	}
	return statusFailureReason(resp.Status)
}

// sessionEnv — что сессия получает от итерации: значения уровня итерации, место и барьер комнаты.
func (r *run) sessionEnv(values map[string]any) session.Env {
	env := session.Env{Values: values, Seat: -1}
	if room := r.it.Room; room != nil {
		env.Seat, env.Barrier = room.Seat(), room.Barrier
		if o, ok := room.(session.Observer); ok {
			env.Observe = o
		}
	}
	return env
}

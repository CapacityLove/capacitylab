package runner

import (
	"bytes"
	"cmp"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"capacitylab.dev/engine/internal/httpc"
	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/media"
	"capacitylab.dev/engine/internal/session"
	"capacitylab.dev/engine/internal/stop"
	"capacitylab.dev/engine/internal/summary"
	"capacitylab.dev/engine/internal/workflow"
)

// iteration — workflow.Sender и workflow.Recorder одной итерации поверх аренды httpc. Send отправляет и
// запоминает время запроса, Record по тому же *workflow.Response кладёт учёт в Collector. quiet — setup и
// teardown: без учёта и без детектора target_stop.
type iteration struct {
	r        *runner
	sc       *scenario
	stage    int
	intended time.Time
	lease    *httpc.Lease
	trace    [16]byte
	sampled  bool // флаг sampled в traceparent итерации
	quiet    bool
	live     *liveRoom // место комнаты поиска комнат: ответы HTTP и сессии идут в выборку errors ступени

	mu     sync.Mutex
	sends  int
	status int // статус последнего ответа (setup сообщает его при провале)
	// tooLarge — output больше предела у последнего запроса setup.
	tooLarge *summary.OutputLimit
	sent     map[*workflow.Response]sentInfo
}

// counted — итерация нагрузки: её запросы, сессии и медиа идут в учёт. setup, teardown (quiet) и фон — нет.
func (it *iteration) counted() bool {
	return !it.quiet && it.sc != nil && !it.sc.background
}

type sentInfo struct {
	at, sentAt, actual, intended time.Duration
	timing                       httpc.Timing
	tracked                      bool // отмечен RecordSent
	wall                         time.Time
	span                         [8]byte // span id из traceparent: клиентский span экспорта OTLP
	host                         string  // server.address экспорта OTLP: хост адреса, куда запрос ушёл
	bytesIn                      int64   // прочитано байт тела ответа
}

// Send — запрос шага. Ошибка — только когда запрос не собрался или прогон уже остановлен: такой запрос не
// учитывается. Нет ответа или таймаут — Response со Status 0.
func (it *iteration) Send(ctx context.Context, req *workflow.Request) (*workflow.Response, error) {
	// Отменённая ступень поиска не начинает новых запросов; уже летящий HTTP-запрос дорабатывает на родительском контексте.
	if it.r.search != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	// setup и teardown (sc == nil) идут на своём контексте: контекст нагрузки к teardown уже отменён (#777).
	requestCtx := ctx
	if it.r.search != nil && it.r.iterCtx != nil && it.sc != nil {
		requestCtx = it.r.iterCtx
	}
	var body io.Reader
	if req.HasBody {
		body = bytes.NewReader(req.Body)
	}
	hr, err := http.NewRequestWithContext(requestCtx, req.Method, req.URL, body)
	if err != nil {
		return nil, err
	}
	for _, h := range req.Header {
		hr.Header.Add(h.Name, h.Value)
	}
	if len(req.Cookies) > 0 {
		parts := make([]string, len(req.Cookies))
		for i, c := range req.Cookies {
			parts[i] = c.Name + "=" + c.Value
		}
		hr.Header.Set("Cookie", strings.Join(parts, "; "))
	}
	// Окно SLO ждёт ответ этого запроса (сессии и потоки учитываются по концу): момент отправки — от учёта.
	step, known := it.r.stepIndex[req.Operation]
	if !known {
		step = -1
	}
	counted := it.counted()
	tracked := known && counted && req.Websocket == nil && !req.Stream
	sent := time.Now()
	if tracked {
		sent = it.r.col.RecordSent(it.stage, it.r.start, step, it.sc.id)
	}
	if counted {
		it.r.reqInFlight.Add(1)
		defer it.r.reqInFlight.Add(-1)
		if it.stage >= 0 {
			it.r.hold.requestSent(it.stage, sent)
		}
	}
	resp, timing, rerr := it.exchange(ctx, req, hr, step, sent)
	if resp != nil && resp.Status == 0 && rerr != nil && classify(rerr) == stop.CertError {
		resp.NonRetryable = true
	}
	if resp == nil {
		// Прогон остановлен или истёк MAX_SECONDS: это не ответ цели.
		if tracked {
			it.r.col.RecordUnanswered(it.stage, sent.Sub(it.r.start), step, it.sc.id)
		}
		return nil, rerr
	}
	ended := time.Now()
	// Сессия WebSocket после апгрейда — HTTP-ответ (101), даже если сервер закрыл её раньше сценария.
	if resp.Status > 0 || (resp.Websocket != nil && resp.Websocket.Upgraded) {
		it.observe(hr.URL.Host, stop.Answered, sent, ended)
	} else {
		it.observe(hr.URL.Host, classify(rerr), sent, ended)
	}
	it.mu.Lock()
	it.status = resp.Status
	it.mu.Unlock()
	if !it.quiet {
		sentAt := sent.Sub(it.r.start)
		info := sentInfo{at: sentAt, sentAt: sentAt, actual: resp.Duration, timing: timing, tracked: tracked, wall: sent, bytesIn: resp.BytesIn}
		if it.r.tel != nil {
			info.span, info.host = spanOf(hr.Header.Get("traceparent")), hr.URL.Hostname()
		}
		if resp.Stream != nil || resp.Websocket != nil {
			// Сессия учитывается, когда закончилась: окно SLO её не пропустит.
			info.at = ended.Sub(it.r.start)
		}
		it.mu.Lock()
		info.intended = info.actual
		if it.sends == 0 {
			// Первый запрос итерации: intended — от планового момента тика, ожидание слота входит.
			info.intended = sent.Add(resp.Duration).Sub(it.intended)
		}
		it.sends++
		it.sent[resp] = info
		it.mu.Unlock()
	}
	return resp, nil
}

// exchange — сам обмен: сессия WebSocket, поток SSE или обычный запрос. nil — прогон остановлен (ошибка ctx);
// иначе ошибка транспорта идёт детектору target_stop.
func (it *iteration) exchange(ctx context.Context, req *workflow.Request, hr *http.Request, step int, sent time.Time) (*workflow.Response, httpc.Timing, error) {
	switch {
	case req.Websocket != nil:
		pool := it.lease.Pool()
		env := req.WebsocketEnv
		if req.Websocket.Media != nil {
			env.Media = it.mediaHook(req.URL, hr.Header, req.Step)
		}
		env.ReplyBound = it.r.col.ReplyBound(step)
		if it.counted() && step >= 0 && it.r.hold != nil {
			env.Observe = &holdReplies{Observer: env.Observe, h: it.r.hold, stage: it.stage, step: step}
		}
		ws, err := session.Websocket(ctx, session.Dialer{Dial: pool.SessionDial, TLS: pool.SessionTLS()},
			req.URL, hr.Header, req.Body, req.Websocket, env)
		if err != nil {
			if ws != nil && ws.End == session.Aborted {
				if roomCancelled(ctx) {
					ws.End = session.Cancelled // комнату отменил провал другого места
				}
				it.aborted(req.Operation, ws, nil, 0)
			}
			return nil, httpc.Timing{}, err
		}
		d := ws.Connect
		if !ws.Upgraded {
			d = ws.Session
		}
		return &workflow.Response{Status: ws.Status, Header: flatten(ws.Header), Duration: d, Websocket: ws,
			TimedOut: ws.End == session.Timeout}, httpc.Timing{}, ws.Err
	case req.Stream:
		if done := it.r.searchDone; done != nil {
			if err := cmp.Or(ctx.Err(), done.Err()); err != nil {
				return nil, httpc.Timing{}, err
			}
			var cancel context.CancelFunc
			ctx, cancel = context.WithCancel(ctx)
			defer cancel()
			defer context.AfterFunc(done, cancel)()
		}
		var streamID uint64
		var onFirst func(time.Duration)
		var onFirstText, onFirstTool func(time.Duration)
		if it.counted() && step >= 0 {
			streamID = it.r.hold.streamStart(it.stage, step, sent)
			if streamID != 0 {
				onFirst = func(d time.Duration) {
					it.r.hold.firstEvent(it.stage, step, streamID, d)
				}
				onFirstText = func(d time.Duration) {
					it.r.hold.firstOutput(summary.MetricFirstText, it.stage, step, d)
				}
				onFirstTool = func(d time.Duration) {
					it.r.hold.firstOutput(summary.MetricFirstTool, it.stage, step, d)
				}
			}
		}
		transportMode := ""
		if req.StreamSpec != nil {
			transportMode = req.StreamSpec.Transport
		}
		doStream := func(r *http.Request) (*http.Response, error) {
			return it.lease.StreamWithMode(r, transportMode)
		}
		var cmdDo func(*http.Request) (*http.Response, error)
		var onReply func(time.Duration, bool)
		if req.StreamSpec != nil && len(req.StreamSpec.Commands) > 0 {
			cmdDo = func(cr *http.Request) (*http.Response, error) {
				csent := time.Now()
				cresp, cerr := it.lease.DoNoClientTimeout(cr)
				cended := time.Now()
				if cresp != nil {
					it.observe(cr.URL.Host, stop.Answered, csent, cended)
				} else if cerr != nil && ctx.Err() == nil {
					it.observe(cr.URL.Host, classify(cerr), csent, cended)
				}
				return cresp, cerr
			}
			if it.counted() && step >= 0 && req.StreamSpec.HasCommandReply() {
				onReply = func(rd time.Duration, answered bool) {
					it.r.hold.streamReply(it.stage, step, sent, rd, answered)
				}
			}
		}
		res, st, d, err := session.StreamWithOptions(ctx, doStream, hr, req.StreamHold, req.Timeout,
			session.StreamOptions{
				Spec:             req.StreamSpec,
				Env:              req.StreamEnv,
				OnFirst:          onFirst,
				OnFirstText:      onFirstText,
				OnFirstTool:      onFirstTool,
				ExpectedStatuses: req.ExpectedStatuses,
				BaseURL:          req.BaseURL,
				OnHeaders:        req.OnHeaders,
				CookiesFor:       req.CookiesFor,
				CommandDo:        cmdDo,
				OnReply:          onReply,
			})
		if err != nil {
			aborted := ctx.Err() != nil
			it.r.hold.streamEnd(it.stage, step, streamID, false, aborted)
			if aborted {
				end := session.Aborted
				if roomCancelled(ctx) {
					end = session.Cancelled
				}
				it.aborted(req.Operation, nil, &session.StreamResult{End: end, Tokens: -1}, d)
				return nil, httpc.Timing{}, ctx.Err()
			}
			// До заголовков ответа: срок — timeout, иначе обрыв (stream_error).
			end := session.Broken
			if timedOut(err) {
				end = session.Timeout
			}
			return &workflow.Response{Duration: d, TimedOut: timedOut(err),
				Stream: &session.StreamResult{End: end, Tokens: -1}}, httpc.Timing{}, err
		}
		if ctx.Err() != nil {
			it.r.hold.streamEnd(it.stage, step, streamID, st.HasFirst, true)
			// Поток кончился, когда прогон или ступень поиска уже остановили: в сводку — только исходом, не как ответ.
			// Свой исход потока (done, held, timeout, error) остаётся; aborted — только обрыв чтения остановкой.
			if st.End == "" || st.End == session.Broken {
				st.End = session.Aborted
				if roomCancelled(ctx) {
					st.End = session.Cancelled
				}
			}
			it.aborted(req.Operation, nil, st, d)
			return nil, httpc.Timing{}, ctx.Err()
		}
		it.r.hold.streamEnd(it.stage, step, streamID, st.HasFirst, false)
		return &workflow.Response{Status: res.StatusCode, Header: flatten(res.Header), Duration: d, Stream: st},
			httpc.Timing{}, nil
	}
	baseCtx := hr.Context()
	if req.Timeout > 0 {
		reqCtx, cancel := context.WithTimeout(baseCtx, req.Timeout)
		defer cancel()
		hr = hr.WithContext(reqCtx)
	}
	limit, ok := it.r.bodyLimit[req.Operation]
	if !ok {
		limit = defaultBodyLimit
	}
	httpSent := time.Now()
	do := it.lease.DoDiscard
	if req.ReadBody {
		do = it.lease.Do
	}
	res, err := do(hr, limit)
	resp := &workflow.Response{Duration: time.Since(httpSent)}
	if res.Response != nil && err != nil && !res.Truncated && res.Response.StatusCode < 400 {
		// Успешный статус, но тело оборвалось или зависло: ответа шаг не получил (#773). Ответ с ошибкой судит его статус.
		if baseCtx.Err() != nil {
			return nil, res.Timing, err
		}
		resp.TimedOut, resp.BytesIn = timedOut(err), res.BytesIn
		return resp, res.Timing, &bodyError{err}
	}
	if res.Response != nil {
		resp.Status = res.Response.StatusCode
		resp.Header = flatten(res.Response.Header)
		resp.BytesIn, resp.Body = res.BytesIn, res.Body
		return resp, res.Timing, nil
	}
	if baseCtx.Err() != nil {
		return nil, res.Timing, err
	}
	resp.TimedOut = timedOut(err)
	return resp, res.Timing, err
}

// aborted учитывает сессию или поток, открытые в момент остановки прогона (End = Aborted): только в блоках
// websocket и stream, не как запрос. setup, teardown и фон их не считают.
func (it *iteration) aborted(op string, ws *session.WSResult, st *session.StreamResult, waited time.Duration) {
	if !it.counted() {
		return
	}
	step, ok := it.r.stepIndex[op]
	if !ok {
		step = -1
	}
	it.r.col.RecordAborted(it.stage, step, ws, st, waited)
}

// Record — учёт запроса, отправленного этой итерацией.
func (it *iteration) Record(rec workflow.Record) {
	if it.quiet {
		it.tooLarge = (*summary.OutputLimit)(rec.OutputLimit)
		return
	}
	it.mu.Lock()
	info, ok := it.sent[rec.Response]
	delete(it.sent, rec.Response)
	it.mu.Unlock()
	step, known := it.r.stepIndex[rec.Operation]
	if !ok || !known {
		return
	}
	if it.sc.background {
		it.r.col.RecordBackground(it.sc.id, info.actual, rec.Failed)
		return
	}
	resp := rec.Response
	req := summary.Request{Stage: it.stage, Step: step, Workflow: it.sc.id, At: info.at, SentAt: info.sentAt,
		Intended: info.intended, Actual: info.actual, Status: resp.Status, Failed: rec.Failed,
		Reason: rec.Reason, OutputLimit: (*summary.OutputLimit)(rec.OutputLimit), Timing: info.timing, TraceID: it.trace, Sampled: it.sampled, Sent: info.tracked, BytesIn: info.bytesIn}
	it.r.hold.requestAnswered(it.stage, time.Now())
	// Объявленный отказ — запрос со своим временем, без потока, сессии и кеша (recordRefusal харнесса).
	if !rec.Refused {
		req.Stream, req.WS, req.Cache, req.Voice = resp.Stream, resp.Websocket, cacheSource(resp.Header), resp.Voice
	}
	it.r.col.Record(req)
	it.r.hold.record(&req)
	if it.live != nil {
		it.live.record(rec.Failed)
	}
	it.exportRequest(info, &req)
}

var (
	hitStatus   = regexp.MustCompile(`(?i)^(hit|stale|updating)$`)
	vercelHit   = regexp.MustCompile(`(?i)^(hit|stale|prerender)$`)
	cacheStatus = regexp.MustCompile(`(?i);\s*hit\b`)
	xCacheHit   = regexp.MustCompile(`(?i)(^|[^a-z])hit\b`)
	cacheFwd    = regexp.MustCompile(`(?i);\s*fwd\s*=`)
	anyStatus   = regexp.MustCompile(`\S`)
)

// cacheSource — какой кеш отдал ответ по его заголовку (cacheSource харнесса): cloudflare, vercel,
// cache_status (RFC 9211), x_cache, age; summary.CacheMiss — кеш на пути есть, но ответил источник; "" — признаков
// кеша нет.
func cacheSource(headers []workflow.Header) string {
	values := func(name string) []string {
		var out []string
		for _, h := range headers {
			if strings.EqualFold(h.Name, name) {
				for _, part := range strings.Split(h.Value, ",") {
					out = append(out, strings.TrimSpace(part))
				}
			}
		}
		return out
	}
	has := func(name string, re *regexp.Regexp) bool {
		for _, v := range values(name) {
			if re.MatchString(v) {
				return true
			}
		}
		return false
	}
	switch {
	case has("Cf-Cache-Status", hitStatus):
		return "cloudflare"
	case has("X-Vercel-Cache", vercelHit):
		return "vercel"
	case has("Cache-Status", cacheStatus):
		return "cache_status"
	case has("X-Cache", xCacheHit):
		return "x_cache"
	}
	miss := has("Cf-Cache-Status", anyStatus) || has("X-Vercel-Cache", anyStatus) || has("Cache-Status", cacheFwd) ||
		has("X-Cache", anyStatus)
	for _, v := range values("Age") {
		if n, err := strconv.Atoi(leadingInt(v)); err == nil {
			if n > 0 {
				return "age"
			}
			miss = true // Age ставит только кеш; 0 — ответ только что от источника
		}
	}
	if miss {
		return summary.CacheMiss
	}
	return ""
}

// leadingInt — цифры в начале строки (как Number.parseInt).
func leadingInt(s string) string {
	end := 0
	for end < len(s) && (s[end] >= '0' && s[end] <= '9' || end == 0 && (s[end] == '-' || s[end] == '+')) {
		end++
	}
	return s[:end]
}

// observe отдаёт исход запроса детектору target_stop; сработавший детектор останавливает прогон. Адрес —
// хост:порт из URL (адрес соединения подменённому транспорту неизвестен).
func (it *iteration) observe(addr string, r stop.Result, sent, ended time.Time) {
	if it.quiet {
		return
	}
	if reason := it.r.det.Observe(addr, r, sent, ended); reason != stop.None {
		if reason == stop.NoResponse && it.r.search != nil {
			it.r.searchTargetStop()
		} else {
			it.r.halt(targetStop + string(reason))
		}
	}
}

// flatten — заголовки ответа в порядке имён (у map Go порядка нет).
func flatten(h http.Header) []workflow.Header {
	names := make([]string, 0, len(h))
	for k := range h {
		names = append(names, k)
	}
	sort.Strings(names)
	var out []workflow.Header
	for _, k := range names {
		for _, v := range h[k] {
			out = append(out, workflow.Header{Name: k, Value: v})
		}
	}
	return out
}

func timedOut(err error) bool {
	var ne net.Error
	return errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout())
}

// bodyError — заголовки ответа пришли, а тело не дочиталось: запрос неуспешен, но цель ответила.
type bodyError struct{ err error }

func (e *bodyError) Error() string { return e.err.Error() }
func (e *bodyError) Unwrap() error { return e.err }

// classify — исход неудачного запроса для детектора: чужой сертификат, запрещённый адрес, оборванное тело
// (цель отвечает) или нет ответа.
func classify(err error) stop.Result {
	var body *bodyError
	if errors.As(err, &body) {
		return stop.Answered
	}
	var verify *tls.CertificateVerificationError
	var unknown x509.UnknownAuthorityError
	var host x509.HostnameError
	var invalid x509.CertificateInvalidError
	var forbidden *httpc.ForbiddenAddressError
	switch {
	// Запрещённый частный адрес считается вместе с чужим сертификатом (CERT_ERROR_LIMIT): имя цели
	// указывает не на сервис клиента, мерить нечего.
	case errors.As(err, &verify), errors.As(err, &unknown), errors.As(err, &host), errors.As(err, &invalid),
		errors.As(err, &forbidden):
		return stop.CertError
	}
	return stop.NoAnswer
}

// mediaHook — медиа сессии (livekit-media): токен — GET path на origin сессии с её заголовками (Authorization,
// Cookie) через соединения итерации; участник LiveKit идёт до конца сессии, итог — в сводку ступени.
func (it *iteration) mediaHook(base string, header http.Header, step string) func(context.Context, *media.Spec, string, func(string)) func() {
	h := http.Header{}
	for k, vs := range header {
		switch lk := strings.ToLower(k); {
		case lk == "upgrade" || lk == "connection" || strings.HasPrefix(lk, "sec-websocket-") || lk == "content-type":
		default:
			h[k] = vs
		}
	}
	if u, err := url.Parse(base); err == nil {
		base = u.Scheme + "://" + u.Host
	}
	return func(ctx context.Context, spec *media.Spec, path string, fail func(string)) func() {
		token := func(ctx context.Context) (string, string, error) {
			if path == "" {
				return "", "", errors.New("media: token path did not compute")
			}
			hr, err := http.NewRequestWithContext(ctx, http.MethodGet, base+path, nil)
			if err != nil {
				return "", "", err
			}
			hr.Header = h.Clone()
			hr.Header.Set("Accept", "application/json")
			res, err := it.lease.Do(hr, 64<<10)
			if err != nil || res.Response == nil {
				return "", "", errors.New("media: token request failed")
			}
			if res.Response.StatusCode != http.StatusOK {
				return "", "", fmt.Errorf("media: token request status %d", res.Response.StatusCode)
			}
			doc, err := jsonv.Parse(res.Body)
			if err != nil {
				return "", "", errors.New("media: token response is not JSON")
			}
			tok, _ := jsonv.ResolvePointer(doc, spec.TokenPointer)
			text, _ := tok.(string)
			addr := spec.URL
			if spec.URLPointer != "" {
				v, _ := jsonv.ResolvePointer(doc, spec.URLPointer)
				addr, _ = v.(string)
			}
			return addr, text, nil
		}
		req := media.Request{Step: step, Host: spec.Host, Publish: spec.Publish, Video: spec.Video, Subscribe: spec.Subscribe, Server: spec.Server, Token: token}
		ctx, cancel := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() {
			defer close(done)
			res := media.Run(ctx, it.r.o.Media, req, fail)
			if it.counted() {
				it.r.col.RecordMedia(it.stage, &res)
			}
		}()
		return func() {
			cancel()
			<-done
		}
	}
}

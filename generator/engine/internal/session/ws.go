// Package session — долгие сессии шага (design.md, «Долгие сессии»): WebSocket (gorilla, буферы 512/512) и
// поток SSE (net/http, bufio 512). Как сессия закончилась, задаёт одно значение End, текст сообщений и событий нигде не хранится.
package session

import (
	"context"
	"crypto/tls"
	"errors"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/gorilla/websocket"

	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/media"
)

// Как закончилась сессия или поток (`end` харнесса).
const (
	Done        = "done"         // всё прошло (WebSocket) или сервер закрыл поток (SSE)
	Timeout     = "timeout"      // ответ не пришёл вовремя или поток упёрся в срок клиента
	ClosedEarly = "closed_early" // сервер закрыл WebSocket раньше сценария
	Refused     = "refused"      // нет апгрейда до 101: о причине говорит статус
	Held        = "held"         // лента дошла до своего hold
	Broken      = "broken"       // ошибка чтения потока
	Error       = "error"        // сервер прислал событие ошибки
	Aborted     = "aborted"      // прогон остановлен (срок MAX_SECONDS, stop) при открытой сессии: не вина цели
	RoomWait    = "room_wait"    // не дождался остальных мест комнаты у барьера
	Cancelled   = "cancelled"    // комнату отменил провал другого участника: не провал и не таймаут цели
	MediaFailed = "media"        // провалилось медиа сессии (livekit-media): причина — WSResult.MediaFail
)

// Failure — причина провала для отчёта по тому, как закончилась сессия (END_FAILURES харнесса); "" — хорошо.
func Failure(end string) string {
	switch end {
	case Error, Broken:
		return "stream_error"
	case Timeout:
		return "timeout"
	case ClosedEarly:
		return "closed_early"
	case RoomWait:
		return "room_wait"
	case MediaFailed:
		return "media"
	}
	return ""
}

// Пределы сессии: входящее сообщение и срок одной записи.
const (
	MaxMessageBytes = 1 << 20
	WriteTimeout    = 10 * time.Second
)

// WSResult — итог сессии WebSocket. Connect — время рукопожатия (0 — апгрейда не было), Replies — время от
// сообщения (или измеряемого ответа) до его ответа, Received — входящих сообщений (при кодеке — и бинарных).
type WSResult struct {
	Status   int
	Header   http.Header
	Connect  time.Duration
	Replies  []time.Duration
	Received int64
	Session  time.Duration
	End      string
	Upgraded bool // апгрейд до 101 был
	// Undecoded — кадров, которые при кодеке не раскодировались (или пришли текстом); AnswerSkipped — ответов,
	// значение которых не вычислилось; AnswerUnanswered — ходов (сообщений и измеряемых ответов) без ответа сервера.
	Undecoded, AnswerSkipped, AnswerUnanswered int64
	// Tally — счётчики входящих сообщений по именам условий `tally`.
	Tally map[string]int64
	// Step — stepId шага; Moves — ходы с именем (ws-named-moves): отправлено, ответы, без ответа в срок.
	Step  string
	Moves map[string]*Move
	// Err — почему не открылась (для детектора target_stop: чужой сертификат, запрещённый адрес).
	Err error
	// MediaFail — причина провала медиа (token, connect, ice, disconnected, no_media) при End = media.
	MediaFail string
}

// Move — ход с именем за сессию: отправлено с ожиданием ответа, время ответов, без ответа в срок.
type Move struct {
	Sent, Unanswered int64
	Replies          []time.Duration
}

// move — учёт хода name сессии ("" — без имени: nil).
func (r *WSResult) move(name string) *Move { return moveOf(&r.Moves, name) }

func moveOf(moves *map[string]*Move, name string) *Move {
	if name == "" {
		return nil
	}
	if *moves == nil {
		*moves = map[string]*Move{}
	}
	m := (*moves)[name]
	if m == nil {
		m = &Move{}
		(*moves)[name] = m
	}
	return m
}

// Dialer — как открыть сессию: TCP (с запретом частных адресов и кешем DNS) и TLS-настройки сценария.
type Dialer struct {
	Dial func(ctx context.Context, network, addr string) (net.Conn, error)
	TLS  *tls.Config
}

// Env — что сессия получает от итерации: значения уровня итерации (`$inputs`, `$steps`, `$room.*`), место в
// комнате (-1 — без комнаты) и барьер комнаты (канал закрывается, когда все места с этим барьером дошли до него).
type Env struct {
	Values  map[string]any
	Seat    int
	Barrier func(name string) <-chan struct{}
	// Observe — живой учёт сессии поиском комнат (room-search): открытие, ответы и неотвеченные ходы с моментом
	// отправки; nil — без него.
	Observe Observer
	// ReplyBound — самый широкий порог reply_pXX шага: ход, который ждал дольше, — неотвеченный для каждого условия,
	// даже если сессия кончилась раньше его таймаута; 0 — порога нет.
	ReplyBound time.Duration
	// Media открывает медиа сессии (livekit-media): GET токена по path с заголовками сессии и участник LiveKit до
	// отмены ctx; fail — провал медиа; stop закрывает его и ждёт итога. nil — медиа не открывается.
	Media func(ctx context.Context, spec *media.Spec, path string, fail func(reason string)) (stop func())
}

// Observer — живой учёт сессии: сессия открылась, отправлен ход с ожидаемым ответом, ответ на ход name (момент
// отправки и раунд-трип), ход без ответа в срок, ход, который сессия перестала ждать (кончилась раньше срока), принято
// сообщение (game-series). Каждый Sent закрывает ровно один Reply, Unanswered или Abandoned с тем же sent.
type Observer interface {
	Opened()
	Reply(name string, sent time.Time, d time.Duration)
	Unanswered(sent time.Time)
	Abandoned(sent time.Time)
	Sent(name string, sent time.Time)
	Received()
}

// sends — сообщения тела шага: элемент i — сообщение i (значение JSON).
func sends(body []byte) []any {
	if len(body) == 0 {
		return nil
	}
	v, err := jsonv.Parse(body)
	list, ok := v.([]any)
	if err != nil || !ok {
		return nil
	}
	return list
}

// tchar — символы HTTP token (RFC 9110): элемент Sec-WebSocket-Protocol.
func token(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("!#$%&'*+-.^_`|~", c) >= 0) {
			return false
		}
	}
	return true
}

// subprotocol — значение Sec-WebSocket-Protocol из элементов; false — элемент не вычислился или не token.
func subprotocol(spec *Spec, values map[string]any) (string, bool) {
	parts := make([]string, 0, len(spec.Subprotocol))
	for _, e := range spec.Subprotocol {
		v := any(e)
		if IterationRef(e) {
			var ok bool
			if v, ok = values[e]; !ok {
				return "", false
			}
		}
		text, ok := v.(string)
		if !ok {
			if f, isNum := v.(float64); isNum {
				text = jsonv.FormatNumber(f)
			}
		}
		if !token(text) {
			return "", false
		}
		parts = append(parts, text)
	}
	return strings.Join(parts, ", "), true
}

// Websocket — одна сессия (sendWebsocket харнесса). Отмена ctx (прогон остановлен) возвращает ошибку; если
// сессия к тому времени открылась, вместе с ошибкой приходит её итог с End = Aborted: сводка считает такие
// сессии отдельно, а не как ответы цели.
func Websocket(ctx context.Context, d Dialer, rawURL string, header http.Header, body []byte, spec *Spec, env Env) (*WSResult, error) {
	started := time.Now()
	res := &WSResult{Step: spec.Step}
	h := http.Header{}
	for k, vs := range header {
		if !strings.EqualFold(k, "Content-Type") {
			h[k] = vs
		}
	}
	if len(spec.Subprotocol) > 0 {
		value, ok := subprotocol(spec, env.Values)
		if !ok {
			// Значение подпротокола не вычислилось или не token: без рукопожатия.
			res.End, res.Session = Refused, time.Since(started)
			return res, nil
		}
		h.Set("Sec-WebSocket-Protocol", value)
	}
	dialer := websocket.Dialer{NetDialContext: d.Dial, TLSClientConfig: d.TLS, ReadBufferSize: 512,
		WriteBufferSize: 512, HandshakeTimeout: 60 * time.Second}
	conn, resp, err := dialer.DialContext(ctx, "ws"+strings.TrimPrefix(rawURL, "http"), h)
	if resp != nil {
		res.Status, res.Header = resp.StatusCode, resp.Header
		if resp.Body != nil {
			resp.Body.Close()
		}
	}
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		res.End, res.Session, res.Err = Refused, time.Since(started), err
		if !errors.Is(err, websocket.ErrBadHandshake) {
			res.Status = 0
		}
		return res, nil
	}
	res.Connect, res.Upgraded = time.Since(started), true
	if env.Observe != nil {
		env.Observe.Opened()
	}
	s := &sess{ctx: ctx, conn: conn, spec: spec, env: env, res: res, payloads: sends(body),
		st: &state{vars: map[string]any{}, values: env.Values}}
	if spec.Media != nil {
		s.mediaFail = make(chan string, 1)
	}
	end := s.run()
	if s.mediaStop != nil {
		s.mediaStop() // конец сессии закрывает медиа (cancelled), итог медиа записан до итога сессии
	}
	res.Session = time.Since(started)
	if ctx.Err() != nil && end == "" {
		res.End, res.Status = Aborted, 0
		return res, ctx.Err()
	}
	if end == "" {
		end = ClosedEarly
	}
	res.End = end
	if end != Done {
		// Апгрейд был, а ответа сессии нет: статус 0, причину называет End.
		res.Status = 0
	}
	return res, nil
}

// pending — измеряемый ответ, который ждёт ответа сервера.
type pending struct {
	name     string
	match    Match
	sent     time.Time
	deadline time.Time
}

// sess — одна открытая сессия: читатель сокета шлёт кадры в канал, а run — единственный писатель.
type sess struct {
	ctx      context.Context
	conn     *websocket.Conn
	spec     *Spec
	env      Env
	res      *WSResult
	payloads []any
	st       *state
	waiting  []pending
	answered int
	// mediaStop закрывает медиа сессии (nil — не открыто); mediaFail — его провал.
	mediaStop func()
	mediaFail chan string
}

// mediaPath — путь токена: литералы и значения уровня итерации; "" — значение не вычислилось (провал token).
func (s *sess) mediaPath() string {
	var b strings.Builder
	for _, part := range s.spec.Media.LiveKit.TokenPath {
		if !IterationRef(part) {
			b.WriteString(part)
			continue
		}
		v, ok := s.st.lookup(part)
		if !ok {
			return ""
		}
		switch t := v.(type) {
		case string:
			b.WriteString(url.PathEscape(t))
		case float64:
			b.WriteString(jsonv.FormatNumber(t))
		default:
			return ""
		}
	}
	return b.String()
}

// startMedia — первое сообщение media.when открывает медиа сессии.
func (s *sess) startMedia(f *Frame) {
	m := s.spec.Media
	if m == nil || s.mediaStop != nil || s.env.Media == nil || !s.st.matches(m.When, f) {
		return
	}
	fail := s.mediaFail
	s.mediaStop = s.env.Media(s.ctx, m.LiveKit, s.mediaPath(), func(reason string) {
		select {
		case fail <- reason:
		default:
		}
	})
}

type incoming struct {
	kind int
	data []byte
}

// frame раскодирует входящий кадр: при кодеке — бинарный кадр как сообщение receive; текст при кодеке и кадр,
// который не раскодировался, — Undecoded и ни с чем не сопоставляется (nil).
func (s *sess) frame(in incoming) *Frame {
	if s.spec.Codec == nil {
		return &Frame{Text: string(in.data)}
	}
	if in.kind != websocket.BinaryMessage {
		s.res.Undecoded++
		return nil
	}
	doc, err := s.spec.Codec.Decode(s.spec.Codec.Receive, in.data)
	if err != nil {
		s.res.Undecoded++
		return nil
	}
	return &Frame{Doc: doc, Decoded: true}
}

// write отправляет значение: при кодеке — бинарным кадром protobuf, иначе строка — как есть, прочее — JSON.
// skip — значение не закодировалось (ответ пропускается); ok — запись удалась.
func (s *sess) write(v any) (skip, ok bool) {
	kind, data := websocket.TextMessage, []byte(nil)
	if s.spec.Codec != nil {
		frame, err := s.spec.Codec.Encode(s.spec.Codec.Send, v)
		if err != nil {
			return true, true
		}
		kind, data = websocket.BinaryMessage, frame
	} else if text, isText := v.(string); isText {
		data = []byte(text)
	} else {
		data = []byte(jsonv.MustStringify(v))
	}
	// Собеседник, который перестал читать, не держит сессию вечно: запись не дольше WriteTimeout.
	_ = s.conn.SetWriteDeadline(time.Now().Add(WriteTimeout))
	return false, s.conn.WriteMessage(kind, data) == nil
}

func (s *sess) writeText(text string) bool {
	_ = s.conn.SetWriteDeadline(time.Now().Add(WriteTimeout))
	return s.conn.WriteMessage(websocket.TextMessage, []byte(text)) == nil
}

// due — ответ, отправка которого отложена (`after`).
type due struct {
	answer *Answer
	value  any
}

// answerNow отправляет значение ответа (узлы random — сейчас); false — запись не удалась.
func (s *sess) answerNow(a *Answer, value any) bool {
	v, ok := draw(value)
	if !ok || s.answered >= MaxAnswersSent {
		s.res.AnswerSkipped++
		return true
	}
	skip, written := s.write(v)
	if skip {
		s.res.AnswerSkipped++
		return true
	}
	s.answered++
	if written && len(a.Reply) > 0 {
		now := time.Now()
		s.waiting = append(s.waiting, pending{name: a.Name, match: a.Reply, sent: now, deadline: now.Add(a.ReplyTimeout)})
		if m := s.res.move(a.Name); m != nil {
			m.Sent++
		}
		s.sentMove(a.Name, now)
	}
	return written
}

func (s *sess) observe(name string, sent time.Time, d time.Duration) {
	if s.env.Observe != nil {
		s.env.Observe.Reply(name, sent, d)
	}
}

func (s *sess) sentMove(name string, sent time.Time) {
	if s.env.Observe != nil {
		s.env.Observe.Sent(name, sent)
	}
}

// missed — ход name не дождался ответа (answer_unanswered).
func (s *sess) missed(name string, sent time.Time) {
	s.res.AnswerUnanswered++
	if m := s.res.move(name); m != nil {
		m.Unanswered++
	}
	if s.env.Observe != nil {
		s.env.Observe.Unanswered(sent)
	}
}

// abandon — сессия кончилась: ходы, чей срок ещё не вышел, больше никто не ждёт.
func (s *sess) abandon() {
	s.expire(time.Now())
	for _, p := range s.waiting {
		s.dropped(p.name, p.sent)
	}
	s.waiting = nil
}

// dropped — ход name больше не ждут не по вине цели: неотвеченный, только если ждал дольше порога reply_pXX.
func (s *sess) dropped(name string, sent time.Time) {
	if s.env.ReplyBound > 0 && time.Since(sent) > s.env.ReplyBound {
		s.missed(name, sent)
	} else if s.env.Observe != nil {
		s.env.Observe.Abandoned(sent)
	}
}

// expire считает измеряемые ответы с истёкшим сроком (answer_unanswered).
func (s *sess) expire(now time.Time) {
	kept := s.waiting[:0]
	for _, p := range s.waiting {
		if now.After(p.deadline) {
			s.missed(p.name, p.sent)
		} else {
			kept = append(kept, p)
		}
	}
	s.waiting = kept
}

func (s *sess) forSeat(seats []int) bool {
	if seats == nil || s.env.Seat < 0 {
		return true
	}
	for _, seat := range seats {
		if seat == s.env.Seat {
			return true
		}
	}
	return false
}

// run ведёт сессию. Возвращает, как сценарий закончил сессию; "" — её закрыл сервер (или ошибка сокета).
func (s *sess) run() string {
	ctx, conn, spec, res := s.ctx, s.conn, s.spec, s.res
	// Остановка прогона закрывает сокет: запись и чтение в полёте возвращаются сразу.
	stopClose := context.AfterFunc(ctx, func() { conn.Close() })
	defer stopClose()
	// Входящее сообщение больше предела рвёт сессию (closed_early), а не память генератора.
	conn.SetReadLimit(MaxMessageBytes)
	messages := make(chan incoming, 16)
	done := make(chan struct{})
	defer close(done)
	go func() {
		defer close(messages)
		for {
			kind, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if kind == websocket.TextMessage || spec.Codec != nil && kind == websocket.BinaryMessage {
				select {
				case messages <- incoming{kind, data}:
				case <-ctx.Done():
					return
				}
			}
		}
	}()
	finish := func(end string) string {
		_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
			time.Now().Add(time.Second))
		conn.Close()
		for range messages {
		}
		s.abandon()
		return end
	}
	var heartbeat <-chan time.Time
	if spec.HeartbeatEvery > 0 {
		t := time.NewTicker(spec.HeartbeatEvery)
		defer t.Stop()
		heartbeat = t.C
	}
	later := make(chan due, 16)
	timer := time.NewTimer(time.Hour)
	timer.Stop()
	defer timer.Stop()
	var waiting Match
	var barrier <-chan struct{}
	var sentAt time.Time
	var moveName string // имя ожидаемого ответа сообщения ("" — без имени)
	expected, holding := false, false
	index := -1
	// unreplied — сессия кончается, а сообщение сценария ждёт ответа: из-за цели (срок вышел, она закрыла сокет) это
	// неотвеченный ход, из-за остановки прогона — нет.
	unreplied := func(target bool) {
		if waiting == nil || expected {
			return
		}
		if target {
			s.missed(moveName, sentAt)
		} else {
			s.dropped(moveName, sentAt)
		}
		waiting = nil
	}
	// next — следующий элемент сценария; false — сессия кончилась (всё прошло или запись не удалась).
	next := func() (string, bool) {
		for {
			index++
			waiting, holding, barrier = nil, false, nil
			timer.Stop()
			if index >= len(spec.Messages) {
				return Done, false
			}
			m := &spec.Messages[index]
			if !s.forSeat(m.Seats) {
				continue
			}
			switch {
			case m.Hold > 0: // hold сильнее ответа и ожидания: ничего не отправляется
				holding = true
				timer.Reset(m.Hold)
				return "", true
			case m.Barrier != "":
				if s.env.Barrier == nil {
					continue
				}
				barrier = s.env.Barrier(m.Barrier)
				timer.Reset(m.Timeout)
				return "", true
			case len(m.Expect) > 0:
				waiting, expected, sentAt = m.Expect, true, time.Now()
				timer.Reset(m.Timeout)
				return "", true
			}
			var payload any
			if index < len(s.payloads) {
				payload = s.payloads[index]
			}
			if _, ok := s.write(payload); !ok {
				return "", false
			}
			if len(m.Reply) > 0 {
				waiting, expected, sentAt, moveName = m.Reply, false, time.Now(), m.Name
				if mv := res.move(m.Name); mv != nil {
					mv.Sent++
				}
				s.sentMove(m.Name, sentAt)
				timer.Reset(m.Timeout)
				return "", true
			}
		}
	}
	if end, ok := next(); !ok {
		return finish(end)
	}
	for {
		select {
		case <-ctx.Done():
			unreplied(false)
			return finish("")
		case <-heartbeat:
			ok := true
			if spec.HeartbeatValue != nil {
				if v, rendered := s.st.render(spec.HeartbeatValue, nil); rendered {
					if v, rendered = draw(v); rendered {
						_, ok = s.write(v)
					}
				}
			} else {
				ok = s.writeText(spec.HeartbeatSend)
			}
			if !ok {
				unreplied(ctx.Err() == nil)
				return finish("")
			}
		case reason := <-s.mediaFail:
			res.MediaFail = reason
			unreplied(false)
			return finish(MediaFailed)
		case d := <-later:
			if !s.answerNow(d.answer, d.value) {
				unreplied(ctx.Err() == nil)
				return finish("")
			}
		case <-barrier:
			if end, ok := next(); !ok {
				return finish(end)
			}
		case <-timer.C:
			if holding {
				if end, ok := next(); !ok {
					return finish(end)
				}
				continue
			}
			if barrier != nil {
				return finish(RoomWait)
			}
			if waiting != nil {
				unreplied(true)
				return finish(Timeout)
			}
		case in, ok := <-messages:
			if !ok {
				conn.Close()
				unreplied(ctx.Err() == nil)
				s.abandon()
				return ""
			}
			res.Received++
			if s.env.Observe != nil {
				s.env.Observe.Received()
			}
			f := s.frame(in)
			if f == nil {
				continue
			}
			if end, ok := s.react(f, later, done); !ok {
				unreplied(ctx.Err() == nil)
				return finish(end)
			}
			if waiting != nil && s.st.matches(waiting, f) {
				if !expected {
					res.Replies = append(res.Replies, time.Since(sentAt))
					if mv := res.move(moveName); mv != nil {
						mv.Replies = append(mv.Replies, time.Since(sentAt))
					}
					s.observe(moveName, sentAt, time.Since(sentAt))
				}
				if end, ok := next(); !ok {
					return finish(end)
				}
			}
		}
	}
}

// react — всё, что делает входящее сообщение до текущего элемента: capture, tally, ответы на измеряемые ответы
// и правила answer по порядку. false — запись не удалась.
func (s *sess) react(f *Frame, later chan<- due, done <-chan struct{}) (string, bool) {
	for i := range s.spec.Captures {
		s.st.capture(&s.spec.Captures[i], f)
	}
	s.startMedia(f)
	for i := range s.spec.Tallies {
		if s.st.matches(s.spec.Tallies[i].Match, f) {
			if s.res.Tally == nil {
				s.res.Tally = map[string]int64{}
			}
			s.res.Tally[s.spec.Tallies[i].Name]++
		}
	}
	now := time.Now()
	s.expire(now)
	kept := s.waiting[:0]
	for _, p := range s.waiting {
		if s.st.matches(p.match, f) {
			s.res.Replies = append(s.res.Replies, now.Sub(p.sent))
			if m := s.res.move(p.name); m != nil {
				m.Replies = append(m.Replies, now.Sub(p.sent))
			}
			s.observe(p.name, p.sent, now.Sub(p.sent))
		} else {
			kept = append(kept, p)
		}
	}
	s.waiting = kept
	for i := range s.spec.Answers {
		a := &s.spec.Answers[i]
		if !s.st.matches(a.When, f) {
			continue
		}
		if a.Value == nil {
			// Готовый текст keepalive первого выпуска: на пинг сервера отвечаем, чего бы сценарий ни ждал.
			if !s.writeText(a.Send) {
				return "", false
			}
			continue
		}
		value, ok := s.st.render(a.Value, f)
		if !ok {
			s.res.AnswerSkipped++
			continue
		}
		if a.AfterMax > 0 {
			delay := a.AfterMin
			if a.AfterMax > a.AfterMin {
				delay += time.Duration(rand.Int64N(int64(a.AfterMax - a.AfterMin + 1)))
			}
			d := due{answer: a, value: value}
			// Закрытая к тому времени сессия — ответ отбрасывается.
			time.AfterFunc(delay, func() {
				select {
				case later <- d:
				case <-done:
				}
			})
			continue
		}
		if !s.answerNow(a, value) {
			return "", false
		}
	}
	return "", true
}

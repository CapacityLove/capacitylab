package session

import (
	"errors"
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/media"
	"capacitylab.dev/engine/internal/protobuf"
)

// Message — элемент сценария: отправить (и ждать ответ Reply), ждать сообщение сервера Expect, держать Hold или
// дождаться остальных мест комнаты у Barrier. Seats — места, которые его выполняют (nil — все).
type Message struct {
	// Name — имя хода (ws-named-moves): его ответы считаются ещё и по имени; "" — только в общих.
	Name          string
	Reply, Expect Match
	Barrier       string
	Timeout, Hold time.Duration
	Seats         []int
}

// Answer — ответ на подходящее сообщение сервера: готовый текст Send (keepalive первого выпуска) или шаблон Value,
// с задержкой [AfterMin, AfterMax] и замером ответа Reply за ReplyTimeout.
type Answer struct {
	Name               string // имя хода (ws-named-moves); "" — без имени
	When               Match
	Send               string
	Value              any
	AfterMin, AfterMax time.Duration
	Reply              Match
	ReplyTimeout       time.Duration
}

// Capture — запомнить значения по указателям подходящего сообщения в переменные сессии.
type Capture struct {
	When    Match
	OnFirst bool        // true: не перезаписывать уже захваченную переменную (`on: first` в потоке)
	Set     [][2]string // имя, указатель (или "$data" для потока)
}

// Tally — счётчик входящих сообщений по условию.
type Tally struct {
	Name  string
	Match Match
}

// Spec — сессия WebSocket шага (`websocket` шага плана).
type Spec struct {
	Step           string   // stepId шага: ходы по имени в сводке называют свой шаг
	Subprotocol    []string // элементы: литерал или ссылка уровня итерации ($inputs, $steps, $room.id)
	Codec          *protobuf.Schema
	HeartbeatEvery time.Duration
	HeartbeatSend  string
	HeartbeatValue any
	Captures       []Capture
	Tallies        []Tally
	Answers        []Answer
	Messages       []Message
	Media          *Media
}

// Media — медиа сессии (livekit-media): по первому сообщению сервера When участник берёт токен с авторизацией
// сессии и подключается к LiveKit; медиа идёт, пока идёт сессия.
type Media struct {
	When    Match
	LiveKit *media.Spec
}

// Пределы состояния сессии (load-websocket, «A session keeps state and answers by conditions»).
const (
	MaxVariables     = 32
	MaxVariableBytes = 4096
	MaxAnswersSent   = 1000
)

func matchOf(v any) (Match, error) {
	list, ok := v.([]any)
	if !ok {
		list = []any{v}
	}
	var m Match
	for _, item := range list {
		c, err := conditionOf(item)
		if err != nil {
			return nil, err
		}
		m = append(m, c)
	}
	if len(m) == 0 {
		return nil, errors.New("websocket: an empty match")
	}
	return m, nil
}

func conditionOf(v any) (Condition, error) {
	o, ok := v.(*jsonv.Object)
	if !ok {
		return Condition{}, errors.New("websocket: match is not an object")
	}
	str := func(key string) (*string, bool) {
		x, ok := o.Get(key)
		s, isStr := x.(string)
		return &s, ok && isStr
	}
	c := Condition{}
	switch {
	case has(o, "contains"):
		c.Contains, _ = str("contains")
		return c, nil
	case has(o, "exactly"):
		c.Exactly, _ = str("exactly")
		return c, nil
	case has(o, "pointer"):
		p, _ := str("pointer")
		c.Pointer, c.HasPointer = *p, true
	case has(o, "session"):
		p, _ := str("session")
		c.Session = *p
	default:
		return c, errors.New("websocket: match needs contains, exactly, pointer or session")
	}
	if v, ok := o.Get("present"); ok {
		b, isBool := v.(bool)
		if !isBool || !c.HasPointer {
			return c, errors.New("websocket: present is a boolean of a pointer condition")
		}
		c.Present = &b
	} else if v, ok := o.Get("in"); ok {
		list, isList := v.([]any)
		if !isList {
			return c, errors.New("websocket: in is a list")
		}
		c.In, c.HasIn = list, true
	} else if v, ok := o.Get("equals"); ok {
		c.Equals = v
	} else if c.Session != "" {
		return c, errors.New("websocket: a session condition needs equals or in")
	}
	return c, nil
}

func has(o *jsonv.Object, key string) bool { _, ok := o.Get(key); return ok }

func millis(o *jsonv.Object, key string) time.Duration {
	v, _ := o.Get(key)
	f, _ := v.(float64)
	return time.Duration(f * float64(time.Millisecond))
}

func optionalMatch(o *jsonv.Object, key string) (Match, error) {
	v, ok := o.Get(key)
	if !ok {
		return nil, nil
	}
	return matchOf(v)
}

// ParseSpec разбирает `websocket` шага плана; nil — шаг не WebSocket.
func ParseSpec(raw jsonv.Raw) (*Spec, error) {
	if !raw.Set || raw.V == nil {
		return nil, nil
	}
	o := raw.Object()
	if o == nil {
		return nil, errors.New("websocket: not an object")
	}
	s := &Spec{}
	switch v, _ := o.Get("subprotocol"); t := v.(type) {
	case string:
		s.Subprotocol = []string{t}
	case []any:
		for _, item := range t {
			text, _ := item.(string)
			s.Subprotocol = append(s.Subprotocol, text)
		}
	}
	if v, ok := o.Get("codec"); ok {
		co, _ := v.(*jsonv.Object)
		var pb any
		if co != nil {
			pb, _ = co.Get("protobuf")
		}
		pbo, _ := pb.(*jsonv.Object)
		schema, err := protobuf.Parse(pbo)
		if err != nil {
			return nil, err
		}
		s.Codec = schema
	}
	if v, ok := o.Get("heartbeat"); ok {
		hb, _ := v.(*jsonv.Object)
		if hb == nil {
			return nil, errors.New("websocket: heartbeat is not an object")
		}
		s.HeartbeatEvery = millis(hb, "everyMs")
		send, _ := hb.Get("send")
		s.HeartbeatSend, _ = send.(string)
		s.HeartbeatValue, _ = hb.Get("value")
	}
	if err := s.parseState(o); err != nil {
		return nil, err
	}
	if err := s.parseAnswers(o); err != nil {
		return nil, err
	}
	if v, ok := o.Get("media"); ok {
		mo, _ := v.(*jsonv.Object)
		if mo == nil {
			return nil, errors.New("websocket: media is not an object")
		}
		when, _ := mo.Get("when")
		m, err := matchOf(when)
		if err != nil {
			return nil, err
		}
		lkv, _ := mo.Get("livekit")
		lko, _ := lkv.(*jsonv.Object)
		lk, err := media.ParseSpec(lko)
		if err != nil {
			return nil, err
		}
		s.Media = &Media{When: m, LiveKit: lk}
	}
	v, _ := o.Get("messages")
	list, _ := v.([]any)
	if len(list) == 0 {
		return nil, errors.New("websocket: no messages")
	}
	for _, x := range list {
		mo, _ := x.(*jsonv.Object)
		if mo == nil {
			return nil, errors.New("websocket: message is not an object")
		}
		msg := Message{Timeout: millis(mo, "timeoutMs"), Hold: millis(mo, "holdMs")}
		var err error
		if msg.Reply, err = optionalMatch(mo, "reply"); err != nil {
			return nil, err
		}
		if msg.Expect, err = optionalMatch(mo, "expect"); err != nil {
			return nil, err
		}
		if n, ok := mo.Get("name"); ok {
			msg.Name, _ = n.(string)
		}
		if b, ok := mo.Get("barrier"); ok {
			msg.Barrier, _ = b.(string)
		}
		if seats, ok := mo.Get("seats"); ok {
			msg.Seats = intsOf(seats)
		}
		if msg.Hold <= 0 && msg.Timeout <= 0 {
			return nil, fmt.Errorf("websocket: message needs holdMs or timeoutMs")
		}
		s.Messages = append(s.Messages, msg)
	}
	return s, s.checkMoves()
}

// MaxMoves — имён ходов на шаг (ws-named-moves).
const MaxMoves = 16

var moveName = regexp.MustCompile(`^[a-z][a-z0-9_]{0,31}$`)

// checkMoves — имена ходов: шаблон, только с reply, не больше MaxMoves разных на шаг.
func (s *Spec) checkMoves() error {
	names := map[string]bool{}
	check := func(name string, reply bool) error {
		if name == "" {
			return nil
		}
		if !moveName.MatchString(name) || !reply {
			return fmt.Errorf("engine_feature: websocket: move name %q needs [a-z][a-z0-9_]{0,31} and a reply", name)
		}
		names[name] = true
		return nil
	}
	for i := range s.Answers {
		if err := check(s.Answers[i].Name, len(s.Answers[i].Reply) > 0); err != nil {
			return err
		}
	}
	for i := range s.Messages {
		if err := check(s.Messages[i].Name, len(s.Messages[i].Reply) > 0); err != nil {
			return err
		}
	}
	if len(names) > MaxMoves {
		return fmt.Errorf("engine_feature: websocket: %d move names, at most %d a step", len(names), MaxMoves)
	}
	return nil
}

func intsOf(v any) []int {
	list, _ := v.([]any)
	out := []int{}
	for _, x := range list {
		f, _ := x.(float64)
		out = append(out, int(f))
	}
	return out
}

func (s *Spec) parseState(o *jsonv.Object) error {
	if v, ok := o.Get("capture"); ok {
		list, _ := v.([]any)
		for _, x := range list {
			co, _ := x.(*jsonv.Object)
			if co == nil {
				return errors.New("websocket: capture is not an object")
			}
			when, err := optionalMatch(co, "when")
			if err != nil {
				return err
			}
			c := Capture{When: when}
			set, _ := co.Get("set")
			so, _ := set.(*jsonv.Object)
			if so == nil {
				return errors.New("websocket: capture.set is not an object")
			}
			for _, name := range so.Keys {
				p, _ := so.Get(name)
				pointer, _ := p.(string)
				c.Set = append(c.Set, [2]string{name, pointer})
			}
			s.Captures = append(s.Captures, c)
		}
	}
	if v, ok := o.Get("tally"); ok {
		to, _ := v.(*jsonv.Object)
		if to == nil {
			return errors.New("websocket: tally is not an object")
		}
		for _, name := range to.Keys {
			raw, _ := to.Get(name)
			m, err := matchOf(raw)
			if err != nil {
				return err
			}
			s.Tallies = append(s.Tallies, Tally{Name: name, Match: m})
		}
	}
	return nil
}

func (s *Spec) parseAnswers(o *jsonv.Object) error {
	v, ok := o.Get("answers")
	if !ok {
		return nil
	}
	list, _ := v.([]any)
	for _, a := range list {
		ao, _ := a.(*jsonv.Object)
		if ao == nil {
			return errors.New("websocket: answer is not an object")
		}
		when, _ := ao.Get("when")
		m, err := matchOf(when)
		if err != nil {
			return err
		}
		ans := Answer{When: m}
		if n, ok := ao.Get("name"); ok {
			ans.Name, _ = n.(string)
		}
		send, _ := ao.Get("send")
		ans.Send, _ = send.(string)
		ans.Value, _ = ao.Get("value")
		if after, ok := ao.Get("after"); ok {
			af, _ := after.(*jsonv.Object)
			if af == nil {
				return errors.New("websocket: answer.after is not an object")
			}
			ans.AfterMin, ans.AfterMax = millis(af, "minMs"), millis(af, "maxMs")
		}
		if reply, ok := ao.Get("reply"); ok {
			ro, _ := reply.(*jsonv.Object)
			if ro == nil {
				return errors.New("websocket: answer.reply is not an object")
			}
			if ans.Reply, err = optionalMatch(ro, "match"); err != nil {
				return err
			}
			ans.ReplyTimeout = millis(ro, "timeoutMs")
		}
		s.Answers = append(s.Answers, ans)
	}
	return nil
}

// References — значения уровня итерации, которые сессия читает готовыми (Env.Values): `$inputs`, `$steps`,
// `$room.*` в шаблонах, условиях и подпротоколе. Их вычисляет workflow до открытия сессии.
func (s *Spec) References() []string {
	seen := map[string]bool{}
	var out []string
	var walk func(v any)
	walk = func(v any) {
		switch t := v.(type) {
		case string:
			if IterationRef(t) && !seen[t] {
				seen[t] = true
				out = append(out, t)
			}
		case []any:
			for _, x := range t {
				walk(x)
			}
		case *jsonv.Object:
			for _, k := range t.Keys {
				x, _ := t.Get(k)
				walk(x)
			}
		}
	}
	for _, e := range s.Subprotocol {
		walk(e)
	}
	matches := []Match{}
	for _, c := range s.Captures {
		matches = append(matches, c.When)
	}
	for _, t := range s.Tallies {
		matches = append(matches, t.Match)
	}
	for _, a := range s.Answers {
		matches = append(matches, a.When, a.Reply)
		walk(a.Value)
	}
	for _, m := range s.Messages {
		matches = append(matches, m.Reply, m.Expect)
	}
	if s.Media != nil {
		matches = append(matches, s.Media.When)
		for _, part := range s.Media.LiveKit.TokenPath {
			walk(part)
		}
	}
	for _, m := range matches {
		for _, c := range m {
			walk(c.Equals)
			walk(c.In)
		}
	}
	walk(s.HeartbeatValue)
	return out
}

// ReconnectSpec — параметры переподключения GET SSE с Last-Event-ID и retry:.
type ReconnectSpec struct {
	MaxAttempts  int
	Delay        time.Duration
	RespectRetry bool
	OnBroken     bool
	OnEOF        bool
}

// StreamSend — HTTP-команда внутри двухканального потока (`commands[].send`).
type StreamSend struct {
	Method   string
	Path     string
	Headers  [][2]string
	Body     any
	HasBody  bool
	Statuses map[int]bool
}

// StreamCommand — элемент `commands` двухканального потока: expect, send или hold.
type StreamCommand struct {
	Kind    string // "expect", "send", "hold"
	Expect  Match
	Send    *StreamSend
	Reply   Match
	Timeout time.Duration
	Hold    time.Duration
	Name    string
}

// StreamPricing — объявленная цена провайдера за 1M токенов (USD) для оценки стоимости потока.
type StreamPricing struct {
	InputPerMTok  *float64
	OutputPerMTok *float64
}

// StreamSpec — конфигурация потокового шага: формат, транспорт, reconnect, capture, error, expect, tally, pricing и commands.
type StreamSpec struct {
	Step       string // stepId шага для именованных ходов
	Format     string // "sse" или "ndjson"
	Pricing    *StreamPricing
	Transport  string // "", "auto", "http1", "h2-multiplex"
	Reconnect  *ReconnectSpec
	Captures   []Capture
	Errors     []Match
	Expects    []Match
	Tallies    []Tally
	Asserts    []StreamAssert
	Accumulate *StreamAccumulate
	Commands   []StreamCommand
}

// HasCommandReply — есть ли среди commands хотя бы одна команда send с reply.
func (s *StreamSpec) HasCommandReply() bool {
	if s == nil {
		return false
	}
	for i := range s.Commands {
		if s.Commands[i].Kind == "send" && len(s.Commands[i].Reply) > 0 {
			return true
		}
	}
	return false
}

// CommandsTotalTimeout — сумма сроков всех элементов commands (expect.timeout, send.timeout, hold).
func (s *StreamSpec) CommandsTotalTimeout() time.Duration {
	if s == nil {
		return 0
	}
	var sum time.Duration
	for i := range s.Commands {
		if s.Commands[i].Kind == "hold" {
			sum += s.Commands[i].Hold
		} else {
			sum += s.Commands[i].Timeout
		}
	}
	return sum
}

// ParseStreamSpec разбирает `streamConfig` шага плана для потокового шага формата `format` ("sse" или "ndjson").
func ParseStreamSpec(format string, raw jsonv.Raw) (*StreamSpec, error) {
	if format == "" {
		return nil, nil
	}
	if format != "sse" && format != "ndjson" {
		return nil, fmt.Errorf("stream: unknown format %q", format)
	}
	s := &StreamSpec{Format: format}
	if raw.V == nil {
		return s, nil
	}
	o, ok := raw.V.(*jsonv.Object)
	if !ok {
		return nil, errors.New("stream: streamConfig must be an object")
	}
	for _, key := range o.Keys {
		switch key {
		case "pricing", "transport", "reconnect", "capture", "error", "expect", "tally", "assert", "accumulate", "commands":
		default:
			return nil, fmt.Errorf("stream: unknown streamConfig field %q", key)
		}
	}
	if v, ok := o.Get("pricing"); ok {
		po, ok := v.(*jsonv.Object)
		if !ok {
			return nil, errors.New("stream: pricing must be an object")
		}
		pricing := &StreamPricing{}
		for _, key := range po.Keys {
			switch key {
			case "input_per_mtok", "output_per_mtok":
			default:
				return nil, fmt.Errorf("stream: unknown pricing field %q", key)
			}
		}
		price := func(key string) (*float64, error) {
			raw, ok := po.Get(key)
			if !ok {
				return nil, nil
			}
			f, ok := raw.(float64)
			if !ok || math.IsNaN(f) || math.IsInf(f, 0) || f < 0 || f > 100000 {
				return nil, fmt.Errorf("stream: pricing.%s must be a number 0..100000", key)
			}
			return &f, nil
		}
		var perr error
		if pricing.InputPerMTok, perr = price("input_per_mtok"); perr != nil {
			return nil, perr
		}
		if pricing.OutputPerMTok, perr = price("output_per_mtok"); perr != nil {
			return nil, perr
		}
		if pricing.InputPerMTok == nil && pricing.OutputPerMTok == nil {
			return nil, errors.New("stream: pricing needs input_per_mtok and/or output_per_mtok")
		}
		s.Pricing = pricing
	}
	if v, ok := o.Get("transport"); ok {
		tr, _ := v.(string)
		switch tr {
		case "auto", "http1", "h2-multiplex":
			s.Transport = tr
		default:
			return nil, fmt.Errorf("stream: unknown transport %q", tr)
		}
	}
	if v, ok := o.Get("reconnect"); ok {
		ro, ok := v.(*jsonv.Object)
		if !ok {
			return nil, errors.New("stream: reconnect must be an object")
		}
		if format != "sse" {
			return nil, errors.New("stream: reconnect applies only to format: sse")
		}
		rc := &ReconnectSpec{Delay: time.Second, RespectRetry: true}
		if ma, ok := ro.Get("maxAttempts"); ok {
			if f, ok := ma.(float64); ok && f >= 1 && f <= 20 && f == float64(int(f)) {
				rc.MaxAttempts = int(f)
			}
		}
		if rc.MaxAttempts < 1 {
			return nil, errors.New("stream: reconnect.maxAttempts must be 1..20")
		}
		if d := millis(ro, "delayMs"); d > 0 {
			if d > 60*time.Second {
				return nil, errors.New("stream: reconnect.delayMs must be 1..60000")
			}
			rc.Delay = d
		}
		if rr, ok := ro.Get("respectRetry"); ok {
			if b, ok := rr.(bool); ok {
				rc.RespectRetry = b
			}
		}
		if onVal, ok := ro.Get("on"); ok {
			list, ok := onVal.([]any)
			if !ok || len(list) == 0 {
				return nil, errors.New("stream: reconnect.on must be a non-empty list")
			}
			for _, item := range list {
				switch item {
				case "broken":
					rc.OnBroken = true
				case "eof":
					rc.OnEOF = true
				default:
					return nil, fmt.Errorf("stream: unknown reconnect.on value %v", item)
				}
			}
		} else {
			rc.OnBroken = true
		}
		s.Reconnect = rc
	}
	if v, ok := o.Get("capture"); ok {
		list, ok := v.([]any)
		if !ok {
			return nil, errors.New("stream: capture must be a list")
		}
		for _, item := range list {
			co, ok := item.(*jsonv.Object)
			if !ok {
				return nil, errors.New("stream: capture entry must be an object")
			}
			var capRule Capture
			if w, ok := co.Get("when"); ok {
				m, err := streamMatchOf(w, format)
				if err != nil {
					return nil, err
				}
				capRule.When = m
			}
			if on, ok := co.Get("on"); ok {
				onStr, _ := on.(string)
				switch onStr {
				case "first":
					capRule.OnFirst = true
				case "last", "":
				default:
					return nil, fmt.Errorf("stream: capture.on must be first or last, got %q", onStr)
				}
			}
			setVal, _ := co.Get("set")
			so, ok := setVal.(*jsonv.Object)
			if !ok || len(so.Keys) == 0 {
				return nil, errors.New("stream: capture.set must be a non-empty object")
			}
			for i, name := range so.Keys {
				src, ok := so.Vals[i].(string)
				if !ok {
					return nil, errors.New("stream: capture.set value must be a string")
				}
				capRule.Set = append(capRule.Set, [2]string{name, src})
			}
			s.Captures = append(s.Captures, capRule)
		}
	}
	parseList := func(key string) ([]Match, error) {
		v, ok := o.Get(key)
		if !ok {
			return nil, nil
		}
		list, ok := v.([]any)
		if !ok || len(list) == 0 {
			return nil, fmt.Errorf("stream: %s must be a non-empty list", key)
		}
		out := make([]Match, 0, len(list))
		for _, item := range list {
			m, err := streamMatchOf(item, format)
			if err != nil {
				return nil, err
			}
			out = append(out, m)
		}
		return out, nil
	}
	var err error
	if s.Errors, err = parseList("error"); err != nil {
		return nil, err
	}
	if s.Expects, err = parseList("expect"); err != nil {
		return nil, err
	}
	if v, ok := o.Get("tally"); ok {
		to, ok := v.(*jsonv.Object)
		if !ok {
			return nil, errors.New("stream: tally must be an object")
		}
		for i, name := range to.Keys {
			m, err := streamMatchOf(to.Vals[i], format)
			if err != nil {
				return nil, err
			}
			s.Tallies = append(s.Tallies, Tally{Name: name, Match: m})
		}
	}
	if v, ok := o.Get("assert"); ok {
		ass, err := parseStreamAsserts(v)
		if err != nil {
			return nil, err
		}
		s.Asserts = ass
	}
	if v, ok := o.Get("accumulate"); ok {
		acc, err := parseStreamAccumulate(v)
		if err != nil {
			return nil, err
		}
		s.Accumulate = acc
	}
	if v, ok := o.Get("commands"); ok {
		if s.Reconnect != nil {
			return nil, errors.New("stream: commands cannot be combined with reconnect")
		}
		if err := s.parseCommands(v, format); err != nil {
			return nil, err
		}
	}
	return s, nil
}

func (s *StreamSpec) parseCommands(raw any, format string) error {
	list, ok := raw.([]any)
	if !ok || len(list) == 0 || len(list) > 64 {
		return errors.New("stream: commands must have 1..64 entries")
	}
	moves := map[string]bool{}
	var total time.Duration
	for _, item := range list {
		co, ok := item.(*jsonv.Object)
		if !ok {
			return errors.New("stream: command entry must be an object")
		}
		var cmd StreamCommand
		switch {
		case has(co, "holdMs"):
			cmd.Kind = "hold"
			cmd.Hold = millis(co, "holdMs")
			if cmd.Hold <= 0 || cmd.Hold > 600*time.Second {
				return errors.New("stream: command holdMs must be 1..600000")
			}
			total += cmd.Hold
		case has(co, "expect"):
			cmd.Kind = "expect"
			ev, _ := co.Get("expect")
			m, err := streamMatchOf(ev, format)
			if err != nil {
				return err
			}
			cmd.Expect = m
			cmd.Timeout = millis(co, "timeoutMs")
			if cmd.Timeout == 0 {
				cmd.Timeout = 10 * time.Second
			}
			if cmd.Timeout < 0 || cmd.Timeout > 600*time.Second {
				return errors.New("stream: command expect timeoutMs must be 1..600000")
			}
			total += cmd.Timeout
		case has(co, "send"):
			cmd.Kind = "send"
			sv, _ := co.Get("send")
			so, ok := sv.(*jsonv.Object)
			if !ok {
				return errors.New("stream: command send must be an object")
			}
			snd := &StreamSend{Method: "POST", Statuses: map[int]bool{200: true, 201: true, 202: true, 204: true}}
			if mv, ok := so.Get("method"); ok {
				if ms, ok := mv.(string); ok && ms != "" {
					snd.Method = strings.ToUpper(ms)
				}
			}
			switch snd.Method {
			case "GET", "POST", "PUT", "PATCH", "DELETE":
			default:
				return fmt.Errorf("stream: unsupported command send method %q", snd.Method)
			}
			pv, _ := so.Get("path")
			ps, ok := pv.(string)
			if !ok || ps == "" {
				return errors.New("stream: command send.path must be a non-empty string")
			}
			snd.Path = ps
			if hv, ok := so.Get("headers"); ok {
				ho, ok := hv.(*jsonv.Object)
				if !ok {
					return errors.New("stream: command send.headers must be an object")
				}
				for i, k := range ho.Keys {
					sv, _ := scalarStringOf(ho.Vals[i])
					snd.Headers = append(snd.Headers, [2]string{k, sv})
				}
			}
			if bv, ok := so.Get("body"); ok {
				if snd.Method == "GET" {
					return errors.New("stream: command send.body is not allowed on GET")
				}
				snd.Body, snd.HasBody = bv, true
			}
			if stv, ok := so.Get("statuses"); ok {
				slist, ok := stv.([]any)
				if !ok || len(slist) == 0 {
					return errors.New("stream: command send.statuses must be a non-empty list")
				}
				snd.Statuses = map[int]bool{}
				for _, x := range slist {
					if f, ok := x.(float64); ok && f >= 100 && f <= 599 {
						snd.Statuses[int(f)] = true
					}
				}
			}
			cmd.Send = snd
			if rv, ok := co.Get("reply"); ok {
				m, err := streamMatchOf(rv, format)
				if err != nil {
					return err
				}
				cmd.Reply = m
			}
			cmd.Timeout = millis(co, "timeoutMs")
			if cmd.Timeout == 0 {
				cmd.Timeout = 10 * time.Second
			}
			if cmd.Timeout < 0 || cmd.Timeout > 600*time.Second {
				return errors.New("stream: command send timeoutMs must be 1..600000")
			}
			total += cmd.Timeout
			if nv, ok := co.Get("name"); ok {
				name, _ := nv.(string)
				if name != "" {
					if !moveName.MatchString(name) || len(cmd.Reply) == 0 {
						return fmt.Errorf("engine_feature: stream: move name %q needs [a-z][a-z0-9_]{0,31} and a reply", name)
					}
					cmd.Name = name
					moves[name] = true
				}
			}
		default:
			return errors.New("stream: command needs holdMs, expect or send")
		}
		s.Commands = append(s.Commands, cmd)
	}
	if len(moves) > MaxMoves {
		return fmt.Errorf("engine_feature: stream: %d move names, at most %d a step", len(moves), MaxMoves)
	}
	if total > 600*time.Second {
		return errors.New("stream: commands total timeout/hold exceeds 600s")
	}
	return nil
}

// streamMatchOf — однозначный StreamMatch: либо одиночное условие, либо объект {all: [...]}.
func streamMatchOf(v any, format string) (Match, error) {
	o, ok := v.(*jsonv.Object)
	if !ok {
		return nil, errors.New("stream: match must be an object")
	}
	if allVal, hasAll := o.Get("all"); hasAll {
		if len(o.Keys) != 1 {
			return nil, errors.New("stream: {all: [...]} cannot mix other keys")
		}
		list, ok := allVal.([]any)
		if !ok || len(list) == 0 {
			return nil, errors.New("stream: all must be a non-empty list")
		}
		m := make(Match, 0, len(list))
		for _, item := range list {
			c, err := streamConditionOf(item, format)
			if err != nil {
				return nil, err
			}
			m = append(m, c)
		}
		return m, nil
	}
	c, err := streamConditionOf(v, format)
	if err != nil {
		return nil, err
	}
	return Match{c}, nil
}

func streamConditionOf(v any, format string) (Condition, error) {
	o, ok := v.(*jsonv.Object)
	if !ok {
		return Condition{}, errors.New("stream: condition must be an object")
	}
	if ev, hasEv := o.Get("event"); hasEv {
		if len(o.Keys) != 1 {
			return Condition{}, errors.New("stream: event condition cannot mix other keys")
		}
		if format == "ndjson" {
			return Condition{}, errors.New("stream: event matching applies only to format: sse")
		}
		s, ok := ev.(string)
		if !ok || s == "" {
			return Condition{}, errors.New("stream: event must be a non-empty string")
		}
		return Condition{Event: s}, nil
	}
	return conditionOf(v)
}

// References — ссылки уровня итерации ($inputs.*, $steps.*) внутри условий и commands StreamSpec.
func (s *StreamSpec) References() []string {
	if s == nil {
		return nil
	}
	seen := map[string]bool{}
	var out []string
	addRef := func(ref string) {
		if IterationRef(ref) && !seen[ref] {
			seen[ref] = true
			out = append(out, ref)
		}
	}
	addString := func(text string) {
		if strings.HasPrefix(text, "$") {
			addRef(text)
			return
		}
		walkTemplate(text, true, nil, func(inner string) bool {
			if strings.HasPrefix(inner, "$") {
				addRef(inner)
			}
			return true
		})
	}
	var walk func(v any)
	walk = func(v any) {
		switch t := v.(type) {
		case string:
			addString(t)
		case []any:
			for _, x := range t {
				walk(x)
			}
		case *jsonv.Object:
			for _, v := range t.Vals {
				walk(v)
			}
		}
	}
	addMatch := func(m Match) {
		for _, c := range m {
			walk(c.Equals)
			walk(c.In)
		}
	}
	for _, c := range s.Captures {
		addMatch(c.When)
	}
	for _, m := range s.Errors {
		addMatch(m)
	}
	for _, m := range s.Expects {
		addMatch(m)
	}
	for _, t := range s.Tallies {
		addMatch(t.Match)
	}
	if s.Accumulate != nil {
		for _, r := range s.Accumulate.Text {
			addMatch(r.When)
		}
		for _, r := range s.Accumulate.Reasoning {
			addMatch(r.When)
		}
	}
	for i := range s.Commands {
		cmd := &s.Commands[i]
		addMatch(cmd.Expect)
		addMatch(cmd.Reply)
		if cmd.Send != nil {
			addString(cmd.Send.Path)
			for _, h := range cmd.Send.Headers {
				addString(h[1])
			}
			if cmd.Send.HasBody {
				walk(cmd.Send.Body)
			}
		}
	}
	return out
}

// IterationRef — ссылка уровня итерации: её значение известно до открытия сессии.
func IterationRef(s string) bool {
	return strings.HasPrefix(s, "$inputs.") || strings.HasPrefix(s, "$steps.") || strings.HasPrefix(s, "$room.")
}

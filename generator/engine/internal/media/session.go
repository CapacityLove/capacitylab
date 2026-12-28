package media

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"
)

// Events — что сообщает соединение; вызывается из горутин клиента.
type Events struct {
	// Published — сосед опубликовал трек (его ждут, кроме подписок сервера); Unpublished — трек снят или сосед ушёл
	// (не провал); Subscribed — трек соседа подписан; Unsubscribed — подписку снял сервер (не провал при подписках
	// сервера); Muted — сосед выключил или включил микрофон (выключенный трек молчит законно).
	Published    func(id string)
	Unpublished  func(id string)
	Subscribed   func(id string)
	Unsubscribed func(id string)
	Muted        func(id string, muted bool)
	// Video — трек id видео (зовётся до Published/Subscribed): его меряют отдельно и не ждут — LiveKit ставит видео
	// на паузу (аллокатор полосы), молчание видео не no_media.
	Video func(id string)
	// Packet — RTP-пакет подписанного трека: номер, метка времени, частота кодека, размер и время прихода.
	Packet func(id string, seq uint16, ts, clock uint32, size int, at time.Time)
	// Audio — полезная нагрузка Opus входящего аудиотрека (голосовой агент декодирует её); Ended — трек кончился.
	Audio        func(id string, payload []byte, at time.Time)
	Ended        func(id string)
	Disconnected func()
}

// Options — что делает участник: клип публикации (none — ничего), приём треков соседей и автоподписка (выключена,
// когда подписками управляет сервер игры: клиент принимает подписки, которые сервер инициирует сам).
type Options struct {
	Publish   string
	Video     string // VideoCamera — ещё и видео камеры
	Subscribe bool
	Auto      bool
	// Voice — голосовой агент: микрофонный трек публикуется, но кадры пишет сценарий реплик (WriteAudio).
	Voice bool
}

// Conn — установленное соединение участника (сигналинг, ICE, публикация уже прошли).
type Conn interface {
	BytesOut() int64
	RTT() time.Duration // 0 — неизвестен
	Close()
}

// Client подключает участника к серверу: сигналинг, публикация клипа и ICE; возвращается, когда медиа пошло.
type Client interface {
	Connect(ctx context.Context, url, token string, o Options, ev Events) (Conn, error)
}

// Ошибки подключения, которые клиент различает; прочие — провал connect.
var (
	ErrToken = errors.New("media: token rejected")
	ErrICE   = errors.New("media: ice failed")
)

func classify(err error) string {
	switch {
	case errors.Is(err, ErrToken):
		return FailToken
	case errors.Is(err, ErrICE):
		return FailICE
	}
	return FailConnect
}

// RefreshBefore — за сколько до exp токена берётся свежий (для переподключения).
const RefreshBefore = time.Minute

// expiry — exp JWT без проверки подписи; ноль — не прочитался.
func expiry(token string) time.Time {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return time.Time{}
	}
	payload, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return time.Time{}
	}
	var claims struct {
		Exp float64 `json:"exp"`
	}
	if json.Unmarshal(payload, &claims) != nil || claims.Exp <= 0 {
		return time.Time{}
	}
	return time.Unix(int64(claims.Exp), 0)
}

// tokens — последний адрес и токен; обновляются до истечения exp, переподключение берёт свежие.
type tokens struct {
	mu         sync.Mutex
	get        TokenFunc
	url, token string
}

func (t *tokens) fetch(ctx context.Context) (string, string, error) {
	u, tok, err := t.get(ctx)
	if err == nil && tok != "" {
		t.mu.Lock()
		t.url, t.token = u, tok
		t.mu.Unlock()
	}
	if err == nil && tok == "" {
		err = ErrToken
	}
	return u, tok, err
}

func (t *tokens) latest() (string, string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.url, t.token
}

// RefreshMin — не чаще этого берётся свежий токен.
const RefreshMin = 5 * time.Second

// refresh берёт свежий токен за RefreshBefore до exp текущего (не раньше половины срока и не чаще RefreshMin), пока
// не отменён ctx; новый токен с exp не позже прежнего останавливает обновление — сервер не продлевает.
func (t *tokens) refresh(ctx context.Context) {
	for {
		_, tok := t.latest()
		exp := expiry(tok)
		if exp.IsZero() {
			return
		}
		until := time.Until(exp)
		wait := max(until-RefreshBefore, until/2, RefreshMin)
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		if _, _, err := t.fetch(ctx); err != nil {
			return // переподключение без свежего токена провалится как disconnected
		}
		if _, next := t.latest(); !expiry(next).After(exp) {
			return
		}
	}
}

// Run держит участника до конца ctx (Cancelled) или провала: fail зовётся сразу, когда провал случился, чтобы
// сессия остановилась, а итог возвращается после закрытия соединения. Разрыв после подключения — одно
// переподключение со свежим токеном; не вышло — disconnected.
func Run(ctx context.Context, c Client, req Request, fail func(reason string)) Result {
	res := Result{Step: req.Step, FirstMs: -1}
	failWith := func(reason string) Result {
		res.Fail = reason
		fail(reason)
		return res
	}
	tk := &tokens{get: req.Token}
	url, token, err := tk.fetch(ctx)
	if err != nil {
		if ctx.Err() != nil {
			res.Cancelled = true
			return res
		}
		return failWith(FailToken)
	}
	if r := CheckURL(url, req.Host); r != "" {
		return failWith(r)
	}
	st := &state{tracks: map[string]*track{}, expected: map[string]time.Time{}, seen: map[string]bool{},
		received: map[string]bool{}, muted: map[string]bool{}, video: map[string]bool{}, subscribe: req.Subscribe || req.Server, server: req.Server}
	opts := Options{Publish: req.Publish, Video: req.Video, Subscribe: req.Subscribe || req.Server, Auto: req.Subscribe && !req.Server}
	start := time.Now()
	disc := make(chan struct{})
	conn, err := c.Connect(ctx, url, token, opts, st.events(disc))
	if err != nil {
		if ctx.Err() != nil {
			res.Cancelled = true
			return res
		}
		return failWith(classify(err))
	}
	connected := time.Now()
	res.Connected, res.ConnectMs = true, ms(connected.Sub(start))
	st.mu.Lock()
	st.connected = connected
	st.mu.Unlock()
	rctx, stopRefresh := context.WithCancel(ctx)
	defer stopRefresh()
	go tk.refresh(rctx)
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	var bytesOut int64
	reason := ""
loop:
	for {
		select {
		case <-ctx.Done():
			res.Cancelled = true
			break loop
		case <-disc:
			if res.Reconnects > 0 {
				reason = FailDisconnected
				break loop
			}
			res.Reconnects++
			bytesOut += conn.BytesOut()
			conn.Close()
			conn = nil // закрыто: ни BytesOut, ни RTT с него больше не берутся
			u, tok := tk.latest()
			if exp := expiry(tok); !exp.IsZero() && time.Until(exp) < RefreshBefore {
				if u, tok, err = tk.fetch(ctx); err != nil {
					reason = FailDisconnected
					break loop
				}
			}
			if CheckURL(u, req.Host) != "" {
				reason = FailDisconnected
				break loop
			}
			disc = make(chan struct{})
			next, err := c.Connect(ctx, u, tok, opts, st.events(disc))
			if err != nil {
				if ctx.Err() != nil {
					res.Cancelled = true
				} else {
					reason = FailDisconnected
				}
				break loop
			}
			conn = next // дальше его закрывает общий конец Run
		case now := <-tick.C:
			if st.silent(now) {
				reason = FailNoMedia
				break loop
			}
		}
	}
	if reason != "" {
		res.Fail = reason
		fail(reason)
	}
	if conn != nil {
		res.RTTMs = ms(conn.RTT())
		conn.Close()
		bytesOut += conn.BytesOut()
	}
	res.BytesOut = bytesOut
	res.Seconds = time.Since(connected).Seconds()
	st.fill(&res)
	return res
}

func ms(d time.Duration) float64 { return float64(d) / float64(time.Millisecond) }

type state struct {
	mu        sync.Mutex
	connected time.Time
	subscribe bool
	server    bool                 // подписки сервера: ждут только подписанные треки
	muted     map[string]bool      // выключенные соседями треки
	video     map[string]bool      // видеотреки: меряются отдельно, no_media по ним нет
	tracks    map[string]*track    // подписанные треки
	expected  map[string]time.Time // опубликованные соседями и ещё не снятые: когда опубликованы
	seen      map[string]bool      // все ожидавшиеся за участие (подписки сервера — только подписанные)
	received  map[string]bool      // треки, от которых пришёл пакет
	gone      []*track             // снятые и переподписанные: их счётчики остаются в итоге
	first     time.Time
}

// track — учёт входящего трека: потери по номерам RTP, джиттер RFC 3550.
type track struct {
	subscribed time.Time
	last       time.Time
	got        bool
	base, max  int64 // расширенные номера
	received   int64
	bytes      int64
	transit    float64
	jitter     float64 // в отсчётах кодека
	clock      uint32
	video      bool
}

func (s *state) events(disc chan struct{}) Events {
	var once sync.Once
	here := map[string]bool{} // подписанные в этом соединении
	return Events{
		Published: func(id string) {
			if s.server {
				return // опубликован, но не подписан сервером — не ждём
			}
			s.mu.Lock()
			if _, ok := s.expected[id]; !ok {
				s.expected[id] = time.Now()
			}
			s.seen[id] = true
			s.mu.Unlock()
		},
		Unpublished: func(id string) {
			s.mu.Lock()
			delete(s.expected, id)
			if t := s.tracks[id]; t != nil {
				s.gone = append(s.gone, t)
				delete(s.tracks, id)
			}
			s.mu.Unlock()
		},
		Subscribed: func(id string) {
			s.mu.Lock()
			if here[id] {
				s.mu.Unlock()
				return // о подписке сказали дважды (TrackSubscribed и первый пакет)
			}
			here[id] = true
			if _, ok := s.expected[id]; !ok {
				s.expected[id] = time.Now()
			}
			s.seen[id] = true
			if t := s.tracks[id]; t != nil {
				s.gone = append(s.gone, t) // переподписка (переподключение): номера RTP начинаются заново
			}
			s.tracks[id] = &track{subscribed: time.Now(), video: s.video[id]}
			s.mu.Unlock()
		},
		Unsubscribed: func(id string) {
			s.mu.Lock()
			defer s.mu.Unlock()
			delete(here, id)
			if t := s.tracks[id]; t != nil {
				s.gone = append(s.gone, t)
				delete(s.tracks, id)
			}
			if s.server {
				delete(s.expected, id)
			} else if _, ok := s.expected[id]; ok {
				s.expected[id] = time.Now() // автоподписка: трек должен вернуться за NoMediaAfter
			}
		},
		Muted: func(id string, muted bool) {
			s.mu.Lock()
			defer s.mu.Unlock()
			s.muted[id] = muted
			if t := s.tracks[id]; t != nil && !muted {
				t.subscribed, t.last = time.Now(), time.Now() // включился: молчание считается заново
			}
		},
		Packet: func(id string, seq uint16, ts, clock uint32, size int, at time.Time) {
			s.mu.Lock()
			defer s.mu.Unlock()
			t := s.tracks[id]
			if t == nil {
				return // трек уже снят
			}
			t.add(seq, ts, clock, size, at)
			s.received[id] = true
			if s.first.IsZero() {
				s.first = at
			}
		},
		Video: func(id string) {
			s.mu.Lock()
			s.video[id] = true
			s.mu.Unlock()
		},
		Disconnected: func() { once.Do(func() { close(disc) }) },
	}
}

func (t *track) add(seq uint16, ts, clock uint32, size int, at time.Time) {
	t.received++
	t.bytes += int64(size)
	t.last, t.clock = at, clock
	if !t.got {
		t.got, t.base, t.max = true, int64(seq), int64(seq)
	} else {
		// Ближайший к последнему расширенный номер: перескок через 65535 продолжает счёт.
		ext := t.max + int64(int16(seq-uint16(t.max)))
		t.max = max(t.max, ext)
	}
	if clock == 0 {
		return
	}
	arrival := float64(at.UnixNano()) / 1e9 * float64(clock)
	transit := arrival - float64(ts)
	if t.received > 1 {
		d := transit - t.transit
		if d < 0 {
			d = -d
		}
		t.jitter += (d - t.jitter) / 16
	}
	t.transit = transit
}

// silent — ожидаемый трек не подписан или подписанный трек молчит дольше NoMediaAfter (выключенный — не в счёт).
func (s *state) silent(now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.subscribe {
		return false
	}
	for id, at := range s.expected {
		if s.video[id] {
			continue
		}
		if s.tracks[id] == nil && !s.muted[id] && now.Sub(at) > NoMediaAfter {
			return true
		}
	}
	for id, t := range s.tracks {
		if s.muted[id] || s.video[id] {
			continue
		}
		from := t.subscribed
		if t.got {
			from = t.last
		}
		if now.Sub(from) > NoMediaAfter {
			return true
		}
	}
	return false
}

func (s *state) fill(r *Result) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.first.IsZero() {
		r.FirstMs = ms(s.first.Sub(s.connected))
	}
	r.TracksExpected = len(s.seen)
	r.TracksReceived = len(s.received)
	all := append([]*track{}, s.gone...)
	for _, t := range s.tracks {
		all = append(all, t)
	}
	for _, t := range all {
		r.BytesIn += t.bytes
		if !t.got {
			continue
		}
		if t.video {
			r.VideoBytesIn += t.bytes
			r.VideoPackets += t.received
			r.VideoLost += max(0, t.max-t.base+1-t.received)
			continue
		}
		r.Packets += t.received
		r.Lost += max(0, t.max-t.base+1-t.received)
		if t.clock > 0 {
			r.JitterMs = max(r.JitterMs, t.jitter/float64(t.clock)*1000)
		}
	}
}

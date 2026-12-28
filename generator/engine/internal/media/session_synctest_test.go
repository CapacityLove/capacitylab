package media

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
)

// fake — сервер на 10 мест: соседи публикуют аудио, пакеты идут каждые 20 ms, пока трек не замолчит.
type fake struct {
	neighbours   int
	silentAt     map[string]time.Duration // трек замолкает после этого времени
	unsubscribed map[string]bool          // трек опубликован, но не подписан
	leaveAt      map[string]time.Duration // сосед уходит (трек снят)
	dropAfter    time.Duration            // сервер рвёт соединение через это время (0 — нет)
	serverSubs   map[string]bool          // без автоподписки сервер подписывает только эти треки
	unsubAt      map[string]time.Duration // сервер снимает подписку (трек молчит дальше)
	mutedAt      map[string]time.Duration // сосед выключает микрофон (трек молчит дальше)
	video        bool                     // соседи публикуют и камеру TV_i (VP8, 90 kHz, кадр ~1 KB)
	connectErr   error
	mu           sync.Mutex
	tokens       []string
	options      []Options
}

type fakeConn struct{ cancel context.CancelFunc }

func (f *fake) Connect(ctx context.Context, url, token string, o Options, ev Events) (Conn, error) {
	f.mu.Lock()
	f.tokens = append(f.tokens, token)
	f.options = append(f.options, o)
	f.mu.Unlock()
	if f.connectErr != nil {
		return nil, f.connectErr
	}
	time.Sleep(150 * time.Millisecond) // сигналинг + публикация + ICE
	cctx, cancel := context.WithCancel(context.Background())
	if f.dropAfter > 0 {
		time.AfterFunc(f.dropAfter, func() {
			if cctx.Err() == nil {
				ev.Disconnected()
			}
		})
	}
	var ids []string
	for i := range f.neighbours {
		ids = append(ids, fmt.Sprintf("TR_%d", i))
		if f.video {
			ids = append(ids, fmt.Sprintf("TV_%d", i))
		}
	}
	for _, id := range ids {
		clock, step, size := uint32(48000), uint32(960), 100
		if strings.HasPrefix(id, "TV_") {
			clock, step, size = 90000, 1800, 1000
		}
		if strings.HasPrefix(id, "TV_") {
			if o.Video != VideoCamera {
				continue // клиент без камеры видео не объявляет (livekit.go update/offerTracks)
			}
			ev.Video(id)
		}
		ev.Published(id)
		if d, ok := f.leaveAt[id]; ok {
			time.AfterFunc(d, func() { ev.Unpublished(id) })
		}
		if !o.Subscribe || f.unsubscribed[id] || (!o.Auto && !f.serverSubs[id]) {
			continue
		}
		ev.Subscribed(id)
		if d, ok := f.unsubAt[id]; ok {
			time.AfterFunc(d, func() { ev.Unsubscribed(id) })
		}
		if d, ok := f.mutedAt[id]; ok {
			time.AfterFunc(d, func() { ev.Muted(id, true) })
		}
		go func() {
			start := time.Now()
			var seq uint16 = 65530 // счёт переходит через 65535
			var ts uint32
			for {
				select {
				case <-cctx.Done():
					return
				case <-time.After(20 * time.Millisecond):
				}
				if d, ok := f.silentAt[id]; ok && time.Since(start) > d {
					continue
				}
				if d, ok := f.unsubAt[id]; ok && time.Since(start) > d {
					return
				}
				if d, ok := f.mutedAt[id]; ok && time.Since(start) > d {
					continue
				}
				seq++
				ts += step
				if seq%50 == 7 { // каждый 50-й пакет теряется
					continue
				}
				ev.Packet(id, seq, ts, clock, size, time.Now())
			}
		}()
	}
	return &fakeConn{cancel: cancel}, nil
}

func (c *fakeConn) BytesOut() int64    { return 4000 }
func (c *fakeConn) RTT() time.Duration { return 30 * time.Millisecond }
func (c *fakeConn) Close()             { c.cancel() }

func jwt(exp time.Time) string {
	payload := base64.RawURLEncoding.EncodeToString(fmt.Appendf(nil, `{"exp":%d,"iss":"room-dev"}`, exp.Unix()))
	return "eyJhbGciOiJIUzI1NiJ9." + payload + ".sig"
}

func req() Request {
	return Request{Step: "play", Host: "lk.example.com", Publish: PublishSpeech, Subscribe: true,
		Token: func(context.Context) (string, string, error) { return "wss://lk.example.com", "t", nil }}
}

func TestTenPlayersJoinTheTablesMedia(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fake{neighbours: 9}
		ctx, cancel := context.WithCancel(context.Background())
		time.AfterFunc(30*time.Second, cancel) // конец игры закрывает медиа
		failed := ""
		res := Run(ctx, f, req(), func(r string) { failed = r })
		if failed != "" || res.Fail != "" || !res.Cancelled {
			t.Fatalf("failed %q, result %+v", failed, res)
		}
		if res.TracksExpected != 9 || res.TracksReceived != 9 || f.options[0] != (Options{Publish: PublishSpeech, Subscribe: true, Auto: true}) {
			t.Fatalf("tracks %d/%d, options %v", res.TracksReceived, res.TracksExpected, f.options)
		}
		if res.ConnectMs != 150 || res.FirstMs != 20 || res.RTTMs != 30 {
			t.Fatalf("connect %v first %v rtt %v", res.ConnectMs, res.FirstMs, res.RTTMs)
		}
		loss := float64(res.Lost) / float64(res.Lost+res.Packets)
		if loss < 0.015 || loss > 0.025 || res.InKbps() <= 0 {
			t.Fatalf("loss %v (lost %d of %d), in %v kbps", loss, res.Lost, res.Packets, res.InKbps())
		}
	})
}

func TestASilentSubscriptionIsAFailure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fake{neighbours: 9, silentAt: map[string]time.Duration{"TR_4": 5 * time.Second}}
		var at time.Duration
		start := time.Now()
		failed := ""
		res := Run(context.Background(), f, req(), func(r string) { failed, at = r, time.Since(start) })
		if failed != FailNoMedia || res.Fail != FailNoMedia || res.Cancelled {
			t.Fatalf("failed %q, result %+v", failed, res)
		}
		if at < 15*time.Second || at > 17*time.Second {
			t.Fatalf("no_media after %v", at)
		}
	})
}

// Ожидаемый трек, на который так и не подписались, — тоже no_media.
func TestAnExpectedTrackNeverSubscribedIsAFailure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fake{neighbours: 3, unsubscribed: map[string]bool{"TR_1": true}}
		start := time.Now()
		var at time.Duration
		res := Run(context.Background(), f, req(), func(string) { at = time.Since(start) })
		if res.Fail != FailNoMedia || at < 10*time.Second || at > 12*time.Second || res.TracksExpected != 3 || res.TracksReceived != 2 {
			t.Fatalf("after %v: %+v", at, res)
		}
	})
}

// Сосед ушёл (трек снят): его молчание не провал.
func TestANeighbourLeavingIsNotAFailure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fake{neighbours: 3, leaveAt: map[string]time.Duration{"TR_2": 3 * time.Second},
			silentAt: map[string]time.Duration{"TR_2": 3 * time.Second}}
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
		defer cancel()
		res := Run(ctx, f, req(), func(r string) { t.Errorf("failed %s", r) })
		if !res.Cancelled || res.TracksExpected != 3 || res.TracksReceived != 3 || res.Packets == 0 {
			t.Fatalf("%+v", res)
		}
	})
}

// Токен обновляется до exp; разрыв — одно переподключение со свежим токеном, второй разрыв — disconnected.
func TestTokenRefreshAndOneReconnect(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fake{neighbours: 2, dropAfter: 5 * time.Minute}
		var fetched atomic.Int64
		r := req()
		r.Token = func(context.Context) (string, string, error) {
			fetched.Add(1)
			return "wss://lk.example.com", jwt(time.Now().Add(3 * time.Minute)), nil
		}
		start := time.Now()
		var at time.Duration
		res := Run(context.Background(), f, r, func(string) { at = time.Since(start) })
		if res.Fail != FailDisconnected || res.Reconnects != 1 || len(f.tokens) != 2 {
			t.Fatalf("%+v, connects %d", res, len(f.tokens))
		}
		if f.tokens[0] == f.tokens[1] || fetched.Load() < 3 {
			t.Fatalf("reconnect reused the first token; fetched %d", fetched.Load())
		}
		if at < 10*time.Minute || at > 11*time.Minute {
			t.Fatalf("disconnected after %v", at)
		}
	})
}

func TestMediaRefusals(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		urlOf := func(u string) TokenFunc {
			return func(context.Context) (string, string, error) { return u, "t", nil }
		}
		for _, c := range []struct {
			name string
			mut  func(*Request, *fake)
			want string
		}{
			{"token rejected", func(_ *Request, f *fake) { f.connectErr = fmt.Errorf("x: %w", ErrToken) }, FailToken},
			{"ice", func(_ *Request, f *fake) { f.connectErr = fmt.Errorf("x: %w", ErrICE) }, FailICE},
			{"token request failed", func(r *Request, _ *fake) {
				r.Token = func(context.Context) (string, string, error) { return "", "", errors.New("403") }
			}, FailToken},
			{"empty token", func(r *Request, _ *fake) {
				r.Token = func(context.Context) (string, string, error) { return "wss://lk.example.com", "", nil }
			}, FailToken},
			{"host outside the key", func(r *Request, _ *fake) { r.Token = urlOf("wss://evil.example.com") }, FailConnect},
			{"another port", func(r *Request, _ *fake) { r.Token = urlOf("wss://lk.example.com:8443") }, FailConnect},
			{"plain ws", func(r *Request, _ *fake) { r.Token = urlOf("ws://lk.example.com") }, FailConnect},
			{"not a websocket url", func(r *Request, _ *fake) { r.Token = urlOf("https://lk.example.com") }, FailConnect},
		} {
			r, f := req(), &fake{neighbours: 1}
			c.mut(&r, f)
			got := ""
			res := Run(context.Background(), f, r, func(reason string) { got = reason })
			if got != c.want || res.Fail != c.want || res.Connected {
				t.Errorf("%s: %q, %+v", c.name, got, res)
			}
		}
	})
}

func TestCheckURL(t *testing.T) {
	for _, c := range []struct {
		url, host string
		ok        bool
	}{
		{"wss://lk.example.com", "lk.example.com", true},
		{"wss://LK.example.com:443/", "lk.example.com", true},
		{"wss://lk.example.com", "lk.example.com:443", true},
		{"wss://lk.example.com:7880", "lk.example.com:7880", true},
		{"wss://lk.example.com:7880", "lk.example.com", false},
		{"wss://user@lk.example.com", "lk.example.com", false},
		{"wss://lk.example.com.evil.io", "lk.example.com", false},
		{"ws://lk.example.com", "lk.example.com", false},
	} {
		if got := CheckURL(c.url, c.host) == ""; got != c.ok {
			t.Errorf("%s vs %s: %v", c.url, c.host, got)
		}
	}
}

func TestParseSpec(t *testing.T) {
	if s, err := ParseSpec(objOf(t, `{"tokenPath":["/t"],"tokenPointer":"/t","url":"wss://h","host":"h","subscribe":"server"}`)); err != nil || !s.Server || !s.Subscribe {
		t.Fatalf("server: %+v %v", s, err)
	}
	s, err := ParseSpec(objOf(t, `{"tokenPath":["/api/lobbies/","$room.steps.create.outputs.lobby","/livekit-token"],"tokenPointer":"/token","urlPointer":"/url","host":"LK.example.com","subscribe":false}`))
	if err != nil || s.Host != "lk.example.com" || s.Publish != PublishSpeech || s.Subscribe || len(s.TokenPath) != 3 {
		t.Fatalf("%+v %v", s, err)
	}
	if s, err := ParseSpec(objOf(t, `{"tokenPath":["/t"],"tokenPointer":"/t","url":"wss://h","host":"h","publish":"none","video":"camera"}`)); err != nil || s.Video != VideoCamera || s.Publish != PublishNone {
		t.Fatalf("camera: %+v %v", s, err)
	}
	if s.Video != "" {
		t.Fatalf("video by default: %q", s.Video)
	}
	for _, bad := range []string{
		`{}`,
		`{"tokenPath":["x"],"tokenPointer":"/t","url":"wss://h","host":"h"}`,
		`{"tokenPath":["/t"],"tokenPointer":"/t","host":"h"}`,
		`{"tokenPath":["/t"],"tokenPointer":"/t","url":"wss://h","urlPointer":"/u","host":"h"}`,
		`{"tokenPath":["/t"],"tokenPointer":"/t","url":"wss://h","host":"h","publish":"video"}`,
		`{"tokenPath":["/t"],"tokenPointer":"/t","url":"wss://h","host":"h","subscribe":"auto"}`,
		`{"tokenPath":["/t"],"tokenPointer":"/t","url":"wss://h","host":"h","video":"screen"}`,
	} {
		if _, err := ParseSpec(objOf(t, bad)); err == nil {
			t.Errorf("%s: accepted", bad)
		}
	}
}

func objOf(t *testing.T, text string) *jsonv.Object {
	t.Helper()
	var r jsonv.Raw
	if err := r.UnmarshalJSON([]byte(text)); err != nil {
		t.Fatal(err)
	}
	return r.Object()
}

// Сервер не продлевает токен (тот же exp): обновление прекращается, а не долбит GET.
func TestTokenRefreshStopsWhenNotExtended(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var fetched atomic.Int64
		exp := time.Now().Add(3 * time.Minute)
		r := req()
		r.Token = func(context.Context) (string, string, error) {
			fetched.Add(1)
			return "wss://lk.example.com", jwt(exp), nil
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
		defer cancel()
		Run(ctx, &fake{neighbours: 1}, r, func(string) {})
		if fetched.Load() != 2 {
			t.Fatalf("fetched %d times", fetched.Load())
		}
	})
}

// Обновление не чаще половины срока и не чаще RefreshMin: токен на 30 s даёт GET раз в 15 s, не раз в секунду.
func TestTokenRefreshWaitsHalfTheLife(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var fetched atomic.Int64
		r := req()
		r.Token = func(context.Context) (string, string, error) {
			fetched.Add(1)
			return "wss://lk.example.com", jwt(time.Now().Add(30 * time.Second)), nil
		}
		ctx, cancel := context.WithTimeout(context.Background(), 61*time.Second)
		defer cancel()
		Run(ctx, &fake{neighbours: 1}, r, func(string) {})
		if n := fetched.Load(); n < 4 || n > 6 {
			t.Fatalf("fetched %d times in a minute", n)
		}
	})
}

// countingClient — второе подключение даёт счётчик закрытий и байтов; адрес при переподключении проверяется до Connect.
type countingClient struct {
	fake
	closes atomic.Int64
}

type countingConn struct {
	fakeConn
	c *countingClient
}

func (c *countingConn) Close() { c.c.closes.Add(1); c.fakeConn.Close() }

func (c *countingClient) Connect(ctx context.Context, url, token string, o Options, ev Events) (Conn, error) {
	conn, err := c.fake.Connect(ctx, url, token, o, ev)
	if err != nil {
		return nil, err
	}
	return &countingConn{fakeConn: *conn.(*fakeConn), c: c}, nil
}

func TestReconnectChecksTheURLFirstAndClosesOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := &countingClient{fake: fake{neighbours: 1, dropAfter: time.Minute}}
		calls := 0
		r := req()
		r.Token = func(context.Context) (string, string, error) {
			calls++
			if calls > 1 {
				return "wss://evil.example.com", jwt(time.Now().Add(time.Minute)), nil
			}
			return "wss://lk.example.com", jwt(time.Now().Add(30 * time.Second)), nil
		}
		res := Run(context.Background(), c, r, func(string) {})
		if res.Fail != FailDisconnected || len(c.tokens) != 1 || c.closes.Load() != 1 || res.BytesOut != 4000 {
			t.Fatalf("%+v, connects %d, closes %d", res, len(c.tokens), c.closes.Load())
		}
	})
}

func serverReq() Request {
	r := req()
	r.Subscribe, r.Server = false, true
	return r
}

// subscribe: server — без автоподписки; опубликованные, но не подписанные сервером треки не провал; ждут только
// подписанные (слышен говорящий), expected — подписанные сервером.
func TestServerSubscriptionsExpectOnlyWhatTheServerSubscribed(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fake{neighbours: 9, serverSubs: map[string]bool{"TR_0": true, "TR_3": true}}
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
		defer cancel()
		res := Run(ctx, f, serverReq(), func(r string) { t.Errorf("failed %s", r) })
		if !res.Cancelled || res.TracksExpected != 2 || res.TracksReceived != 2 || f.options[0] != (Options{Publish: PublishSpeech, Subscribe: true}) {
			t.Fatalf("%+v, options %+v", res, f.options)
		}
	})
}

// Сервер никого не подписал (никто не говорит) — не провал.
func TestServerSubscriptionsWithNoSpeakerAreNotAFailure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fake{neighbours: 9}
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
		defer cancel()
		res := Run(ctx, f, serverReq(), func(r string) { t.Errorf("failed %s", r) })
		if !res.Cancelled || res.TracksExpected != 0 || res.FirstMs != -1 {
			t.Fatalf("%+v", res)
		}
	})
}

// Сервер снял подписку (говорящий сменился): трек молчит дальше, это не провал.
func TestServerUnsubscribeIsNotAFailure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fake{neighbours: 3, serverSubs: map[string]bool{"TR_1": true}, unsubAt: map[string]time.Duration{"TR_1": 5 * time.Second}}
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
		defer cancel()
		res := Run(ctx, f, serverReq(), func(r string) { t.Errorf("failed %s", r) })
		if !res.Cancelled || res.TracksExpected != 1 || res.Packets == 0 {
			t.Fatalf("%+v", res)
		}
	})
}

// Подписанный сервером трек молчит 10 s — no_media.
func TestServerSubscribedTrackSilentIsAFailure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fake{neighbours: 3, serverSubs: map[string]bool{"TR_2": true}, silentAt: map[string]time.Duration{"TR_2": 2 * time.Second}}
		res := Run(context.Background(), f, serverReq(), func(string) {})
		if res.Fail != FailNoMedia {
			t.Fatalf("%+v", res)
		}
	})
}

// Сосед выключил микрофон: его трек молчит законно.
func TestAMutedTrackIsNotSilent(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fake{neighbours: 3, mutedAt: map[string]time.Duration{"TR_0": 3 * time.Second}}
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
		defer cancel()
		res := Run(ctx, f, req(), func(r string) { t.Errorf("failed %s", r) })
		if !res.Cancelled {
			t.Fatalf("%+v", res)
		}
	})
}

// resub — сервер снимает подписку TR_0 и через секунду возвращает; пакеты идут дальше.
type resub struct{}

func (resub) Connect(_ context.Context, _, _ string, _ Options, ev Events) (Conn, error) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	ev.Subscribed("TR_0")
	go func() {
		defer close(done)
		start := time.Now()
		var seq uint16
		for ctx.Err() == nil {
			time.Sleep(20 * time.Millisecond)
			switch d := time.Since(start); {
			case d >= 5*time.Second && d < 5*time.Second+20*time.Millisecond:
				ev.Unsubscribed("TR_0")
			case d >= 6*time.Second && d < 6*time.Second+20*time.Millisecond:
				ev.Subscribed("TR_0")
			}
			seq++
			ev.Packet("TR_0", seq, uint32(seq)*960, 48000, 60, time.Now())
		}
	}()
	return resubConn{cancel, done}, nil
}

type resubConn struct {
	cancel context.CancelFunc
	done   chan struct{}
}

func (resubConn) BytesOut() int64    { return 0 }
func (resubConn) RTT() time.Duration { return 0 }
func (c resubConn) Close()           { c.cancel(); <-c.done }

// Переподписка после снятия: новый трек считается, ложного no_media нет.
func TestResubscribeAfterUnsubscribeKeepsTheTrack(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		res := Run(ctx, resub{}, serverReq(), func(r string) { t.Errorf("failed %s", r) })
		if !res.Cancelled || res.TracksExpected != 1 || res.Packets < 1000 {
			t.Fatalf("%+v", res)
		}
	})
}

// Камера: участник публикует видео (Options.Video), видеотреки соседей — в tracks и отдельно в Video*; потери и
// джиттер — по аудио.
func TestNeighbourVideoIsCountedApart(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fake{neighbours: 9, video: true}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		r := req()
		r.Video = VideoCamera
		res := Run(ctx, f, r, func(r string) { t.Errorf("failed %s", r) })
		if !res.Cancelled || f.options[0] != (Options{Publish: PublishSpeech, Video: VideoCamera, Subscribe: true, Auto: true}) {
			t.Fatalf("%+v, options %v", res, f.options)
		}
		if res.TracksExpected != 18 || res.TracksReceived != 18 || res.VideoPackets == 0 || res.VideoLost == 0 {
			t.Fatalf("%+v", res)
		}
		loss := float64(res.Lost) / float64(res.Lost+res.Packets)
		// Аудио: 9 × 100 байт каждые 20 ms = 360 kbit/s; видео: 9 × 1000 = 3 600.
		if loss < 0.015 || loss > 0.025 || res.VideoInKbps() < 3400 || res.InKbps() < 3800 || res.Packets > res.VideoPackets+100 {
			t.Fatalf("loss %v, in %v video %v kbps", loss, res.InKbps(), res.VideoInKbps())
		}
	})
}

// Видео соседа на паузе или выключено — не провал; молчит аудио — no_media.
func TestSilentVideoIsNotAFailure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := req()
		r.Video = VideoCamera
		for _, f := range []*fake{
			{neighbours: 3, video: true, mutedAt: map[string]time.Duration{"TV_1": 3 * time.Second}},
			{neighbours: 3, video: true, silentAt: map[string]time.Duration{"TV_1": 3 * time.Second}},
		} {
			ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
			if res := Run(ctx, f, r, func(r string) { t.Errorf("failed %s", r) }); !res.Cancelled {
				t.Fatalf("%+v", res)
			}
			cancel()
		}
		f := &fake{neighbours: 3, video: true, silentAt: map[string]time.Duration{"TR_1": 3 * time.Second}}
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
		defer cancel()
		if res := Run(ctx, f, r, func(string) {}); res.Fail != FailNoMedia {
			t.Fatalf("silent audio: %+v", res)
		}
	})
}

// Участник только с голосом и сосед с видео: видео не ждут, не no_media.
func TestAudioOnlyWithNeighbourVideo(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fake{neighbours: 3, video: true}
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
		defer cancel()
		res := Run(ctx, f, req(), func(r string) { t.Errorf("failed %s", r) })
		if !res.Cancelled || res.TracksExpected != 3 || res.VideoPackets != 0 {
			t.Fatalf("%+v", res)
		}
	})
}

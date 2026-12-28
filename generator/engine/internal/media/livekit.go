package media

import (
	"bytes"
	"context"
	"crypto/rand"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"capacitylab.dev/engine/internal/httpc"
	"github.com/gorilla/websocket"
	"github.com/livekit/protocol/livekit"
	"github.com/pion/ice/v4"
	"github.com/pion/logging"
	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"
	pmedia "github.com/pion/webrtc/v4/pkg/media"
	"github.com/pion/webrtc/v4/pkg/media/ivfreader"
	"google.golang.org/protobuf/proto"
)

// Клипы Opus (48 kHz, моно, кадры 20 ms, ~32 kbit/s) и камера VP8 (640x360, 15 fps, 4 s, ~600 kbit/s, ключевой
// кадр раз в 2 s), закодированные заранее: генератор ничего не кодирует. Камеру воспроизводимо собирает
//
//	ffmpeg -f lavfi -i testsrc2=size=640x360:rate=15:duration=4 -c:v libvpx -threads 1 -deadline good -cpu-used 4 \
//	  -b:v 600k -minrate 500k -maxrate 700k -g 30 -keyint_min 30 -auto-alt-ref 0 -lag-in-frames 0 \
//	  -pix_fmt yuv420p -fflags +bitexact -flags +bitexact clips/camera.ivf
//
// Речь — фраза из записи LibriVox (общественное достояние): М. Твен, «The Adventures of Tom Sawyer», читает John Greenman.
//
//go:embed clips/*.ogg clips/*.ivf
var clips embed.FS

// Размер кадра камеры в объявлении трека (AddTrackRequest).
const videoWidth, videoHeight = 640, 360

var (
	cameraOnce   sync.Once
	cameraFrames [][]byte
	cameraEvery  time.Duration
)

// camera — кадры VP8 клипа камеры и шаг кадра из заголовка IVF.
func camera() ([][]byte, time.Duration) {
	cameraOnce.Do(func() {
		data, err := clips.ReadFile("clips/camera.ivf")
		if err != nil {
			return
		}
		r, h, err := ivfreader.NewWith(bytes.NewReader(data))
		if err != nil || h.TimebaseDenominator == 0 {
			return
		}
		cameraEvery = time.Second * time.Duration(h.TimebaseNumerator) / time.Duration(h.TimebaseDenominator)
		for {
			f, _, err := r.ParseNextFrame()
			if err != nil {
				return
			}
			cameraFrames = append(cameraFrames, f)
		}
	})
	return cameraFrames, cameraEvery
}

// silenceFrame — кадр тишины Opus (DTX, 20 ms).
var silenceFrame = []byte{0xf8, 0xff, 0xfe}

var (
	framesOnce sync.Once
	frames     map[string][][]byte
)

func clipFrames(name string) [][]byte {
	framesOnce.Do(func() {
		frames = map[string][][]byte{PublishSilence: {silenceFrame}}
		for _, n := range []string{PublishSpeech, PublishTone} {
			if data, err := clips.ReadFile("clips/" + n + ".ogg"); err == nil {
				frames[n] = readOgg(data)
			}
		}
	})
	return frames[name]
}

// readOgg — пакеты Opus из страниц Ogg (пакет кончается сегментом короче 255), без OpusHead и OpusTags.
func readOgg(data []byte) [][]byte {
	var out [][]byte
	var packet []byte
	for len(data) >= 27 && string(data[:4]) == "OggS" {
		n := int(data[26])
		if len(data) < 27+n {
			break
		}
		lacing := data[27 : 27+n]
		body := data[27+n:]
		for _, l := range lacing {
			if len(body) < int(l) {
				return out
			}
			packet = append(packet, body[:l]...)
			body = body[l:]
			if l < 255 {
				if !strings.HasPrefix(string(packet), "OpusHead") && !strings.HasPrefix(string(packet), "OpusTags") {
					out = append(out, packet)
				}
				packet = nil
			}
		}
		data = body
	}
	return out
}

// LiveKit — участник на Pion по сигнальному протоколу LiveKit (свой клиент вместо Go SDK: SDK не даёт ни своего
// dialer сигналинга, ни фильтра кандидатов ICE). Policy запрещает адреса (частные, link-local, 6PN): её проходят
// адреса сигналинга при соединении, серверов STUN/TURN из JoinResponse и все удалённые кандидаты ICE.
type LiveKit struct {
	Policy  func(netip.Addr) error
	Timeout time.Duration // подключение целиком: сигналинг, публикация, ICE; 0 — 20 s

	resolver httpc.Resolver // подменяют тесты
}

const opusPT, vp8PT = 111, 96

func (l *LiveKit) addresses() addresses { return addresses{policy: l.Policy, resolver: l.resolver} }

// iceServers — STUN/TURN из JoinResponse, чьи хосты проходят Policy; прочие отброшены.
func (l *LiveKit) iceServers(ctx context.Context, in []*livekit.ICEServer) []webrtc.ICEServer {
	var out []webrtc.ICEServer
	for _, s := range in {
		var urls []string
		for _, raw := range s.Urls {
			u, err := ice.ParseURL(raw)
			if err != nil {
				continue
			}
			if _, err := l.addresses().resolve(ctx, u.Host); err == nil {
				urls = append(urls, raw)
			}
		}
		if len(urls) > 0 {
			out = append(out, webrtc.ICEServer{URLs: urls, Username: s.Username, Credential: s.Credential})
		}
	}
	return out
}

func (l *LiveKit) api(video bool) (*webrtc.API, error) {
	m := &webrtc.MediaEngine{}
	// Opus; VP8 — только участнику с камерой: без него answer отклоняет любое видео соседей, и оно не идёт в генератор.
	if err := m.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2, SDPFmtpLine: "minptime=10;useinbandfec=1"},
		PayloadType: opusPT}, webrtc.RTPCodecTypeAudio); err != nil {
		return nil, err
	}
	if video {
		if err := m.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType: webrtc.MimeTypeVP8, ClockRate: 90000}, PayloadType: vp8PT}, webrtc.RTPCodecTypeVideo); err != nil {
			return nil, err
		}
	}
	se := webrtc.SettingEngine{}
	se.SetRemoteIPFilter(l.addresses().keepRemote)
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6, webrtc.NetworkTypeTCP4, webrtc.NetworkTypeTCP6})
	// Логи Pion — в никуда: в них адреса и SDP, а не наша сводка.
	se.LoggerFactory = &logging.DefaultLoggerFactory{Writer: io.Discard, DefaultLogLevel: logging.LogLevelDisabled}
	return webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithSettingEngine(se)), nil
}

// signalURL — wss://host[/prefix]/rtc с параметрами клиента; токен идёт заголовком, не в адресе.
func signalURL(raw string, auto bool) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "wss" {
		return "", errors.New("media: url is not wss")
	}
	u.Path = strings.TrimSuffix(u.Path, "/") + "/rtc"
	q := url.Values{}
	q.Set("sdk", "go")
	q.Set("version", "2.20.1")
	q.Set("protocol", "15")
	q.Set("adaptive_stream", "0")
	if auto {
		q.Set("auto_subscribe", "1")
	} else {
		q.Set("auto_subscribe", "0")
	}
	u.RawQuery = q.Encode()
	return u.String(), nil
}

// Connect — сигналинг, JoinResponse, публикация клипа и ICE; возвращается, когда медиа пошло.
func (l *LiveKit) Connect(ctx context.Context, rawURL, token string, o Options, ev Events) (Conn, error) {
	timeout := l.Timeout
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	target, err := signalURL(rawURL, o.Auto)
	if err != nil {
		return nil, err
	}
	dialer := websocket.Dialer{NetDialContext: l.addresses().dial, HandshakeTimeout: timeout, ReadBufferSize: 4096, WriteBufferSize: 4096}
	header := http.Header{"Authorization": {"Bearer " + token}}
	ws, resp, err := dialer.DialContext(cctx, target, header)
	if resp != nil && resp.Body != nil {
		resp.Body.Close()
	}
	if err != nil {
		if resp != nil && (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) {
			return nil, ErrToken
		}
		return nil, errors.New("media: signal connection failed") // текст ошибки dialer не нужен и не уходит в лог
	}
	ws.SetReadLimit(1 << 20)
	c := &lkConn{ws: ws, ev: ev, done: make(chan struct{}), readDone: make(chan struct{}), published: make(chan string, 1), video: o.Video == VideoCamera, voice: o.Voice, known: map[string][]string{}, muted: map[string]bool{}}
	join, err := c.readJoin(cctx)
	if err != nil {
		ws.Close()
		return nil, err
	}
	c.self = join.GetParticipant().GetSid()
	api, err := l.api(o.Video == VideoCamera)
	if err != nil {
		ws.Close()
		return nil, err
	}
	config := webrtc.Configuration{ICEServers: l.iceServers(cctx, join.GetIceServers())}
	if c.sub, err = c.newPC(api, config, livekit.SignalTarget_SUBSCRIBER); err != nil {
		c.Close()
		return nil, err
	}
	c.sub.pc.OnTrack(c.onTrack)
	publishes := o.Publish != PublishNone || o.Video == VideoCamera || o.Voice
	if publishes {
		if c.pub, err = c.newPC(api, config, livekit.SignalTarget_PUBLISHER); err != nil {
			c.Close()
			return nil, err
		}
	}
	c.update(join.GetOtherParticipants())
	go c.read()
	if interval := time.Duration(join.GetPingInterval()) * time.Second; interval > 0 {
		go c.ping(interval)
	}
	wait := c.sub
	if publishes {
		if err := c.publish(cctx, o.Publish, o.Video); err != nil {
			c.Close()
			return nil, err
		}
		wait = c.pub
	} else if !join.GetSubscriberPrimary() {
		wait = nil
	}
	if err := c.await(ctx, cctx, wait); err != nil {
		c.Close()
		return nil, err
	}
	c.goLive()
	return c, nil
}

// errSignalClosed — сигналинг закрылся, пока шло подключение.
var errSignalClosed = errors.New("media: signal connection closed while connecting")

// await ждёт ICE основного PeerConnection (nil — не ждёт); сигналинг, умерший за это время, — ошибка подключения.
func (c *lkConn) await(ctx, cctx context.Context, wait *pc) error {
	if wait == nil {
		select {
		case <-c.readDone:
			return errSignalClosed
		default:
			return nil
		}
	}
	select {
	case <-wait.connected:
		return nil
	case <-wait.failed:
		return ErrICE
	case <-c.readDone:
		return errSignalClosed
	case <-cctx.Done():
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return ErrICE
	}
}

// goLive — соединение установлено: дальше разрыв — Disconnected; сигналинг, умерший до этой отметки, — тоже.
func (c *lkConn) goLive() {
	c.live.Store(true)
	select {
	case <-c.readDone:
		c.disconnected()
	default:
	}
}

// pc — одно PeerConnection LiveKit (публикатор или подписчик) и кандидаты, пришедшие до удалённого описания.
type pc struct {
	pc        *webrtc.PeerConnection
	target    livekit.SignalTarget
	mu        sync.Mutex
	remote    bool
	pending   []webrtc.ICECandidateInit
	connected chan struct{}
	failed    chan struct{}
	once      sync.Once
	failOnce  sync.Once
}

type lkConn struct {
	ws        *websocket.Conn
	wmu       sync.Mutex
	ev        Events
	self      string
	sub, pub  *pc
	done      chan struct{}
	readDone  chan struct{} // читатель сигналинга кончился
	closeOnce sync.Once
	live      atomic.Bool
	discOnce  sync.Once
	published chan string
	audioOut  *webrtc.TrackLocalStaticSample
	voice     bool // голосовой агент: микрофон пишет сценарий, а не loop
	video     bool // участник с камерой: видео соседей принимается и меряется; без неё — только аудио
	sent      atomic.Int64
	kmu       sync.Mutex
	known     map[string][]string // участник → его аудио- и видеотреки
	muted     map[string]bool     // трек → выключен ли микрофон или камера
	offered   []string            // аудио- и видеотреки соседей в последнем offer подписчика (только читатель сигналинга)
}

func (c *lkConn) send(req *livekit.SignalRequest) error {
	data, err := proto.Marshal(req)
	if err != nil {
		return err
	}
	c.wmu.Lock()
	defer c.wmu.Unlock()
	_ = c.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return c.ws.WriteMessage(websocket.BinaryMessage, data)
}

func (c *lkConn) readJoin(ctx context.Context) (*livekit.JoinResponse, error) {
	stop := context.AfterFunc(ctx, func() { _ = c.ws.Close() })
	defer stop()
	deadline, _ := ctx.Deadline()
	_ = c.ws.SetReadDeadline(deadline)
	defer c.ws.SetReadDeadline(time.Time{})
	for {
		_, data, err := c.ws.ReadMessage()
		if err != nil {
			return nil, errors.New("media: no join response")
		}
		var res livekit.SignalResponse
		if proto.Unmarshal(data, &res) != nil {
			continue
		}
		if j := res.GetJoin(); j != nil {
			return j, nil
		}
		if res.GetLeave() != nil {
			return nil, ErrToken // сервер отказал до входа: права токена (canSubscribe, комната)
		}
	}
}

func (c *lkConn) newPC(api *webrtc.API, config webrtc.Configuration, target livekit.SignalTarget) (*pc, error) {
	p, err := api.NewPeerConnection(config)
	if err != nil {
		return nil, err
	}
	w := &pc{pc: p, target: target, connected: make(chan struct{}), failed: make(chan struct{})}
	p.OnICECandidate(func(cand *webrtc.ICECandidate) {
		if cand == nil {
			return
		}
		init, _ := json.Marshal(cand.ToJSON())
		_ = c.send(&livekit.SignalRequest{Message: &livekit.SignalRequest_Trickle{Trickle: &livekit.TrickleRequest{
			CandidateInit: string(init), Target: target}}})
	})
	p.OnICEConnectionStateChange(func(s webrtc.ICEConnectionState) {
		switch s {
		case webrtc.ICEConnectionStateConnected:
			w.once.Do(func() { close(w.connected) })
		case webrtc.ICEConnectionStateFailed, webrtc.ICEConnectionStateClosed:
			w.failOnce.Do(func() { close(w.failed) })
			c.disconnected()
		}
	})
	return w, nil
}

func (w *pc) addCandidate(init webrtc.ICECandidateInit) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.remote {
		w.pending = append(w.pending, init)
		return
	}
	_ = w.pc.AddICECandidate(init) // кандидат на запрещённый адрес отбрасывает фильтр удалённых IP
}

func (w *pc) setRemote(sd webrtc.SessionDescription) error {
	if err := w.pc.SetRemoteDescription(sd); err != nil {
		return err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.remote = true
	for _, init := range w.pending {
		_ = w.pc.AddICECandidate(init)
	}
	w.pending = nil
	return nil
}

// disconnected — разрыв после подключения (сигналинг, Leave, ICE failed): событие Disconnected один раз.
func (c *lkConn) disconnected() {
	if !c.live.Load() {
		return
	}
	select {
	case <-c.done:
		return // закрыли сами
	default:
	}
	c.discOnce.Do(func() {
		if c.ev.Disconnected != nil {
			c.ev.Disconnected()
		}
	})
}

// read — читатель сигналинга: readDone закрывается до disconnected, чтобы goLive не пропустил смерть read.
func (c *lkConn) read() {
	stop := func() {
		close(c.readDone)
		c.disconnected()
	}
	for {
		_, data, err := c.ws.ReadMessage()
		if err != nil {
			stop()
			return
		}
		var res livekit.SignalResponse
		if proto.Unmarshal(data, &res) != nil {
			continue
		}
		switch m := res.Message.(type) {
		case *livekit.SignalResponse_Answer:
			if c.pub != nil {
				_ = c.pub.setRemote(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: m.Answer.GetSdp()})
			}
		case *livekit.SignalResponse_Offer:
			c.answer(m.Offer.GetSdp())
		case *livekit.SignalResponse_Trickle:
			var init webrtc.ICECandidateInit
			if json.Unmarshal([]byte(m.Trickle.GetCandidateInit()), &init) != nil {
				continue
			}
			if m.Trickle.GetTarget() == livekit.SignalTarget_SUBSCRIBER {
				c.sub.addCandidate(init)
			} else if c.pub != nil {
				c.pub.addCandidate(init)
			}
		case *livekit.SignalResponse_Update:
			c.update(m.Update.GetParticipants())
		case *livekit.SignalResponse_TrackPublished:
			select {
			case c.published <- m.TrackPublished.GetCid():
			default:
			}
		case *livekit.SignalResponse_Leave:
			stop()
			return
		}
	}
}

// answer отвечает на offer подписчика — и при автоподписке, и когда подписку инициирует сервер игры
// (UpdateSubscriptions): аудио- и видеотреки, которые offer шлёт нам, — подписки; пропавшие из него — сняты.
func (c *lkConn) answer(sdp string) {
	if err := c.sub.setRemote(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: sdp}); err != nil {
		return
	}
	now, videos := offerTracks(sdp, c.video)
	for _, id := range c.offered {
		if !slices.Contains(now, id) && c.ev.Unsubscribed != nil {
			c.ev.Unsubscribed(id)
		}
	}
	for _, id := range now {
		if slices.Contains(c.offered, id) {
			continue
		}
		if slices.Contains(videos, id) && c.ev.Video != nil {
			c.ev.Video(id)
		}
		if c.ev.Subscribed != nil {
			c.ev.Subscribed(id)
		}
	}
	c.offered = now
	ans, err := c.sub.pc.CreateAnswer(nil)
	if err != nil || c.sub.pc.SetLocalDescription(ans) != nil {
		return
	}
	_ = c.send(&livekit.SignalRequest{Message: &livekit.SignalRequest_Answer{Answer: &livekit.SessionDescription{
		Type: "answer", Sdp: ans.SDP}}})
}

// update — аудио- и видеотреки соседей: новые — Published, снятые и треки ушедшего соседа — Unpublished (не провал).
func (c *lkConn) update(list []*livekit.ParticipantInfo) {
	c.kmu.Lock()
	defer c.kmu.Unlock()
	for _, p := range list {
		if p.GetSid() == c.self || p.GetSid() == "" {
			continue
		}
		var now []string
		if p.GetState() != livekit.ParticipantInfo_DISCONNECTED {
			for _, t := range p.GetTracks() {
				isVideo := t.GetType() == livekit.TrackType_VIDEO
				if t.GetType() != livekit.TrackType_AUDIO && !(isVideo && c.video) {
					continue
				}
				if isVideo && c.ev.Video != nil && !slices.Contains(c.known[p.GetSid()], t.GetSid()) {
					c.ev.Video(t.GetSid())
				}
				now = append(now, t.GetSid())
				if c.muted[t.GetSid()] != t.GetMuted() {
					c.muted[t.GetSid()] = t.GetMuted()
					if c.ev.Muted != nil {
						c.ev.Muted(t.GetSid(), t.GetMuted())
					}
				}
			}
		}
		was := c.known[p.GetSid()]
		for _, id := range was {
			if !slices.Contains(now, id) {
				delete(c.muted, id)
				if c.ev.Unpublished != nil {
					c.ev.Unpublished(id)
				}
			}
		}
		for _, id := range now {
			if !slices.Contains(was, id) && c.ev.Published != nil {
				c.ev.Published(id)
			}
		}
		if len(now) == 0 {
			delete(c.known, p.GetSid())
		} else {
			c.known[p.GetSid()] = now
		}
	}
}

// offerTracks — треки, которые offer сервера шлёт подписчику и которые примет наш answer: m=audio с портом,
// sendonly/sendrecv, их msid (поток LiveKit — PA_участник|TR_трек); m=video — только участнику с камерой и только
// с VP8 (иной кодек answer отклонит). videos — видео из них.
func offerTracks(raw string, video bool) (out, videos []string) {
	var d sdp.SessionDescription
	if d.UnmarshalString(raw) != nil {
		return nil, nil
	}
	for _, m := range d.MediaDescriptions {
		isVideo := m.MediaName.Media == "video"
		if (m.MediaName.Media != "audio" && !(isVideo && video)) || m.MediaName.Port.Value == 0 {
			continue
		}
		sends, vp8 := false, false
		id := ""
		for _, a := range m.Attributes {
			switch a.Key {
			case "rtpmap":
				vp8 = vp8 || strings.Contains(strings.ToUpper(a.Value), " VP8/")
			case "sendonly", "sendrecv":
				sends = true
			case "msid":
				fields := strings.Fields(a.Value)
				if len(fields) > 0 {
					if parts := strings.Split(fields[0], "|"); len(parts) == 2 && parts[1] != "" {
						id = parts[1]
					} else if len(fields) > 1 {
						id = fields[1]
					}
				}
			}
		}
		if sends && id != "" && (!isVideo || vp8) && !slices.Contains(out, id) {
			out = append(out, id)
			if isVideo {
				videos = append(videos, id)
			}
		}
	}
	return out, videos
}

func (c *lkConn) onTrack(t *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
	id := t.ID()
	if parts := strings.Split(t.StreamID(), "|"); len(parts) == 2 && parts[1] != "" {
		id = parts[1] // поток LiveKit — PA_участник|TR_трек
	}
	if t.Kind() == webrtc.RTPCodecTypeVideo && c.ev.Video != nil {
		c.ev.Video(id) // видео приходит только участнику с камерой: без неё VP8 не зарегистрирован
	}
	if c.ev.Subscribed != nil {
		c.ev.Subscribed(id)
	}
	clock := t.Codec().ClockRate
	go func() {
		defer func() {
			if c.ev.Ended != nil {
				c.ev.Ended(id)
			}
		}()
		for {
			p, _, err := t.ReadRTP()
			if err != nil {
				return
			}
			if c.ev.Packet != nil {
				c.ev.Packet(id, p.SequenceNumber, p.Timestamp, clock, p.MarshalSize(), time.Now())
			}
			if c.ev.Audio != nil {
				c.ev.Audio(id, append([]byte(nil), p.Payload...), time.Now())
			}
		}
	}()
}

func (c *lkConn) ping(every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-c.done:
			return
		case <-t.C:
			_ = c.send(&livekit.SignalRequest{Message: &livekit.SignalRequest_PingReq{PingReq: &livekit.Ping{
				Timestamp: time.Now().UnixMilli()}}})
		}
	}
}

// addTrack — AddTrackRequest и ответ TrackPublished; трек ещё не в публикаторе.
func (c *lkConn) addTrack(ctx context.Context, codec webrtc.RTPCodecCapability, add *livekit.AddTrackRequest) (*webrtc.TrackLocalStaticSample, error) {
	var b [8]byte
	_, _ = rand.Read(b[:])
	add.Cid = "TR_cl" + hex.EncodeToString(b[:])
	track, err := webrtc.NewTrackLocalStaticSample(codec, add.Cid, add.Cid)
	if err != nil {
		return nil, err
	}
	if err := c.send(&livekit.SignalRequest{Message: &livekit.SignalRequest_AddTrack{AddTrack: add}}); err != nil {
		return nil, err
	}
	select {
	case <-c.published:
	case <-ctx.Done():
		return nil, errors.New("media: track not published")
	}
	if _, err := c.pub.pc.AddTransceiverFromTrack(track, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly}); err != nil {
		return nil, err
	}
	return track, nil
}

// loop пишет кадры по кругу с шагом every, пока соединение не закрыто; perPacket — оценка заголовков RTP кадра.
func (c *lkConn) loop(track *webrtc.TrackLocalStaticSample, framesOf [][]byte, every time.Duration, perPacket func(int) int) {
	t := time.NewTicker(every)
	defer t.Stop()
	for i := 0; ; i++ {
		select {
		case <-c.done:
			return
		case <-t.C:
		}
		f := framesOf[i%len(framesOf)]
		if track.WriteSample(pmedia.Sample{Data: f, Duration: every}) == nil {
			c.sent.Add(int64(len(f) + perPacket(len(f))))
		}
	}
}

// publish — микрофон (клип, кадр в 20 ms; none — без него) и камера (VP8 из клипа), одним offer публикатора.
func (c *lkConn) publish(ctx context.Context, clip, video string) error {
	var starts []func()
	if clip != PublishNone || c.voice {
		framesOf := clipFrames(clip)
		if !c.voice && len(framesOf) == 0 {
			return fmt.Errorf("media: no clip %q", clip)
		}
		track, err := c.addTrack(ctx, webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2},
			&livekit.AddTrackRequest{Name: "microphone", Type: livekit.TrackType_AUDIO, Source: livekit.TrackSource_MICROPHONE})
		if err != nil {
			return err
		}
		if c.voice {
			c.audioOut = track
		} else {
			starts = append(starts, func() { c.loop(track, framesOf, 20*time.Millisecond, func(int) int { return 12 }) })
		}
	}
	if video == VideoCamera {
		framesOf, every := camera()
		if len(framesOf) == 0 || every <= 0 {
			return errors.New("media: no camera clip")
		}
		track, err := c.addTrack(ctx, webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000},
			&livekit.AddTrackRequest{Name: "camera", Type: livekit.TrackType_VIDEO, Source: livekit.TrackSource_CAMERA,
				Width: videoWidth, Height: videoHeight})
		if err != nil {
			return err
		}
		// Кадр VP8 режется на пакеты ~1200 байт: заголовок RTP и дескриптор VP8 на каждый.
		starts = append(starts, func() { c.loop(track, framesOf, every, func(n int) int { return (n/1200 + 1) * 13 }) })
	}
	offer, err := c.pub.pc.CreateOffer(nil)
	if err != nil || c.pub.pc.SetLocalDescription(offer) != nil {
		return errors.New("media: publisher offer failed")
	}
	if err := c.send(&livekit.SignalRequest{Message: &livekit.SignalRequest_Offer{Offer: &livekit.SessionDescription{
		Type: "offer", Sdp: offer.SDP}}}); err != nil {
		return err
	}
	for _, start := range starts {
		go start()
	}
	return nil
}

// WriteAudio — кадр Opus в опубликованный микрофонный трек (голосовой агент).
func (c *lkConn) WriteAudio(frame []byte) error {
	if c.audioOut == nil {
		return errors.New("media: no audio track")
	}
	if err := c.audioOut.WriteSample(pmedia.Sample{Data: frame, Duration: 20 * time.Millisecond}); err == nil {
		c.sent.Add(int64(len(frame) + 12))
	}
	return nil
}

func (c *lkConn) BytesOut() int64 { return c.sent.Load() }

func (c *lkConn) RTT() time.Duration {
	for _, w := range []*pc{c.pub, c.sub} {
		if w == nil {
			continue
		}
		for _, s := range w.pc.GetStats() {
			if p, ok := s.(webrtc.ICECandidatePairStats); ok && p.Nominated && p.CurrentRoundTripTime > 0 {
				return time.Duration(p.CurrentRoundTripTime * float64(time.Second))
			}
		}
	}
	return 0
}

func (c *lkConn) Close() {
	c.closeOnce.Do(func() {
		close(c.done)
		_ = c.send(&livekit.SignalRequest{Message: &livekit.SignalRequest_Leave{Leave: &livekit.LeaveRequest{
			Reason: livekit.DisconnectReason_CLIENT_INITIATED}}})
		c.ws.Close()
		for _, w := range []*pc{c.pub, c.sub} {
			if w != nil {
				_ = w.pc.Close()
			}
		}
	})
}

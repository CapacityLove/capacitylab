package media

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"

	"capacitylab.dev/engine/internal/httpc"
	"capacitylab.dev/engine/internal/jsonv"
	"github.com/pion/opus"
)

const (
	VoiceNoAudio     = "no_audio"
	VoiceTimeout     = "timeout"
	VoiceClosedEarly = "closed_early"
)

type VoiceTurn struct {
	Kind        string
	Clip        string
	DurationMs  int64
	TimeoutMs   int64
	SilenceMs   int64
	ThresholdDb float64
}

type VoiceICEServer struct {
	URLs       []string
	Username   string
	Credential string
}

type VoiceICE struct {
	Get        string
	Optional   bool
	URLs       string
	Username   string
	Credential string
}

type VoiceLiveKit struct {
	Token string
	URL   string
}

type VoiceSmallWebRTC struct {
	Signaling          string
	ICE                *VoiceICE
	ICEServers         []VoiceICEServer
	ICETransportPolicy string
}

type VoiceSpec struct {
	Transport   string
	Host        string
	Turns       []VoiceTurn
	LiveKit     *VoiceLiveKit
	SmallWebRTC *VoiceSmallWebRTC
}

func ParseVoiceSpec(raw jsonv.Raw) (*VoiceSpec, error) {
	if !raw.Set || raw.V == nil {
		return nil, nil
	}
	o := raw.Object()
	if o == nil {
		return nil, errors.New("voice: not an object")
	}
	str := func(obj *jsonv.Object, key string) string {
		if obj == nil {
			return ""
		}
		v, _ := obj.Get(key)
		s, _ := v.(string)
		return s
	}
	num := func(obj *jsonv.Object, key string) float64 {
		if obj == nil {
			return 0
		}
		v, _ := obj.Get(key)
		f, _ := v.(float64)
		return f
	}
	sp := &VoiceSpec{Transport: str(o, "transport"), Host: strings.ToLower(str(o, "host"))}
	if rawTurns, ok := o.Get("turns"); ok {
		if list, ok := rawTurns.([]any); ok {
			for _, item := range list {
				to, _ := item.(*jsonv.Object)
				if to == nil {
					continue
				}
				turn := VoiceTurn{Kind: str(to, "kind"), Clip: str(to, "clip")}
				turn.DurationMs = int64(num(to, "durationMs"))
				if turn.DurationMs == 0 {
					turn.DurationMs = int64(num(to, "ms"))
				}
				turn.TimeoutMs = int64(num(to, "timeoutMs"))
				turn.SilenceMs = int64(num(to, "silenceMs"))
				turn.ThresholdDb = num(to, "thresholdDb")
				sp.Turns = append(sp.Turns, turn)
			}
		}
	}
	if lk, ok := o.Get("livekit"); ok {
		lo, _ := lk.(*jsonv.Object)
		sp.LiveKit = &VoiceLiveKit{Token: str(lo, "token"), URL: str(lo, "url")}
	}
	if sw, ok := o.Get("smallwebrtc"); ok {
		so, _ := sw.(*jsonv.Object)
		w := &VoiceSmallWebRTC{Signaling: str(so, "signaling"), ICETransportPolicy: str(so, "iceTransportPolicy")}
		if ice, ok := so.Get("ice"); ok {
			io, _ := ice.(*jsonv.Object)
			if io != nil {
				op := false
				if b, ok := io.Get("optional"); ok {
					if v, ok := b.(bool); ok {
						op = v
					}
				}
				w.ICE = &VoiceICE{Get: str(io, "get"), Optional: op, URLs: str(io, "urls"), Username: str(io, "username"), Credential: str(io, "credential")}
			}
		}
		if servers, ok := so.Get("iceServers"); ok {
			if list, ok := servers.([]any); ok {
				for _, item := range list {
					io, _ := item.(*jsonv.Object)
					if io == nil {
						continue
					}
					server := VoiceICEServer{Username: str(io, "username"), Credential: str(io, "credential")}
					if v, ok := io.Get("urls"); ok {
						switch t := v.(type) {
						case string:
							server.URLs = []string{t}
						case []any:
							for _, x := range t {
								if s, ok := x.(string); ok {
									server.URLs = append(server.URLs, s)
								}
							}
						}
					}
					w.ICEServers = append(w.ICEServers, server)
				}
			}
		}
		sp.SmallWebRTC = w
	}
	if sp.Transport != "livekit" && sp.Transport != "smallwebrtc" {
		return nil, fmt.Errorf("voice: unknown transport %q", sp.Transport)
	}
	if sp.Host == "" || len(sp.Turns) == 0 {
		return nil, errors.New("voice: transport, host and turns are required")
	}
	return sp, nil
}

type VoiceCall struct {
	Spec    *VoiceSpec
	Headers http.Header
	Cookies []*http.Cookie
	Clips   map[string][][]byte
}

type VoiceSink struct {
	Audio      func(id string, payload []byte, at time.Time)
	TrackEnded func(id string)
	CallEnded  func(reason string)
	Failed     func(reason string)
}

type VoiceTransport interface {
	WriteAudio(frame []byte) error
	Close()
	Result() Result
}

type VoiceClient interface {
	OpenVoice(ctx context.Context, call *VoiceCall, sink VoiceSink) (VoiceTransport, error)
}

type VoiceError struct{ Reason string }

func (e *VoiceError) Error() string { return "voice: " + e.Reason }

func voiceFailOf(err error) string {
	var ve *VoiceError
	if errors.As(err, &ve) && ve.Reason != "" {
		return ve.Reason
	}
	return FailConnect
}

type VoiceResult struct {
	Turns     int
	Completed int
	NoAudio   int
	Timeout   int
	TurnMs    []float64
	SpeechMs  []float64
	Fail      string
	Cancelled bool
	Media     Result
}

func LoadClipFrames(contentType, base64Content string) ([][]byte, error) {
	if strings.ToLower(contentType) != "audio/ogg" {
		return nil, fmt.Errorf("voice clip is not audio/ogg: %s", contentType)
	}
	data, err := base64.StdEncoding.DecodeString(base64Content)
	if err != nil {
		return nil, fmt.Errorf("voice clip base64: %w", err)
	}
	frames := readOgg(data)
	if len(frames) == 0 {
		return nil, errors.New("voice clip has no Opus frames")
	}
	return frames, nil
}

func BuiltinClipFrames(name string) [][]byte { return clipFrames(name) }

type voiceFrame struct {
	db float64
	at time.Time
}

type voicePlayer struct {
	mu     sync.Mutex
	frames [][]byte
	idx    int
}

func (p *voicePlayer) set(frames [][]byte) {
	p.mu.Lock()
	p.frames, p.idx = frames, 0
	p.mu.Unlock()
}
func (p *voicePlayer) next() []byte {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.idx < len(p.frames) {
		f := p.frames[p.idx]
		p.idx++
		return f
	}
	return silenceFrame
}

func rmsDb(samples []int16) float64 {
	if len(samples) == 0 {
		return -120
	}
	var sum float64
	for _, s := range samples {
		v := float64(s) / 32768.0
		sum += v * v
	}
	rms := math.Sqrt(sum / float64(len(samples)))
	if rms <= 1e-9 {
		return -120
	}
	return 20 * math.Log10(rms)
}

func voiceDecoder(ctx context.Context, in <-chan struct {
	id      string
	payload []byte
	at      time.Time
}, out chan<- voiceFrame) {
	dec, err := opus.NewDecoderWithOutput(48000, 1)
	if err != nil {
		dec = opus.NewDecoder()
	}
	channels := 1
	var pending []int16
	for {
		select {
		case <-ctx.Done():
			return
		case pkt, ok := <-in:
			if !ok {
				return
			}
			if len(pkt.payload) == 0 {
				continue
			}
			stereo := len(pkt.payload) > 0 && (pkt.payload[0]&4) != 0
			wantCh := 1
			if stereo {
				wantCh = 2
			}
			if wantCh != channels {
				if d, err := opus.NewDecoderWithOutput(48000, wantCh); err == nil {
					dec, channels = d, wantCh
					pending = nil
				}
			}
			buf := make([]int16, 5760*channels)
			n, err := dec.DecodeToInt16(pkt.payload, buf)
			if err != nil || n <= 0 {
				continue
			}
			samples := buf[:n]
			if channels == 2 {
				mono := make([]int16, n/2)
				for i := 0; i < len(mono); i++ {
					mono[i] = int16((int32(samples[2*i]) + int32(samples[2*i+1])) / 2)
				}
				samples = mono
			}
			pending = append(pending, samples...)
			for len(pending) >= 960 {
				chunk := pending[:960]
				pending = pending[960:]
				select {
				case out <- voiceFrame{db: rmsDb(chunk), at: pkt.at}:
				case <-ctx.Done():
					return
				}
			}
		}
	}
}

type voiceState struct {
	lastActive time.Time
	hasActive  bool
}

func (s *voiceState) observe(fr voiceFrame, threshold float64) bool {
	active := fr.db > threshold
	if active {
		s.lastActive = fr.at
		s.hasActive = true
	}
	return active
}

// RunVoice выполняет сценарий say/listen/hold поверх транспорта и считает метрики реплик.
func RunVoice(ctx context.Context, client VoiceClient, call *VoiceCall, fail func(string)) VoiceResult {
	res := VoiceResult{}
	reportFail := func(reason string) {
		if fail != nil {
			fail(reason)
		}
	}
	if client == nil || call == nil || call.Spec == nil {
		res.Fail = FailConnect
		reportFail(res.Fail)
		return res
	}
	sctx, cancel := context.WithCancel(ctx)
	defer cancel()
	pktCh := make(chan struct {
		id      string
		payload []byte
		at      time.Time
	}, 256)
	frameCh := make(chan voiceFrame, 512)
	endedCh := make(chan string, 4)
	failCh := make(chan string, 1)
	var failOnce sync.Once
	report := func(reason string) {
		failOnce.Do(func() { failCh <- reason })
	}
	tr, err := client.OpenVoice(sctx, call, VoiceSink{
		Audio: func(id string, payload []byte, at time.Time) {
			select {
			case pktCh <- struct {
				id      string
				payload []byte
				at      time.Time
			}{id, payload, at}:
			case <-sctx.Done():
			}
		},
		TrackEnded: func(id string) {
			select {
			case endedCh <- "track":
			default:
			}
		},
		CallEnded: func(reason string) {
			select {
			case endedCh <- "call-ended":
			default:
			}
		},
		Failed: report,
	})
	if err != nil {
		res.Fail = voiceFailOf(err)
		reportFail(res.Fail)
		return res
	}
	closed := false
	closeTr := func() {
		if !closed {
			closed = true
			cancel()
			tr.Close()
		}
	}
	defer closeTr()
	go voiceDecoder(sctx, pktCh, frameCh)
	player := &voicePlayer{}
	var pumpWG sync.WaitGroup
	pumpWG.Add(1)
	go func() {
		defer pumpWG.Done()
		t := time.NewTicker(20 * time.Millisecond)
		defer t.Stop()
		for {
			select {
			case <-sctx.Done():
				return
			case <-t.C:
				_ = tr.WriteAudio(player.next())
			}
		}
	}()
	finish := func(cancelled bool, failReason string) VoiceResult {
		res.Cancelled = cancelled
		res.Fail = failReason
		if failReason != "" {
			reportFail(failReason)
		}
		cancel()
		pumpWG.Wait()
		res.Media = tr.Result()
		res.Media.Cancelled = cancelled
		closeTr()
		return res
	}
	s := &voiceSession{ctx: sctx, call: call, player: player, frames: frameCh, ended: endedCh, failed: failCh, res: &res}
	for i := range call.Spec.Turns {
		if end, reason := s.turn(&call.Spec.Turns[i]); end != voiceNext {
			return finish(end == voiceCallOver, reason)
		}
	}
	return finish(true, "")
}

// voiceTurnEnd — чем кончилась реплика сценария.
type voiceTurnEnd int

const (
	voiceNext     voiceTurnEnd = iota // идёт следующая реплика
	voiceCallOver                     // звонок закрыт после ответа агента: оставшиеся реплики не идут
	voiceFailed                       // звонок сорван, причина — рядом
)

// voiceSession — открытый звонок, по которому идут реплики: что играть, кадры агента и события транспорта.
type voiceSession struct {
	ctx    context.Context
	call   *VoiceCall
	player *voicePlayer
	frames <-chan voiceFrame
	ended  <-chan string
	failed <-chan string
	state  voiceState
	res    *VoiceResult
}

func (s *voiceSession) turn(turn *VoiceTurn) (voiceTurnEnd, string) {
	switch turn.Kind {
	case "say":
		return s.say(turn)
	case "hold":
		return s.wait(time.Duration(turn.DurationMs) * time.Millisecond)
	case "listen":
		return s.listen(turn)
	}
	return voiceNext, ""
}

func (s *voiceSession) say(turn *VoiceTurn) (voiceTurnEnd, string) {
	frames := s.call.Clips[turn.Clip]
	if len(frames) == 0 && (turn.Clip == PublishSpeech || turn.Clip == PublishTone) {
		frames = clipFrames(turn.Clip)
	}
	if len(frames) == 0 {
		return voiceFailed, FailConnect
	}
	s.player.set(frames)
	ms := turn.DurationMs
	if ms <= 0 {
		ms = int64(len(frames) * 20)
	}
	if end, reason := s.wait(time.Duration(ms) * time.Millisecond); end != voiceNext {
		return end, reason
	}
	s.player.set(nil)
	return voiceNext, ""
}

func (s *voiceSession) drainFrames(threshold float64) {
	for {
		select {
		case fr := <-s.frames:
			s.state.observe(fr, threshold)
		default:
			return
		}
	}
}

// wait пережидает время реплики; речь агента при этом только отмечается.
func (s *voiceSession) wait(d time.Duration) (voiceTurnEnd, string) {
	deadline := time.Now().Add(d)
	for {
		s.drainFrames(-40)
		left := time.Until(deadline)
		if left <= 0 {
			return voiceNext, ""
		}
		select {
		case <-s.ctx.Done():
			return voiceFailed, FailDisconnected
		case reason := <-s.failed:
			return voiceFailed, reason
		case <-s.ended:
			return voiceFailed, VoiceClosedEarly
		case fr := <-s.frames:
			s.state.observe(fr, -40)
		case <-time.After(minDuration(left, 10*time.Millisecond)):
		}
	}
}

// listen ждёт ответ агента: от начала хода до речи (turn_ms) и до тишины после неё (speech_ms).
func (s *voiceSession) listen(turn *VoiceTurn) (voiceTurnEnd, string) {
	silence := time.Duration(turn.SilenceMs) * time.Millisecond
	if silence <= 0 {
		silence = 2 * time.Second
	}
	threshold := turn.ThresholdDb
	if threshold == 0 {
		threshold = -40
	}
	timeout := time.Duration(turn.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	ref := time.Now()
	deadline := ref.Add(timeout)
	// Хвост прошлого ответа: пока агент не молчал silence, слушаем тишину и не начинаем ход.
	armed := !s.state.hasActive || ref.Sub(s.state.lastActive) >= silence
	speechStarted := false
	var speechStart time.Time
	var turnMs float64
	completed := func() {
		at := s.state.lastActive.Add(20 * time.Millisecond)
		s.res.Turns++
		s.res.Completed++
		s.res.TurnMs = append(s.res.TurnMs, turnMs)
		s.res.SpeechMs = append(s.res.SpeechMs, max(0, at.Sub(speechStart).Seconds()*1000))
	}
	for {
		s.drainFrames(threshold)
		now := time.Now()
		if !armed && (!s.state.hasActive || now.Sub(s.state.lastActive) >= silence) {
			armed = true
		}
		if speechStarted && now.Sub(s.state.lastActive) >= silence {
			completed()
			s.player.set(nil)
			return voiceNext, ""
		}
		if now.After(deadline) {
			s.res.Turns++
			if speechStarted {
				s.res.Timeout++
				return voiceFailed, VoiceTimeout
			}
			s.res.NoAudio++
			return voiceFailed, VoiceNoAudio
		}
		left := time.Until(deadline)
		select {
		case <-s.ctx.Done():
			return voiceFailed, FailDisconnected
		case reason := <-s.failed:
			return voiceFailed, reason
		case reason := <-s.ended:
			if speechStarted {
				completed()
				if reason != "track" {
					return voiceCallOver, ""
				}
				s.player.set(nil)
				return voiceNext, ""
			}
			if reason == "track" {
				continue
			}
			return voiceFailed, VoiceClosedEarly
		case fr := <-s.frames:
			active := s.state.observe(fr, threshold)
			if !armed {
				continue
			}
			if active && !speechStarted {
				speechStarted = true
				speechStart = fr.at
				turnMs = max(0, fr.at.Sub(ref).Seconds()*1000)
			}
		case <-time.After(minDuration(left, 10*time.Millisecond)):
		}
	}
}

func minDuration(a, b time.Duration) time.Duration {
	if a < b {
		return a
	}
	return b
}

// VoiceClients — клиент голосовых транспортов: LiveKit и Pipecat SmallWebRTC на одном Pion.
type VoiceClients struct {
	Policy    func(netip.Addr) error
	TLSConfig *tls.Config
	Timeout   time.Duration

	resolver httpc.Resolver // подменяют тесты
}

func (v *VoiceClients) addresses() addresses {
	return addresses{policy: v.Policy, resolver: v.resolver}
}

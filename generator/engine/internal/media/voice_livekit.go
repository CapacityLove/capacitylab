package media

import (
	"context"
	"time"
)

func (v *VoiceClients) OpenVoice(ctx context.Context, call *VoiceCall, sink VoiceSink) (VoiceTransport, error) {
	if call == nil || call.Spec == nil {
		return nil, &VoiceError{Reason: FailConnect}
	}
	switch call.Spec.Transport {
	case "livekit":
		return v.openLiveKitVoice(ctx, call, sink)
	case "smallwebrtc":
		return v.openSmallWebRTC(ctx, call, sink)
	}
	return nil, &VoiceError{Reason: FailConnect}
}

type lkVoiceTransport struct {
	conn     *lkConn
	started  time.Time
	start    time.Time
	first    time.Time
	packets  int64
	bytesIn  int64
	received bool
	failed   string
}

func (t *lkVoiceTransport) WriteAudio(frame []byte) error { return t.conn.WriteAudio(frame) }
func (t *lkVoiceTransport) Close()                        { t.conn.Close() }
func (t *lkVoiceTransport) Result() Result {
	r := Result{Connected: true, ConnectMs: float64(t.started.Sub(t.start).Milliseconds()), FirstMs: -1}
	if !t.first.IsZero() {
		r.FirstMs = float64(t.first.Sub(t.started).Milliseconds())
	}
	r.Packets, r.BytesIn = t.packets, t.bytesIn
	r.TracksExpected = 1
	if t.received {
		r.TracksReceived = 1
	}
	if t.failed != "" {
		r.Fail = t.failed
	}
	r.Seconds = time.Since(t.started).Seconds()
	r.BytesOut = t.conn.BytesOut()
	return r
}

func (v *VoiceClients) openLiveKitVoice(ctx context.Context, call *VoiceCall, sink VoiceSink) (VoiceTransport, error) {
	spec := call.Spec.LiveKit
	if spec == nil {
		return nil, &VoiceError{Reason: FailToken}
	}
	if fail := CheckURL(spec.URL, call.Spec.Host); fail != "" {
		// check/compile refuses mismatch; runtime also validates the referenced URL before sending the token.
		if fail == FailConnect {
			return nil, &VoiceError{Reason: FailConnect}
		}
	}
	l := &LiveKit{Policy: v.Policy, Timeout: v.Timeout, resolver: v.resolver}
	if l.Timeout <= 0 {
		l.Timeout = 20 * time.Second
	}
	t := &lkVoiceTransport{}
	ev := Events{
		Audio: func(id string, payload []byte, at time.Time) {
			if t.first.IsZero() {
				t.first = at
			}
			t.packets++
			t.bytesIn += int64(len(payload))
			t.received = true
			if sink.Audio != nil {
				sink.Audio(id, payload, at)
			}
		},
		Ended: func(id string) {
			if sink.TrackEnded != nil {
				sink.TrackEnded(id)
			}
		},
		Disconnected: func() {
			t.failed = FailDisconnected
			if sink.CallEnded != nil {
				sink.CallEnded("disconnected")
			}
		},
	}
	conn, err := l.Connect(ctx, spec.URL, spec.Token, Options{Publish: PublishNone, Subscribe: true, Auto: true, Voice: true}, ev)
	if err != nil {
		return nil, &VoiceError{Reason: classify(err)}
	}
	t.conn = conn.(*lkConn)
	t.start = time.Now()
	t.started = time.Now()
	return t, nil
}

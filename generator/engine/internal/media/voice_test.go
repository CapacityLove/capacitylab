package media

import (
	"context"
	"testing"
	"time"
)

type fakeVoiceTransport struct {
	sink    VoiceSink
	closed  bool
	sent    int
	onWrite func(frame []byte)
}

func (t *fakeVoiceTransport) WriteAudio(frame []byte) error {
	t.sent++
	if t.onWrite != nil {
		t.onWrite(frame)
	}
	return nil
}
func (t *fakeVoiceTransport) Close()         { t.closed = true }
func (t *fakeVoiceTransport) Result() Result { return Result{Connected: true, TracksReceived: 1} }

type fakeVoiceClient struct {
	run     func(ctx context.Context, sink VoiceSink, tr *fakeVoiceTransport)
	onWrite func(frame []byte)
	onOpen  func(sink VoiceSink)
	tr      *fakeVoiceTransport
}

func (c *fakeVoiceClient) OpenVoice(ctx context.Context, call *VoiceCall, sink VoiceSink) (VoiceTransport, error) {
	tr := &fakeVoiceTransport{onWrite: c.onWrite}
	c.tr = tr
	if c.onOpen != nil {
		c.onOpen(sink)
	}
	if c.run != nil {
		go c.run(ctx, sink, tr)
	}
	return tr, nil
}

func voiceCall(turns ...VoiceTurn) *VoiceCall {
	return &VoiceCall{
		Spec: &VoiceSpec{Transport: "livekit", Host: "voice.example.com", Turns: turns,
			LiveKit: &VoiceLiveKit{Token: "t", URL: "wss://voice.example.com"}},
		Clips: map[string][][]byte{"tone": clipFrames(PublishTone)},
	}
}

func TestVoiceTurnMeasuresFirstSpeechAndSilence(t *testing.T) {
	speech := clipFrames(PublishSpeech)
	client := &fakeVoiceClient{}
	client.run = func(ctx context.Context, sink VoiceSink, tr *fakeVoiceTransport) {
		// listen starts right after a 60ms say; answer after ~80ms, then quiet.
		time.Sleep(140 * time.Millisecond)
		for i := 0; i < 10; i++ {
			f := speech[i%len(speech)]
			sink.Audio("agent", f, time.Now())
			time.Sleep(20 * time.Millisecond)
		}
	}
	call := voiceCall(
		VoiceTurn{Kind: "say", Clip: "tone", DurationMs: 60},
		VoiceTurn{Kind: "listen", TimeoutMs: 2000, SilenceMs: 150, ThresholdDb: -40},
	)
	res := RunVoice(context.Background(), client, call, nil)
	if res.Fail != "" || res.Turns != 1 || res.Completed != 1 || res.NoAudio != 0 || res.Timeout != 0 {
		t.Fatalf("result %+v", res)
	}
	if len(res.TurnMs) != 1 || res.TurnMs[0] < 40 || res.TurnMs[0] > 600 {
		t.Fatalf("turn ms %v", res.TurnMs)
	}
	if len(res.SpeechMs) != 1 || res.SpeechMs[0] < 100 {
		t.Fatalf("speech ms %v", res.SpeechMs)
	}
	if !res.Cancelled {
		t.Fatalf("expected cancelled close: %+v", res)
	}
}

func TestVoiceNoAudioAndTimeout(t *testing.T) {
	client := &fakeVoiceClient{}
	call := voiceCall(VoiceTurn{Kind: "listen", TimeoutMs: 120, SilenceMs: 100, ThresholdDb: -40})
	res := RunVoice(context.Background(), client, call, nil)
	if res.Fail != VoiceNoAudio || res.NoAudio != 1 || res.Turns != 1 {
		t.Fatalf("no_audio: %+v", res)
	}

	// Один громкий кадр из середины речи: первый кадр клипа тихий.
	loud := clipFrames(PublishSpeech)[10]
	client2 := &fakeVoiceClient{}
	client2.run = func(ctx context.Context, sink VoiceSink, tr *fakeVoiceTransport) {
		time.Sleep(20 * time.Millisecond)
		for i := 0; i < 30; i++ {
			sink.Audio("agent", loud, time.Now())
			time.Sleep(20 * time.Millisecond)
		}
	}
	call2 := voiceCall(VoiceTurn{Kind: "listen", TimeoutMs: 160, SilenceMs: 500, ThresholdDb: -40})
	res2 := RunVoice(context.Background(), client2, call2, nil)
	if res2.Fail != VoiceTimeout || res2.Timeout != 1 || res2.Turns != 1 {
		t.Fatalf("timeout: %+v", res2)
	}
}

func TestVoiceTailDuringNextSayIsIgnored(t *testing.T) {
	speech := clipFrames(PublishSpeech)
	client := &fakeVoiceClient{}
	send := func(sink VoiceSink, count int) {
		for i := 0; i < count; i++ {
			sink.Audio("agent", speech[i%len(speech)], time.Now())
			time.Sleep(20 * time.Millisecond)
		}
	}
	client.run = func(ctx context.Context, sink VoiceSink, tr *fakeVoiceTransport) {
		time.Sleep(40 * time.Millisecond)
		send(sink, 10)
		time.Sleep(1100 * time.Millisecond)
		send(sink, 10)
	}
	tailSent := false
	client.onWrite = func(frame []byte) {
		if !tailSent && string(frame) != string(silenceFrame) && len(frame) > 0 {
			tailSent = true
			go func() {
				// Continuation of the previous answer arrives during the next say.
				time.Sleep(60 * time.Millisecond)
				// Access through captured sink isn't available here; send via a stored sink.
				if voiceTestSink != nil {
					send(*voiceTestSink, 12)
				}
			}()
		}
	}
	call := voiceCall(
		VoiceTurn{Kind: "listen", TimeoutMs: 1500, SilenceMs: 150, ThresholdDb: -40},
		VoiceTurn{Kind: "say", Clip: "tone", DurationMs: 700},
		VoiceTurn{Kind: "listen", TimeoutMs: 2500, SilenceMs: 150, ThresholdDb: -40},
	)
	client.onOpen = func(sink VoiceSink) { voiceTestSink = &sink }
	res := RunVoice(context.Background(), client, call, nil)
	if res.Fail != "" || res.Completed != 2 || len(res.TurnMs) != 2 {
		t.Fatalf("result %+v", res)
	}
	if res.TurnMs[1] < 100 {
		t.Fatalf("second turn started on the tail: %v", res.TurnMs)
	}
}

var voiceTestSink *VoiceSink

func TestVoiceDecoderReadsSpeechAndSilence(t *testing.T) {
	speech := clipFrames(PublishSpeech)
	if len(speech) == 0 || len(silenceFrame) == 0 {
		t.Fatal("missing test clips")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	in := make(chan struct {
		id      string
		payload []byte
		at      time.Time
	}, 32)
	out := make(chan voiceFrame, 32)
	go voiceDecoder(ctx, in, out)
	for i := 0; i < 8; i++ {
		in <- struct {
			id      string
			payload []byte
			at      time.Time
		}{"agent", speech[10+i], time.Now()}
	}
	for i := 0; i < 4; i++ {
		in <- struct {
			id      string
			payload []byte
			at      time.Time
		}{"agent", silenceFrame, time.Now()}
	}
	active := 0
	quiet := 0
	deadline := time.After(2 * time.Second)
	for active == 0 || quiet == 0 {
		select {
		case fr := <-out:
			if fr.db > -40 {
				active++
			} else {
				quiet++
			}
		case <-deadline:
			t.Fatalf("decoder produced active=%d quiet=%d", active, quiet)
		}
	}
}

package media

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gorilla/websocket"
	"github.com/livekit/protocol/livekit"
	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"

	"capacitylab.dev/engine/internal/httpc"
)

// SSRF: удалённые кандидаты ICE, серверы STUN/TURN и адрес сигналинга проходят ту же политику адресов, что цели.
func TestLiveKitFiltersForbiddenAddresses(t *testing.T) {
	l := &LiveKit{Policy: httpc.DefaultPolicy}
	for ip, keep := range map[string]bool{
		"8.8.8.8": true, "2001:4860:4860::8888": true,
		"10.0.0.1": false, "127.0.0.1": false, "169.254.169.254": false, "192.168.1.5": false,
		"fdaa::1": false, "fe80::1": false, "::1": false, "::ffff:10.0.0.1": false,
	} {
		if got := l.addresses().keepRemote(net.ParseIP(ip)); got != keep {
			t.Errorf("remote candidate %s: keep %v", ip, got)
		}
	}
	servers := l.iceServers(context.Background(), []*livekit.ICEServer{
		{Urls: []string{"stun:8.8.8.8:3478", "turn:10.0.0.1:3478?transport=udp"}},
		{Urls: []string{"turns:127.0.0.1:443?transport=tcp"}, Username: "u", Credential: "c"},
	})
	if len(servers) != 1 || len(servers[0].URLs) != 1 || servers[0].URLs[0] != "stun:8.8.8.8:3478" {
		t.Fatalf("ice servers %+v", servers)
	}
	if _, err := l.addresses().dial(context.Background(), "tcp", "127.0.0.1:7880"); err == nil || !strings.Contains(err.Error(), "forbidden") {
		t.Fatalf("signal dial to loopback: %v", err)
	}
	_, err := l.Connect(context.Background(), "wss://127.0.0.1:7880", "secret-token", Options{Publish: PublishNone}, Events{})
	if err == nil || errors.Is(err, ErrToken) || strings.Contains(err.Error(), "secret-token") {
		t.Fatalf("connect to loopback: %v", err)
	}
	var calls int
	l = &LiveKit{Policy: func(netip.Addr) error { calls++; return errors.New("no") }, Timeout: time.Second}
	if _, err := l.Connect(context.Background(), "ws://lk.example.com", "t", Options{}, Events{}); err == nil || calls != 0 {
		t.Fatalf("plain ws: %v, policy calls %d", err, calls)
	}
}

func TestSignalURL(t *testing.T) {
	got, err := signalURL("wss://lk.example.com/prefix/", true)
	if err != nil || !strings.HasPrefix(got, "wss://lk.example.com/prefix/rtc?") || !strings.Contains(got, "auto_subscribe=1") ||
		strings.Contains(got, "access_token") {
		t.Fatalf("%s %v", got, err)
	}
	if _, err := signalURL("https://lk.example.com", true); err == nil {
		t.Fatal("https accepted")
	}
}

// readJoin слушает отмену родительского ctx, даже если сервер ещё не прислал JoinResponse.
func TestReadJoinHonorsContextCancel(t *testing.T) {
	release := make(chan struct{})
	upgrader := websocket.Upgrader{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		<-release
	}))
	defer func() {
		close(release)
		srv.Close()
	}()
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	c := &lkConn{ws: ws}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := c.readJoin(ctx)
		done <- err
	}()
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("readJoin returned without a join response")
		}
	case <-time.After(time.Second):
		t.Fatal("readJoin did not honor context cancellation")
	}
}

// Сигналинг умер во время подключения: ожидание ICE кончается ошибкой; умер до отметки live — Disconnected сразу.
func TestSignalDeathDuringConnect(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := &lkConn{done: make(chan struct{}), readDone: make(chan struct{})}
		w := &pc{connected: make(chan struct{}), failed: make(chan struct{})}
		time.AfterFunc(time.Second, func() { close(c.readDone) })
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		if err := c.await(context.Background(), ctx, w); !errors.Is(err, errSignalClosed) {
			t.Fatalf("await: %v", err)
		}
		if err := c.await(context.Background(), ctx, nil); !errors.Is(err, errSignalClosed) {
			t.Fatalf("await without ICE: %v", err)
		}
		dropped := 0
		c.ev.Disconnected = func() { dropped++ }
		c.disconnected() // до live — не событие
		c.goLive()
		c.goLive()
		if dropped != 1 {
			t.Fatalf("disconnected %d times", dropped)
		}
	})
}

// Подписки сервера: offer подписчика называет аудио- и видеотреки, которые нам шлют; inactive и порт 0 — сняты.
func TestOfferTracks(t *testing.T) {
	offer := "v=0\r\no=- 1 2 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n" +
		"m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=mid:0\r\na=sendonly\r\na=msid:PA_a|TR_aaa TR_aaa\r\na=rtpmap:111 opus/48000/2\r\n" +
		"m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=mid:1\r\na=inactive\r\na=msid:PA_b|TR_bbb TR_bbb\r\na=rtpmap:111 opus/48000/2\r\n" +
		"m=audio 0 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=mid:2\r\na=sendonly\r\na=msid:PA_c|TR_ccc TR_ccc\r\na=rtpmap:111 opus/48000/2\r\n" +
		"m=video 9 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 0.0.0.0\r\na=mid:3\r\na=sendonly\r\na=msid:PA_a|TR_vvv TR_vvv\r\na=rtpmap:96 VP8/90000\r\n" +
		"m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\na=mid:4\r\na=sendrecv\r\na=msid:stream TR_ddd\r\na=rtpmap:111 opus/48000/2\r\n"
	if got, videos := offerTracks(offer, true); strings.Join(got, ",") != "TR_aaa,TR_vvv,TR_ddd" || strings.Join(videos, ",") != "TR_vvv" {
		t.Fatalf("%v %v", got, videos)
	}
	// Без камеры видео не ждут; H264 соседа наш answer отклонит — его не ждут и с камерой.
	if got, _ := offerTracks(offer, false); strings.Join(got, ",") != "TR_aaa,TR_ddd" {
		t.Fatalf("audio only: %v", got)
	}
	h264 := strings.Replace(offer, "VP8/90000", "H264/90000", 1)
	if got, videos := offerTracks(h264, true); strings.Join(got, ",") != "TR_aaa,TR_ddd" || len(videos) != 0 {
		t.Fatalf("h264: %v %v", got, videos)
	}
	if u, _ := signalURL("wss://lk.example.com", false); !strings.Contains(u, "auto_subscribe=0") {
		t.Fatalf("%s", u)
	}
}

// Камера соседа — такой же трек, как микрофон: опубликована, выключена (muted) и снята сообщаются одинаково.
func TestUpdateCountsNeighbourVideo(t *testing.T) {
	var published, unpublished []string
	muted := map[string]bool{}
	var videos []string
	c := &lkConn{self: "PA_me", video: true, known: map[string][]string{}, muted: map[string]bool{}, ev: Events{
		Published:   func(id string) { published = append(published, id) },
		Unpublished: func(id string) { unpublished = append(unpublished, id) },
		Muted:       func(id string, m bool) { muted[id] = m },
		Video:       func(id string) { videos = append(videos, id) },
	}}
	c.update([]*livekit.ParticipantInfo{{Sid: "PA_a", Tracks: []*livekit.TrackInfo{
		{Sid: "TR_mic", Type: livekit.TrackType_AUDIO}, {Sid: "TR_cam", Type: livekit.TrackType_VIDEO, Muted: true},
		{Sid: "TR_data", Type: livekit.TrackType_DATA}}}})
	if strings.Join(published, ",") != "TR_mic,TR_cam" || !muted["TR_cam"] || strings.Join(videos, ",") != "TR_cam" {
		t.Fatalf("published %v, muted %v", published, muted)
	}
	c.update([]*livekit.ParticipantInfo{{Sid: "PA_a", Tracks: []*livekit.TrackInfo{{Sid: "TR_mic", Type: livekit.TrackType_AUDIO}}}})
	if strings.Join(unpublished, ",") != "TR_cam" {
		t.Fatalf("unpublished %v", unpublished)
	}
}

// Участник без камеры видео соседей не ждёт: камера (любого кодека) не Published — ложного no_media нет.
func TestAudioOnlyIgnoresNeighbourVideo(t *testing.T) {
	var published []string
	c := &lkConn{self: "PA_me", known: map[string][]string{}, muted: map[string]bool{}, ev: Events{
		Published: func(id string) { published = append(published, id) }}}
	c.update([]*livekit.ParticipantInfo{{Sid: "PA_a", Tracks: []*livekit.TrackInfo{
		{Sid: "TR_mic", Type: livekit.TrackType_AUDIO}, {Sid: "TR_cam", Type: livekit.TrackType_VIDEO, MimeType: "video/H264"}}}})
	if strings.Join(published, ",") != "TR_mic" {
		t.Fatalf("published %v", published)
	}
}

// Голосовой участник не регистрирует VP8: его answer отклоняет m=video соседа (порт 0), видео не идёт в генератор.
func TestAudioOnlyAnswerRejectsVideo(t *testing.T) {
	// Оффер с VP8 собирает API с камерой; голосовой отвечает на него своим API.
	l := &LiveKit{}
	camAPI, _ := l.api(true)
	audioAPI, _ := l.api(false)
	pub, _ := camAPI.NewPeerConnection(webrtc.Configuration{})
	defer pub.Close()
	for _, kind := range []webrtc.RTPCodecType{webrtc.RTPCodecTypeAudio, webrtc.RTPCodecTypeVideo} {
		_, _ = pub.AddTransceiverFromKind(kind, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly})
	}
	offer, _ := pub.CreateOffer(nil)
	for video, wantVideo := range map[bool]bool{false: false, true: true} {
		api := audioAPI
		if video {
			api = camAPI
		}
		sub, _ := api.NewPeerConnection(webrtc.Configuration{})
		if err := sub.SetRemoteDescription(offer); err != nil {
			t.Fatal(err)
		}
		ans, err := sub.CreateAnswer(nil)
		sub.Close()
		if err != nil {
			t.Fatal(err)
		}
		var d sdp.SessionDescription
		if err := d.UnmarshalString(ans.SDP); err != nil {
			t.Fatal(err)
		}
		videos := 0
		for _, m := range d.MediaDescriptions {
			if m.MediaName.Media == "video" {
				videos++
				if (m.MediaName.Port.Value != 0) != wantVideo {
					t.Fatalf("camera %v: video port %d", video, m.MediaName.Port.Value)
				}
			}
		}
		if videos != 1 {
			t.Fatalf("camera %v: %d video sections in the answer", video, videos)
		}
	}
}

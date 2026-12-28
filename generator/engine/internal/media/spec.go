// Package media — участник комнаты LiveKit (openspec/changes/livekit-media): по событию WebSocket-сессии игры берёт
// токен с авторизацией этой сессии, подключается к серверу, публикует заранее закодированный Opus и принимает треки
// соседей, пока идёт сессия (с video: camera — ещё VP8 камеры; видео соседей считается, как аудио). Меряет подключение, первый пакет, потери, джиттер и битрейт; провал — token, connect,
// ice, disconnected, no_media.
//
// Сеть — за интерфейсом Client: в продакшене свой клиент на Pion (livekit.go), в тестах — подделка.
package media

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
)

// Причины провала медиа (media.failed сводки).
const (
	FailToken        = "token"
	FailConnect      = "connect"
	FailICE          = "ice"
	FailDisconnected = "disconnected"
	FailNoMedia      = "no_media"
)

// Что публикует участник.
const (
	PublishSpeech  = "speech"
	PublishTone    = "tone"
	PublishSilence = "silence"
	PublishNone    = "none"
	VideoCamera    = "camera" // видео 640x360 VP8 из клипа образа; без него (none) — без видео
)

// NoMediaAfter — ожидаемый трек без подписки или подписанный трек без пакета дольше этого — провал no_media.
const NoMediaAfter = 10 * time.Second

// Spec — `media.livekit` WebSocket-сессии в плане. Токен берёт GET TokenPath (части: литерал или ссылка уровня
// итерации) с заголовками сессии, значение по TokenPointer; адрес сервера — литерал URL или значение по URLPointer
// того же ответа. Host — хост сервера, который допустил Worker: соединение с другим хостом — провал connect.
type Spec struct {
	TokenPath    []string
	TokenPointer string
	URL          string
	URLPointer   string
	Host         string
	Publish      string
	Video        string // "" (none) или VideoCamera
	Subscribe    bool
	// Server — подписками управляет сервер игры (`subscribe: server`): auto_subscribe выключен, ждут только треки,
	// на которые сервер подписал участника.
	Server bool
}

// ParseSpec читает `livekit` медиа сессии.
func ParseSpec(lk *jsonv.Object) (*Spec, error) {
	if lk == nil {
		return nil, errors.New("media: livekit is not an object")
	}
	str := func(k string) string { v, _ := lk.Get(k); s, _ := v.(string); return s }
	s := &Spec{TokenPointer: str("tokenPointer"), URL: str("url"), URLPointer: str("urlPointer"),
		Host: strings.ToLower(str("host")), Publish: str("publish"), Subscribe: true}
	if v, ok := lk.Get("tokenPath"); ok {
		list, _ := v.([]any)
		for _, x := range list {
			part, _ := x.(string)
			s.TokenPath = append(s.TokenPath, part)
		}
	}
	if v, ok := lk.Get("subscribe"); ok {
		switch t := v.(type) {
		case bool:
			s.Subscribe = t
		case string:
			if t != "server" {
				return nil, fmt.Errorf("media: unknown subscribe %q", t)
			}
			s.Server = true
		default:
			return nil, errors.New("media: subscribe is true, false or \"server\"")
		}
	}
	if s.Publish == "" {
		s.Publish = PublishSpeech
	}
	switch v, _ := lk.Get("video"); v {
	case nil, PublishNone:
	case VideoCamera:
		s.Video = VideoCamera
	default:
		return nil, fmt.Errorf("media: unknown video %v", v)
	}
	switch {
	case len(s.TokenPath) == 0 || !strings.HasPrefix(s.TokenPath[0], "/") || s.TokenPointer == "" || s.Host == "":
		return nil, errors.New("media: livekit needs tokenPath, tokenPointer and host")
	case (s.URL == "") == (s.URLPointer == ""):
		return nil, errors.New("media: livekit needs url or urlPointer")
	case s.Publish != PublishSpeech && s.Publish != PublishTone && s.Publish != PublishSilence && s.Publish != PublishNone:
		return nil, fmt.Errorf("media: unknown publish %q", s.Publish)
	}
	return s, nil
}

// TokenFunc получает свежие адрес сервера и токен (GET с авторизацией сессии). Ошибка — провал token.
type TokenFunc func(ctx context.Context) (url, token string, err error)

// Request — подключение одного участника.
type Request struct {
	Step      string
	Host      string
	Publish   string
	Video     string // VideoCamera — публикует и камеру
	Subscribe bool
	Server    bool // подписки инициирует сервер (Subscribe тоже true)
	Token     TokenFunc
}

// CheckURL — адрес сервера: только wss на допущенном хосте; хост сравнивается по имени и порту (443 по умолчанию).
// "" — годится, иначе причина провала (connect).
func CheckURL(raw, allowed string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "wss" || u.Hostname() == "" || u.User != nil {
		return FailConnect
	}
	if hostPort(u.Hostname(), u.Port()) != hostPort(splitHost(allowed)) {
		return FailConnect
	}
	return ""
}

func splitHost(h string) (string, string) {
	if host, port, err := net.SplitHostPort(h); err == nil {
		return host, port
	}
	return h, ""
}

func hostPort(host, port string) string {
	if port == "" {
		port = "443"
	}
	return strings.ToLower(strings.TrimSuffix(host, ".")) + ":" + port
}

// Result — итог участника. FirstMs < 0 — пакетов не было. Fail — причина провала; Cancelled — закрыт концом
// сессии или комнаты (не провал).
type Result struct {
	Step           string
	Connected      bool
	ConnectMs      float64
	FirstMs        float64
	Packets        int64
	Lost           int64
	JitterMs       float64 // наибольший джиттер входящих аудиотреков (RFC 3550); Packets и Lost — тоже по аудио
	VideoPackets   int64   // видео соседей — отдельно: LiveKit ставит его на паузу, потери VP8 без NACK не про голос
	VideoLost      int64
	VideoBytesIn   int64   // входит и в BytesIn
	RTTMs          float64 // 0 — неизвестен
	BytesIn        int64
	BytesOut       int64
	Seconds        float64
	TracksExpected int
	TracksReceived int
	Reconnects     int
	Fail           string
	Cancelled      bool
}

// InKbps и OutKbps — средний битрейт участника за время соединения.
func (r *Result) InKbps() float64  { return kbps(r.BytesIn, r.Seconds) }
func (r *Result) OutKbps() float64 { return kbps(r.BytesOut, r.Seconds) }

// VideoInKbps — средний входящий битрейт видео соседей.
func (r *Result) VideoInKbps() float64 { return kbps(r.VideoBytesIn, r.Seconds) }

func kbps(bytes int64, s float64) float64 {
	if s <= 0 {
		return 0
	}
	return float64(bytes) * 8 / s / 1000
}

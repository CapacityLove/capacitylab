package media

import (
	"errors"
	"time"
)

// Ошибки подключения, которые стенд различает.
var (
	ErrToken = errors.New("token refused")
	ErrICE   = errors.New("ice failed")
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

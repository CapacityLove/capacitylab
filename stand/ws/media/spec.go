// Package media — клиент комнаты LiveKit для синтетического агента стенда: подключается по токену, публикует Opus и
// отдаёт входящие пакеты.
package media

// Причины провала медиа.
const (
	FailConnect      = "connect"
	FailICE          = "ice"
	FailDisconnected = "disconnected"
)

// Что публикует участник.
const (
	PublishSpeech  = "speech"
	PublishTone    = "tone"
	PublishSilence = "silence"
	PublishNone    = "none"
	VideoCamera    = "camera" // видео 640x360 VP8 из клипа
)

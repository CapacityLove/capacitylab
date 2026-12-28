package summary

import (
	"time"

	"capacitylab.dev/engine/internal/histogram"
)

// Ряды игры (openspec/changes/game-series): у прогона с комнатами снимок хода и timeline сводки несут по секундам
// комнаты и участников в игре, отправленные ходы, принятые сообщения и p95 ответа на ход — общий и по именам ходов.

// GameMovesMax — ходов с именем в рядах игры: имена в порядке первого хода, остальные — только в общем p95.
const GameMovesMax = 8

// gameSec — счёты игры одной секунды: комнаты и участники — наибольшие за секунду.
type gameSec struct {
	rooms, players int64
	sent, messages int64
}

// game — учёт рядов игры в Collector. Под c.mu. hist[0] — все ответы на ходы, hist[k+1] — ход names[k].
type game struct {
	on       bool
	names    []string
	pos      map[string]int
	secs     []gameSec
	sent     int64 // ходов с начала нагрузки
	messages int64
	moveSent []int64
	ringSec  [recentRing]int
	ring     [recentRing][]histogram.Histogram
	blockLen int
	blocks   [][]histogram.Histogram // по ряду — блоки 2^k секунд по времени отправки
}

func (g *game) init() {
	g.pos = map[string]int{}
	for i := range g.ringSec {
		g.ringSec[i] = -1
	}
	g.blockLen = 1
	g.blocks = [][]histogram.Histogram{nil}
}

func (g *game) sec(at time.Duration) *gameSec {
	i := max(int(at/time.Second), 0)
	if i >= len(g.secs) {
		g.secs = append(g.secs, make([]gameSec, i-len(g.secs)+1)...)
	}
	g.on = true
	return &g.secs[i]
}

// move — место хода name в рядах; -1 — без имени или сверх GameMovesMax.
func (g *game) move(name string) int {
	if name == "" {
		return -1
	}
	if k, ok := g.pos[name]; ok {
		return k
	}
	if len(g.names) >= GameMovesMax || len(name) > maxNameLen {
		return -1
	}
	g.pos[name] = len(g.names)
	g.names = append(g.names, name)
	g.moveSent = append(g.moveSent, 0)
	g.blocks = append(g.blocks, nil)
	return len(g.names) - 1
}

// RecordRooms — сейчас (at от начала нагрузки) в игре rooms комнат и players участников.
func (c *Collector) RecordRooms(at time.Duration, rooms, players int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	x := c.g.sec(at)
	x.rooms, x.players = max(x.rooms, rooms), max(x.players, players)
}

// RecordMoveSent — отправлен ход name (с ожидаемым ответом) в момент at.
func (c *Collector) RecordMoveSent(name string, at time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.g.sec(at).sent++
	c.g.sent++
	if k := c.g.move(name); k >= 0 {
		c.g.moveSent[k]++
	}
}

// RecordMessage — сессия комнаты приняла сообщение в момент at.
func (c *Collector) RecordMessage(at time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.g.sec(at).messages++
	c.g.messages++
}

// RecordMoveReply — ответ на ход name, отправленный в момент sent, пришёл через d.
func (c *Collector) RecordMoveReply(name string, sent, d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	g := &c.g
	g.sec(sent)
	us, sec := histogram.Micros(d), max(int(sent/time.Second), 0)
	rows := []int{0}
	if k := g.move(name); k >= 0 {
		rows = append(rows, k+1)
	}
	for sec/g.blockLen >= maxBlocks {
		for k, bl := range g.blocks {
			out := make([]histogram.Histogram, (len(bl)+1)/2)
			for i := range bl {
				out[i/2].Merge(&bl[i])
			}
			g.blocks[k] = out
		}
		g.blockLen *= 2
	}
	b, slot := sec/g.blockLen, sec%recentRing
	if g.ringSec[slot] < sec {
		g.ringSec[slot], g.ring[slot] = sec, make([]histogram.Histogram, GameMovesMax+1)
	}
	for _, k := range rows {
		if b >= len(g.blocks[k]) {
			g.blocks[k] = append(g.blocks[k], make([]histogram.Histogram, b-len(g.blocks[k])+1)...)
		}
		g.blocks[k][b].Record(us)
		if g.ringSec[slot] == sec {
			g.ring[slot][k].Record(us)
		}
	}
}

// LiveGame — ряды игры снимка: комнаты и участники сейчас, ходы и сообщения с начала нагрузки, p95 ответа на
// ход за последние секунды.
type LiveGame struct {
	Rooms      int64          `json:"rooms"`
	Players    int64          `json:"players"`
	MovesSent  int64          `json:"moves_sent"`
	Messages   int64          `json:"messages"`
	ReplyP95Ms float64        `json:"reply_p95_ms"`
	Moves      []LiveGameMove `json:"moves,omitempty"`
}

// LiveGameMove — ход с именем в снимке.
type LiveGameMove struct {
	Name       string  `json:"name"`
	Sent       int64   `json:"sent"`
	ReplyP95Ms float64 `json:"reply_p95_ms"`
}

// Game — ряды игры для снимка (rooms и players дописывает раннер); nil — у прогона без комнат. p95 — по ответам
// на ходы, отправленные в recent секунд до sec.
func (c *Collector) Game(sec, recent int) *LiveGame {
	c.mu.Lock()
	defer c.mu.Unlock()
	g := &c.g
	if !g.on {
		return nil
	}
	window := make([]histogram.Histogram, GameMovesMax+1)
	for slot, at := range g.ringSec {
		if at >= 0 && at >= sec-recent && at < sec {
			for k := range window {
				window[k].Merge(&g.ring[slot][k])
			}
		}
	}
	out := &LiveGame{MovesSent: g.sent, Messages: g.messages, ReplyP95Ms: quantileMs(&window[0], 0.95)}
	for k, name := range g.names {
		out.Moves = append(out.Moves, LiveGameMove{Name: name, Sent: g.moveSent[k], ReplyP95Ms: quantileMs(&window[k+1], 0.95)})
	}
	return out
}

// timeline дописывает ряды игры в точки timeline и возвращает имена ходов; без игры — nil.
func (g *game) timeline(points []TimelinePoint) []string {
	if !g.on || len(points) == 0 {
		return nil
	}
	for i := range points {
		p := &points[i]
		from, to := int(p.TS), int(p.TS+p.Seconds)
		if i == len(points)-1 {
			to = max(to, len(g.secs))
		}
		var rooms, players, sent, messages int64
		for t := from; t < min(to, len(g.secs)); t++ {
			x := &g.secs[t]
			rooms, players = max(rooms, x.rooms), max(players, x.players)
			sent += x.sent
			messages += x.messages
		}
		p.Rooms, p.Players, p.MovesSent, p.Messages = ptr(rooms), ptr(players), ptr(sent), ptr(messages)
		p95 := make([]float64, len(g.blocks))
		for k := range g.blocks {
			var h histogram.Histogram
			for b := from / g.blockLen; b < len(g.blocks[k]) && b*g.blockLen < to; b++ {
				h.Merge(&g.blocks[k][b])
			}
			p95[k] = quantileMs(&h, 0.95)
		}
		p.ReplyP95Ms, p.MoveP95Ms = ptr(p95[0]), p95[1:]
	}
	return append([]string{}, g.names...)
}

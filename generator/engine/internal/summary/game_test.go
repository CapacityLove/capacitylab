package summary

import (
	"fmt"
	"testing"
	"time"
)

// game-series: ряды игры в снимке и timeline — ходы по именам до GameMovesMax, недавний p95, комнаты в точке —
// наибольшие; на первом шаге лестницы уходит только p95 по ходам; прогон без комнат рядов игры не несёт.
func TestGameSeries(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "s", Duration: 20 * time.Second, TargetRPS: 1}}, Steps: []Step{{Name: "ws"}}})
	if c.Game(5, 5) != nil {
		t.Fatal("game without rooms")
	}
	for sec := range 10 {
		at := time.Duration(sec) * time.Second
		c.Record(Request{Step: 0, At: at, Actual: time.Millisecond})
		c.RecordRooms(at, int64(sec%3+1), int64(3*(sec%3+1)))
		ms := 100
		if sec >= 5 {
			ms = 300
		}
		c.RecordMoveSent("kill", at)
		c.RecordMoveReply("kill", at, time.Duration(ms)*time.Millisecond)
		c.RecordMoveSent("", at) // ход без имени — только в общем p95
		c.RecordMoveReply("", at, 10*time.Millisecond)
		c.RecordMessage(at)
	}
	for i := range GameMovesMax + 2 {
		c.RecordMoveSent(fmt.Sprintf("m%d", i), 0)
	}
	g := c.Game(10, 5)
	if g == nil || g.MovesSent != 30 || g.Messages != 10 || len(g.Moves) != GameMovesMax || g.Moves[0].Name != "kill" || g.Moves[0].Sent != 10 {
		t.Fatalf("live game %+v", g)
	}
	if g.Moves[0].ReplyP95Ms < 290 || g.Moves[0].ReplyP95Ms > 310 || g.ReplyP95Ms < 290 {
		t.Fatalf("recent p95 kill %v, all %v", g.Moves[0].ReplyP95Ms, g.ReplyP95Ms)
	}
	s := c.build(nil, 20*time.Second, DefaultScales)
	if s.TimelineSeries == nil || len(s.TimelineSeries.Moves) != GameMovesMax || s.TimelineSeries.Moves[0] != "kill" {
		t.Fatalf("timeline_series %+v", s.TimelineSeries)
	}
	var rooms, sent int64
	for _, p := range s.Timeline {
		rooms = max(rooms, *p.Rooms)
		sent += *p.MovesSent
		if len(p.MoveP95Ms) != GameMovesMax {
			t.Fatalf("move p95 %v", p.MoveP95Ms)
		}
	}
	if rooms != 3 || sent != 30 || *s.Timeline[0].Players != 3 || s.Timeline[0].MoveP95Ms[0] < 99 || s.Timeline[0].MoveP95Ms[0] > 102 {
		t.Fatalf("rooms %d, sent %d, first %+v", rooms, sent, s.Timeline[0])
	}
	next, _ := DefaultScales.ladder()
	s = c.build(nil, 20*time.Second, next)
	if s.TimelineSeries != nil || s.Timeline[0].MoveP95Ms != nil || s.Timeline[0].Rooms == nil || s.Timeline[0].ReplyP95Ms == nil {
		t.Fatalf("no-series step %+v / %+v", s.TimelineSeries, s.Timeline[0])
	}
}

// Ответы старше maxBlocks блоков сливают блоки попарно: p95 точки остаётся по своим секундам.
func TestGameSeriesLongRun(t *testing.T) {
	c := New(Config{Stages: []Stage{{ID: "s", Duration: time.Hour}}, Steps: []Step{{Name: "ws"}}})
	for sec := range 1500 {
		c.RecordMoveReply("kill", time.Duration(sec)*time.Second, 50*time.Millisecond)
	}
	if c.g.blockLen != 4 || len(c.g.blocks[1]) > maxBlocks {
		t.Fatalf("block %d, blocks %d", c.g.blockLen, len(c.g.blocks[1]))
	}
}

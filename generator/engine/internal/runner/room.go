package runner

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/summary"
)

// errRoomCancelled — причина отмены контекста комнаты: провал другого участника, а не остановка прогона.
var errRoomCancelled = errors.New("room cancelled")

// roomWait — сколько участник ждёт выход шага другого места (load-rooms).
const roomWait = 60 * time.Second

// room — общее состояние одной комнаты: выходы шагов одного места, барьеры и отмена по первому провалу.
type room struct {
	id     string
	ctx    context.Context
	cancel context.CancelCauseFunc

	mu       sync.Mutex
	outputs  map[string]*jsonv.Object
	ready    map[string]chan struct{}
	barriers map[string]*barrier
	expected map[string]int
	// waitedOut — участник не дождался выхода другого места ($room.steps): провал room_wait.
	waitedOut atomic.Int64
	// live — комната поиска комнат (roomsearch.go): прогрев и живой учёт ответов; nil — обычная комната.
	live *liveRoom
	// col и start — ряды игры (game-series): ходы, сообщения и ответы сессий комнаты; nil — без учёта.
	col   *summary.Collector
	start time.Time
}

type barrier struct {
	left int
	done chan struct{}
}

func newRoom(parent context.Context, id string, expected map[string]int) *room {
	ctx, cancel := context.WithCancelCause(parent)
	return &room{id: id, ctx: ctx, cancel: cancel, outputs: map[string]*jsonv.Object{},
		ready: map[string]chan struct{}{}, barriers: map[string]*barrier{}, expected: expected}
}

func (r *room) readyLocked(step string) chan struct{} {
	ch, ok := r.ready[step]
	if !ok {
		ch = make(chan struct{})
		r.ready[step] = ch
	}
	return ch
}

func (r *room) publish(step string, outputs *jsonv.Object) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, done := r.outputs[step]; done {
		return
	}
	r.outputs[step] = outputs
	close(r.readyLocked(step))
}

func (r *room) output(ctx context.Context, step, name string) (any, bool) {
	r.mu.Lock()
	ch := r.readyLocked(step)
	r.mu.Unlock()
	t := time.NewTimer(roomWait)
	defer t.Stop()
	select {
	case <-ch:
	case <-ctx.Done():
		return nil, false
	case <-t.C:
		r.waitedOut.Add(1)
		return nil, false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.outputs[step].Get(name)
}

// arrive — место дошло до барьера name; канал закроется, когда дойдут все места, чей маршрут его содержит.
func (r *room) arrive(name string) <-chan struct{} {
	r.mu.Lock()
	defer r.mu.Unlock()
	b, ok := r.barriers[name]
	if !ok {
		b = &barrier{left: max(r.expected[name], 1), done: make(chan struct{})}
		r.barriers[name] = b
	}
	b.left--
	if b.left == 0 {
		close(b.done)
		if r.live != nil {
			r.live.startWarm()
		}
	}
	return b.done
}

// member — вид комнаты для одного места (workflow.Room).
type member struct {
	*room
	seat int
}

func (m member) ID() string { return m.id }
func (m member) Seat() int  { return m.seat }
func (m member) Output(ctx context.Context, step, name string) (any, bool) {
	return m.output(ctx, step, name)
}
func (m member) Publish(step string, outputs *jsonv.Object) { m.publish(step, outputs) }
func (m member) Barrier(name string) <-chan struct{}        { return m.arrive(name) }

// session.Observer: живой учёт сессий места для поиска комнат; у обычной комнаты — ничего.
func (m member) Opened() {
	if m.live != nil {
		m.live.opened()
	}
}
func (m member) Reply(name string, sent time.Time, d time.Duration) {
	if m.live != nil {
		m.live.reply(sent, d)
	}
	if m.col != nil {
		m.col.RecordMoveReply(name, sent.Sub(m.start), d)
	}
}
func (m member) Sent(name string, _ time.Time) {
	if m.col != nil {
		m.col.RecordMoveSent(name, time.Since(m.start))
	}
}
func (m member) Received() {
	if m.col != nil {
		m.col.RecordMessage(time.Since(m.start))
	}
}
func (m member) Abandoned(time.Time) {}
func (m member) Unanswered(sent time.Time) {
	if m.live != nil {
		m.live.unanswered(sent)
	}
}

// roomID — UUID комнаты ($room.id) из соли трасс прогона, сценария и номера итерации: свой у каждой комнаты.
func roomID(salt, scenario string, num int64) string {
	b := sha256.Sum256([]byte(salt + ":room:" + scenario + ":" + strconv.FormatInt(num, 10)))
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	h := hex.EncodeToString(b[:16])
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

// roomCancelled — ctx отменён комнатой, а не прогоном.
func roomCancelled(ctx context.Context) bool {
	return ctx.Err() != nil && errors.Is(context.Cause(ctx), errRoomCancelled)
}

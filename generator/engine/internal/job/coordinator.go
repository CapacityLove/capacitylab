package job

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"capacitylab.dev/engine/internal/summary"
)

type wireCommand struct {
	Type           string                    `json:"type"`
	ServerMs       int64                     `json:"server_ms"`
	T0Ms           int64                     `json:"t0_ms"`
	DeadlineMs     int64                     `json:"deadline_ms"`
	SetupOutputs   map[string]map[string]any `json:"setup_outputs"`
	BudgetMs       int64                     `json:"budget_ms"`
	StageID        string                    `json:"stage_id"`
	Index          int                       `json:"index"`
	TotalRateMilli int64                     `json:"total_rate_milli"`
	EffectiveAtMs  int64                     `json:"effective_at_ms"`
	CancelStreams  bool                      `json:"cancel_streams"`
	Last           bool                      `json:"last"`
	End            string                    `json:"end"`
	Leads          bool                      `json:"leads"`
	K              int                       `json:"k"`
	Parts          []json.RawMessage         `json:"parts"`
}

type bucketOut struct {
	K                  int              `json:"k"`
	StageID            string           `json:"stage_id"`
	Sent               int64            `json:"sent"`
	Failed             int64            `json:"failed"`
	InFlightAvg        float64          `json:"in_flight_avg,omitempty"`
	DispatchDelayP99Ms float64          `json:"dispatch_delay_p99_ms,omitempty"`
	LatencyHist        *summary.Hist    `json:"latency_hist,omitempty"`
	Ops                []bucketOp       `json:"ops,omitempty"`
	MediaFailed        map[string]int64 `json:"media_failed,omitempty"`
	Evidence           json.RawMessage  `json:"evidence,omitempty"`
}

type bucketOp struct {
	I         int              `json:"i"`
	Operation string           `json:"operation"`
	Sent      int64            `json:"sent"`
	Failed    int64            `json:"failed"`
	Reasons   map[string]int64 `json:"reasons,omitempty"`
}

type bucketFrame struct {
	Schema    string      `json:"schema"`
	Part      int         `json:"part"`
	Seq       int         `json:"seq"`
	Watermark int         `json:"watermark"`
	Buckets   []bucketOut `json:"buckets"`
	Health    Health      `json:"health"`
	// Stages, Order и Judged — от ведущей части: закрытые ступени с вердиктом, решение и последняя полученная секунда
	// замеров (координатор её больше не повторяет).
	Stages []LiveStage `json:"stages,omitempty"`
	Order  *StageOrder `json:"order,omitempty"`
	Judged *int        `json:"judged,omitempty"`
}

const (
	// framesKept — столько последних секунд переживают обрыв.
	framesKept = 15
	// exchangeTimeout — срок одного запроса к координатору: он считает часть потерянной после 10 с молчания, и один
	// зависший запрос не должен столько длиться.
	exchangeTimeout = 3 * time.Second
	// pollEvery — пауза опроса, пока часть ждёт команду, и повтора после неудачного обмена. Команда ступени, чей ответ
	// потерян, доходит с повтором раньше своего срока (COMMAND_LEAD_MS координатора).
	pollEvery = 200 * time.Millisecond
)

// coordTransport — обмен части с координатором по HTTP: команды приходят в ответах и встают в одну очередь. Обмен не
// удался — неотправленное повторяется по порядку (повтор координатору безвреден), а потерянные команды он отдаёт заново.
// Методы зовёт одна горутина.
type coordTransport struct {
	client *Client
	part   int
	url    string
	in     []wireCommand
	out    []outgoing // непринятые кадры и вопрос, на который ещё нет команды
	seq    int
	quiet  time.Duration // сколько молчания координатора терпит часть
	again  bool          // команды могли пропасть вместе с ответом: координатор отдаст невыполненные заново
	failed error         // последний запрос не прошёл
	heard  time.Time     // координатор последний раз ответил
}

// outgoing — кадр секунды (принят — убран) или вопрос (question: принятый ждёт команды в ответ, Answered).
type outgoing struct {
	body     any
	question bool
	sent     bool
	at       time.Time // последняя отправка
}

func newCoordTransport(c *Client, part int) *coordTransport {
	return &coordTransport{client: c, part: part, url: strings.TrimSuffix(c.Config.ResultURL, "/result") + "/bucket",
		quiet: cmp.Or(c.silence, submitWait), heard: time.Now()}
}

// Next — следующая команда из уже полученных.
func (t *coordTransport) Next() (wireCommand, bool) {
	if len(t.in) == 0 {
		return wireCommand{}, false
	}
	cmd := t.in[0]
	t.in = t.in[1:]
	return cmd, true
}

// Unread возвращает команду в начало очереди.
func (t *coordTransport) Unread(cmd wireCommand) { t.in = slices.Insert(t.in, 0, cmd) }

// Has — ждёт ли в очереди такая команда.
func (t *coordTransport) Has(kind string) bool {
	return slices.ContainsFunc(t.in, func(cmd wireCommand) bool { return cmd.Type == kind })
}

// Ask шлёт сообщение, на которое координатор ответит командой; до Answered оно переживает обрыв. Вопрос один.
func (t *coordTransport) Ask(ctx context.Context, body any) error {
	t.Answered()
	t.out = append(t.out, outgoing{body: body, question: true})
	return t.Flush(ctx)
}

func (t *coordTransport) Answered() {
	t.out = slices.DeleteFunc(t.out, func(o outgoing) bool { return o.question })
}

// AskedAt — когда вопрос отправлен в последний раз.
func (t *coordTransport) AskedAt() time.Time {
	for _, o := range t.out {
		if o.question {
			return o.at
		}
	}
	return time.Time{}
}

// Deliver сообщает последнее слово части, повторяя, пока координатор не примет или не выйдет срок молчания.
func (t *coordTransport) Deliver(ctx context.Context, body any) error {
	t.out = []outgoing{{body: body}}
	for until := time.Now().Add(t.quiet); ; {
		t.again = false // команды уже не нужны
		err := t.Flush(ctx)
		if err == nil || time.Now().After(until) || t.client.Sleep(ctx, pollEvery) != nil {
			return err
		}
	}
}

// Frame ставит кадр в очередь: он уйдёт с Flush, а непринятый переживёт обрыв.
func (t *coordTransport) Frame(frame bucketFrame) {
	t.seq++
	frame.Schema, frame.Part, frame.Seq = "capacitylab.bucket/1", t.part, t.seq
	t.out = append(t.out, outgoing{body: frame})
	if len(t.out) > framesKept {
		if i := slices.IndexFunc(t.out, func(o outgoing) bool { return !o.question }); i >= 0 {
			t.out = slices.Delete(t.out, i, i+1)
		}
	}
}

// Flush отправляет по порядку всё, что ещё не принято; после обрыва — и просьбу повторить команды.
func (t *coordTransport) Flush(ctx context.Context) error {
	for {
		i := slices.IndexFunc(t.out, func(o outgoing) bool { return !o.sent })
		if i < 0 {
			break
		}
		t.out[i].at = t.client.Now()
		if err := t.post(ctx, t.out[i].body); err != nil {
			return err
		}
		if t.out[i].question {
			t.out[i].sent = true
		} else {
			t.out = slices.Delete(t.out, i, i+1)
		}
	}
	if !t.again {
		return nil
	}
	if err := t.post(ctx, map[string]any{"type": "poll", "again": true}); err != nil {
		return err
	}
	t.again = false
	return nil
}

// Poll спрашивает команды.
func (t *coordTransport) Poll(ctx context.Context) error {
	if err := t.Flush(ctx); err != nil {
		return err
	}
	return t.post(ctx, map[string]any{"type": "poll"})
}

// post — одно сообщение; команды из ответа встают в очередь. С потерянным ответом потеряны и они: дошло ли сообщение,
// неизвестно, и вопрос уходит ещё раз.
func (t *coordTransport) post(ctx context.Context, body any) error {
	commands, err := t.exchange(ctx, body)
	if t.failed = err; err != nil {
		t.again = true
		for i := range t.out {
			t.out[i].sent = false
		}
		return err
	}
	t.in, t.heard = append(t.in, commands...), time.Now()
	return nil
}

func (t *coordTransport) exchange(ctx context.Context, body any) ([]wireCommand, error) {
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	header := http.Header{"Content-Type": {"application/json"}}
	status, data, err := t.client.do(ctx, http.MethodPost, t.url, exchangeTimeout, raw, header)
	if err != nil {
		return nil, err
	}
	if status >= 300 {
		return nil, fmt.Errorf("coordinator HTTP %d", status)
	}
	var commands []wireCommand
	return commands, json.Unmarshal(data, &commands)
}

// Recv ждёт команду: сначала из уже полученных, затем опросом.
func (t *coordTransport) Recv(ctx context.Context, timeout time.Duration) (wireCommand, error) {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		if cmd, ok := t.Next(); ok {
			return cmd, nil
		}
		_ = t.Poll(ctx)
		if cmd, ok := t.Next(); ok {
			return cmd, nil
		}
		select {
		case <-time.After(pollEvery):
		case <-timer.C:
			return wireCommand{}, errors.Join(context.DeadlineExceeded, t.failed)
		case <-ctx.Done():
			return wireCommand{}, ctx.Err()
		}
	}
}

// grown — на сколько выросли накопленные счётчики.
func grown(before, now map[string]int64) map[string]int64 {
	diffs := map[string]int64{}
	for key, n := range now {
		if diff := n - before[key]; diff > 0 {
			diffs[key] = diff
		}
	}
	return diffs
}

// frameOf — кадр bucket/1 за секунду снимка: счётчики — разница с прошлым снимком (у первого — с нулевым).
func frameOf(prev, snap *Snapshot) bucketFrame {
	prevOps := map[string]summary.LiveOperation{}
	for _, op := range prev.Operations {
		prevOps[op.Operation] = op
	}
	ops := make([]bucketOp, 0, len(snap.Operations))
	for i, op := range snap.Operations {
		before := prevOps[op.Operation]
		ops = append(ops, bucketOp{I: i, Operation: op.Operation, Sent: max(op.Sent-before.Sent, 0),
			Failed: max(op.Failed-before.Failed, 0), Reasons: summary.CapReasons(grown(before.Reasons, op.Reasons))})
	}
	second := cmp.Or(snap.Second, &Second{})
	health := *cmp.Or(second.Health, &Health{})
	k := snap.ElapsedS - 1
	sent := max(snap.Sent-prev.Sent, 0)
	return bucketFrame{Watermark: k, Health: health, Buckets: []bucketOut{{
		K: k, StageID: cmp.Or(second.StageID, "default"), Sent: sent, Failed: max(snap.Failed-prev.Failed, 0),
		InFlightAvg: float64(snap.InFlight), LatencyHist: second.LatencyHist, DispatchDelayP99Ms: second.DispatchDelayP99Ms,
		Ops: ops, MediaFailed: grown(prev.MediaFailed, snap.MediaFailed), Evidence: second.Evidence,
	}}}
}

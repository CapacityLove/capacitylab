// Package job — разговор движка с Worker в облаке (design.md, «Граница движка»): забрать задание по токену
// прогона, держать предел MAX_SECONDS и отправить сводку с кодом исхода. Часть прогона из нескольких машин
// (задание с coordinator: true) ведёт RunCoordinator (coordinator.go). Повторяет контракт src/api/generator.ts:
// 410 на задании — выход без нагрузки.
// Пока идёт нагрузка, раз в секунду уходит последний снимок (PUT /progress); ответ с командой stop
// останавливает нагрузку, и движок досылает сводку того, что успел.
package job

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Config — окружение машины. RUN_TOKEN не печатается и не попадает в ошибки.
type Config struct {
	JobURL    string
	ResultURL string
	// ProgressURL — канал снимков; пусто — снимки не шлются (старый Worker или прогон без канала).
	ProgressURL string
	RunToken    string
	MaxSeconds  int
}

// FromEnv читает окружение машины (getenv — os.Getenv или подмена в тесте).
func FromEnv(getenv func(string) string) (Config, error) {
	c := Config{JobURL: getenv("JOB_URL"), ResultURL: getenv("RESULT_URL"), RunToken: getenv("RUN_TOKEN")}
	for name, v := range map[string]string{"JOB_URL": c.JobURL, "RESULT_URL": c.ResultURL, "RUN_TOKEN": c.RunToken} {
		if v == "" {
			return Config{}, fmt.Errorf("%s is not set", name)
		}
	}
	n, err := strconv.Atoi(getenv("MAX_SECONDS"))
	if err != nil || n <= 0 {
		return Config{}, errors.New("MAX_SECONDS must be a positive integer")
	}
	c.MaxSeconds = n
	c.ProgressURL = progressURL(getenv("PROGRESS_URL"), c.ResultURL)
	return c, nil
}

// progressURL — адрес снимков: PROGRESS_URL или соседний с RESULT_URL `…/progress` (Worker их не передаёт
// отдельно: оба — пути одного прогона).
func progressURL(explicit, result string) string {
	if explicit != "" {
		return explicit
	}
	if base, ok := strings.CutSuffix(result, "/result"); ok {
		return base + "/progress"
	}
	return ""
}

// Deadline — жёсткий предел жизни прогона от момента старта.
func (c Config) Deadline(start time.Time) time.Time {
	return start.Add(time.Duration(c.MaxSeconds) * time.Second)
}

var (
	// ErrNotGranted — задание не выдано (410 и прочие отказы): нагрузки не будет.
	ErrNotGranted = errors.New("job not granted, no load")
)

const (
	// JobMaxBytes — предел тела задания (план с данными и секретами).
	JobMaxBytes = 32 << 20
	// GoWait — сколько часть ждёт общего старта от RunCoordinator по часам.
	GoWait = 180 * time.Second
	// Попытки и паузы как у curl в entrypoint.sh.
	retries     = 3
	retryDelay  = 2 * time.Second
	callTimeout = 20 * time.Second
	// progressTimeout — снимок хода короткий: ответ не пришёл за 3 с — следующий через секунду.
	progressTimeout = 3 * time.Second
	// ProgressEvery — как часто уходит снимок.
	ProgressEvery = time.Second
	// errorMaxChars — столько символов причины принимает Worker (GENERATOR_ERROR_MAX_CHARS).
	errorMaxChars = 300
)

// Client — HTTP-клиент к Worker. Now и Sleep подменяются в тестах, чтобы не ждать по-настоящему.
type Client struct {
	silence time.Duration // сколько после drained ждать молчащий координатор; 0 — submitWait, короче — в тестах
	Config  Config
	HTTP    *http.Client
	Now     func() time.Time
	Sleep   func(context.Context, time.Duration) error
	// ProgressEvery — период снимков; тесты укорачивают.
	ProgressEvery time.Duration
}

func New(c Config) *Client {
	return &Client{Config: c, HTTP: &http.Client{Transport: serviceTransport()}, Now: time.Now, Sleep: sleep, ProgressEvery: ProgressEvery}
}

// serviceTransport — соединение с сервисом. По HTTP/2 запрос по сроку обрывается, а соединение остаётся: замолчавшее
// без разрыва забирало бы и все повторы. Пинг находит такое за 2–4 с, и следующий запрос открывает новое.
func serviceTransport() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.HTTP2 = &http.HTTP2Config{SendPingTimeout: 2 * time.Second, PingTimeout: 2 * time.Second}
	return t
}

func sleep(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// temporary — стоит ли повторить: обрыв или 5xx.
func temporary(status int, err error) bool { return err != nil || status >= 500 }

func (c *Client) do(ctx context.Context, method, url string, timeout time.Duration, body []byte, header http.Header) (int, []byte, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, url, bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	for k, v := range header {
		req.Header[k] = v
	}
	req.Header.Set("Authorization", "Bearer "+c.Config.RunToken)
	res, err := c.HTTP.Do(req)
	if err != nil {
		// Ошибка net/http содержит адрес, но не заголовки: токен в неё не попадает.
		return 0, nil, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, JobMaxBytes+1))
	if err == nil && len(data) > JobMaxBytes {
		err = errors.New("response too large")
	}
	return res.StatusCode, data, err
}

// Claim забирает задание ({ run_id, spec, secrets }) один раз. Отказ Worker (4xx) не повторяется и даёт
// ErrNotGranted; временные сбои — до трёх раз. Если первый 200 потерялся в сети, повтор получит 410:
// задание уже выдано, машина уходит без нагрузки, цель не тронута, а Worker закроет прогон по таймауту.
// Неверный адрес, DNS и прочие сетевые ошибки после повторов — поломка, а не отказ: ошибка с причиной.
func (c *Client) Claim(ctx context.Context) ([]byte, error) {
	for attempt := 0; ; attempt++ {
		status, body, err := c.do(ctx, http.MethodGet, c.Config.JobURL, callTimeout, nil, nil)
		if err == nil && status >= 200 && status < 300 {
			return body, nil
		}
		if err == nil && status < 500 {
			return nil, fmt.Errorf("%w: HTTP %d", ErrNotGranted, status)
		}
		if attempt == retries || ctx.Err() != nil {
			if err != nil {
				return nil, fmt.Errorf("job claim failed: %w", err)
			}
			return nil, fmt.Errorf("job claim failed: HTTP %d", status)
		}
		if err := c.Sleep(ctx, retryDelay); err != nil {
			return nil, fmt.Errorf("job claim failed: %w", err)
		}
	}
}

// Outcome — исход прогона, каким его видит Worker.
type Outcome int

const (
	// Completed — план выполнен до конца.
	Completed Outcome = iota
	// SelfStop — движок остановился сам: target_stop или стоп-условие клиента (причина — в сводке).
	SelfStop
	// Aborted — поломка движка: Worker считает прогон оборванным.
	Aborted
	// Stopped — остановлен командой stop: сводка того, что успели, код 0 (Worker сам знает, что просил стоп).
	Stopped
)

// SelfStopCode — код самоостановки, который Worker узнаёт вместе с target_stop или stop в сводке
// (SELF_STOP_EXIT_CODE в src/runs.ts).
const SelfStopCode = 99

// ResultCode — значение заголовка x-capacitylab-exit-code.
func (o Outcome) ResultCode() int {
	switch o {
	case SelfStop:
		return SelfStopCode
	case Aborted:
		return 1
	}
	return 0
}

// Process exit codes движка: машина одного прогона, Fly смотрит только на «0 или нет».
const (
	ExitOK     = 0 // сводка принята или нагрузки не было по решению Worker
	ExitFailed = 1 // сводку доставить не удалось или окружение неверно
)

var unsafeReason = regexp.MustCompile(`[^A-Za-z0-9 :._,()/=-]`)

// SafeReason — причина в том виде, в каком её сохраняет Worker: только безопасные символы, до 300 знаков.
func SafeReason(s string) string {
	s = unsafeReason.ReplaceAllString(s, "")
	if len(s) > errorMaxChars {
		s = s[:errorMaxChars]
	}
	return s
}

// SendSummary отправляет сводку summary/2 с исходом. Временные сбои повторяются до трёх раз.
func (c *Client) SendSummary(ctx context.Context, summary []byte, o Outcome, reason string) error {
	h := http.Header{}
	h.Set("Content-Type", "application/json")
	h.Set("X-Capacitylab-Exit-Code", strconv.Itoa(o.ResultCode()))
	if r := SafeReason(reason); r != "" {
		h.Set("X-Capacitylab-Error", r)
	}
	for attempt := 0; ; attempt++ {
		status, _, err := c.do(ctx, http.MethodPut, c.Config.ResultURL, callTimeout, summary, h)
		if err == nil && status >= 200 && status < 300 {
			return nil
		}
		// 409 result_not_expected на повторе: прежняя попытка дошла и прогон уже закрыт, потерялся лишь ответ.
		if err == nil && status == http.StatusConflict && attempt > 0 {
			return nil
		}
		if !temporary(status, err) || attempt == retries || ctx.Err() != nil {
			if err != nil {
				return fmt.Errorf("summary not delivered: %w", err)
			}
			return fmt.Errorf("summary not delivered: HTTP %d", status)
		}
		if c.Sleep(ctx, retryDelay) != nil {
			return errors.New("summary not delivered: cancelled")
		}
	}
}

// Load — исполнение плана: получает задание и контекст со сроком MAX_SECONDS, возвращает сводку и исход.
// По истечении срока или по ctl.Stop Load обязан остановиться и вернуть то, что успел измерить.
type Load func(ctx context.Context, job []byte, ctl Control) (summary []byte, o Outcome, reason string)

// Control — связь нагрузки с Worker во время прогона.
type Control struct {
	// Stop закрывается, когда Worker прислал команду stop (или уже не ждёт прогон).
	Stop <-chan struct{}
	// Publish получает снимок каждой секунды; Client отправляет последний раз в ProgressEvery.
	Publish func(Snapshot)
	// Координированный режим: setup/teardown выполняются отдельными вызовами load по командам координатора.
	SetupOnly    bool
	TeardownOnly bool
	SkipSetup    bool
	SkipTeardown bool
	SetupOutputs map[string]map[string]any
	OnSetup      func(outputs map[string]map[string]any, summary []byte, ok bool)
	// Coordinated — часть прогона под RunCoordinator: границы ступеней приходят командами (CoordCommands), одни у всех
	// частей. Leads — эта часть судит ступени по замерам всех частей и отдаёт решения координатору (Order).
	Coordinated   bool
	Leads         bool
	CoordCommands <-chan CoordCommand
	Order         func(StageOrder)
}

// CoordCommand — переведённая в локальное время команда координатора для исполнения во время нагрузки.
type CoordCommand struct {
	Type           string // "stage" | "cut_stage" | "evidence"
	StageID        string
	Index          int
	TotalRateMilli int64
	EffectiveAt    time.Time
	CancelStreams  bool
	Last           bool
	End            string
	K              int               // evidence: секунда от начала нагрузки
	Evidence       []json.RawMessage // evidence: замеры всех частей за неё
}

// StageOrder — решение ведущей части: закрыть ступень Cut (Last — на ней нагрузка кончается) и начать Next. Момент
// назначает координатор, один для всех частей.
type StageOrder struct {
	Cut           string      `json:"cut,omitempty"`
	End           string      `json:"end,omitempty"`
	CancelStreams bool        `json:"cancel_streams,omitempty"`
	Last          bool        `json:"last,omitempty"`
	Next          *StageStart `json:"next,omitempty"`
}

// StageStart — следующая ступень поиска и её частота.
type StageStart struct {
	Index     int   `json:"index"`
	RateMilli int64 `json:"rate_milli"`
}

// progress — снимки и команды: раз в ProgressEvery последний снимок уходит на ProgressURL. Ответ
// {"command":"stop"} или 409 (прогон уже не идёт) закрывают stop; прочие сбои не мешают нагрузке.
func (c *Client) progress(done <-chan struct{}, latest *atomic.Pointer[[]byte], stop func(), logf func(string)) {
	every := c.ProgressEvery
	if every <= 0 {
		every = ProgressEvery
	}
	tk := time.NewTicker(every)
	defer tk.Stop()
	h := http.Header{}
	h.Set("Content-Type", "application/json")
	// Снимок в полёте обрывается с концом нагрузки: сводка не ждёт ответа на него.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		<-done
		cancel()
	}()
	rejected := 0 // последний отказ 4xx, о котором уже написали
	for {
		select {
		case <-done:
			return
		case <-tk.C:
		}
		snap := latest.Load()
		if snap == nil {
			continue
		}
		status, body, err := c.do(ctx, http.MethodPut, c.Config.ProgressURL, progressTimeout, *snap, h)
		switch {
		case err != nil || status >= 500:
			continue
		case status == http.StatusConflict:
			logf("engine: run is no longer in progress, stopping")
			stop()
			return
		case status >= 400 && status < 500:
			// Отказ снимку (413 — больше предела Worker, 400 — не тот вид): без ответа нет и команды stop. Пишем раз на
			// код и шлём дальше: следующий снимок может пройти, а без stop прогон закроет срок или запасной путь Worker.
			if status != rejected {
				rejected = status
				logf(fmt.Sprintf("engine: progress snapshot rejected with HTTP %d (%d bytes): no stop command until one is accepted", status, len(*snap)))
			}
		case status >= 200 && status < 300:
			rejected = 0
			var answer struct {
				Command string `json:"command"`
			}
			if json.Unmarshal(body, &answer) == nil && answer.Command == "stop" {
				logf("engine: stop command")
				stop()
				return
			}
		}
	}
}

// Run — весь облачный прогон: задание, общий старт, нагрузка под сроком MAX_SECONDS, сводка. Возвращает код
// выхода процесса; logf получает строки для лога машины (токена в них нет).
func (c *Client) Run(ctx context.Context, load Load, logf func(string)) int {
	job, err := c.Claim(ctx)
	if err != nil {
		logf(err.Error())
		if errors.Is(err, ErrNotGranted) {
			return ExitOK
		}
		return ExitFailed
	}
	var meta struct {
		Coordinator bool `json:"coordinator"`
		Part        int  `json:"part"`
	}
	_ = json.Unmarshal(job, &meta)
	if meta.Coordinator {
		return c.runCoordinated(ctx, job, meta.Part, load, logf)
	}
	runCtx, cancel := context.WithTimeout(ctx, time.Duration(c.Config.MaxSeconds)*time.Second)
	stopCh := make(chan struct{})
	var stopOnce sync.Once
	var latest atomic.Pointer[[]byte]
	done := make(chan struct{})
	var bg sync.WaitGroup
	if c.Config.ProgressURL != "" {
		bg.Add(1)
		go func() {
			defer bg.Done()
			c.progress(done, &latest, func() { stopOnce.Do(func() { close(stopCh) }) }, logf)
		}()
	}
	summary, o, reason := load(runCtx, job, Control{Stop: stopCh, Publish: func(s Snapshot) {
		if b, err := s.Line(); err == nil {
			latest.Store(&b)
		}
	}})
	close(done)
	bg.Wait()
	cancel()
	// Сводка уходит под родительским контекстом: истёкший срок нагрузки не мешает её доставить.
	if err := c.SendSummary(ctx, summary, o, reason); err != nil {
		logf(err.Error())
		return ExitFailed
	}
	return ExitOK
}

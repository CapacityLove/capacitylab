// Package plan — план нагрузки `capacitylab.load-plan/1` (shared/load-plan.ts) в типах Go.
// Программа workflow — та, что выдаёт компилятор (cli/contracts/workflow-program.ts); значения
// выражений, тела и строки данных остаются jsonv.Raw с порядком ключей.
package plan

import (
	"bytes"
	"encoding/json"
	"fmt"

	"capacitylab.dev/engine/internal/jsonv"
)

// Schema — версия формата плана.
const Schema = "capacitylab.load-plan/1"

// Plan — план нагрузки.
type Plan struct {
	Schema                 string                 `json:"schema"`
	CompilerVersion        string                 `json:"compilerVersion"`
	LoadPlanDigest         string                 `json:"loadPlanDigest"`
	Title                  string                 `json:"title"` // имя сценария: читает сервис
	Targets                map[string]string      `json:"targets"`
	Operations             []Operation            `json:"operations"`
	Data                   map[string][]jsonv.Raw `json:"data"`
	Files                  map[string]File        `json:"files"`
	InputSecretEnvironment map[string]string      `json:"inputSecretEnvironment"`
	RequiredSecretEnv      []string               `json:"requiredSecretEnv"`
	Secrets                []Secret               `json:"secrets"`
	Correlation            Correlation            `json:"correlation"`
	Setup                  *RoleWorkflow          `json:"setup"`
	Teardown               *RoleWorkflow          `json:"teardown"`
	Workflows              []Workflow             `json:"workflows"`
	InsecureSkipTLSVerify  bool                   `json:"insecureSkipTLSVerify"`
	// ExecutionSegment и ExecutionSegmentSequence — доля этой части прогона («0:1/3» и
	// «0,1/3,2/3,1»); пусто — весь план.
	ExecutionSegment         string `json:"executionSegment"`
	ExecutionSegmentSequence string `json:"executionSegmentSequence"`
	// StopConditions — условия остановки по SLO как есть (их разбирает internal/summary).
	StopConditions json.RawMessage `json:"stopConditions"`
	// AdaptiveHold — ступень нужной длины: полки закрываются по вердикту, не раньше MinSeconds; nil — по расписанию.
	AdaptiveHold *AdaptiveHold `json:"adaptiveHold"`
	// Search — поиск ёмкости (internal/search); nil — фазы по расписанию.
	Search *Search `json:"search"`
	// Telemetry — живой экспорт OTLP клиенту (internal/telemetry); nil — экспорта нет.
	Telemetry *Telemetry `json:"telemetry"`
}

// File — binary data файла LOAD/ в плане (base64). Голосовые клипы — audio/ogg.
type File struct {
	Format      string `json:"format"`
	Filename    string `json:"filename"`
	ContentType string `json:"contentType"`
	Content     string `json:"content"`
}

// Telemetry — приёмник OTLP/HTTP: базовый адрес и заголовки из слотов секретов; доли трасс для экспорта span и для
// флага sampled в traceparent.
type Telemetry struct {
	OTLP struct {
		Endpoint string `json:"endpoint"`
		Headers  []struct {
			Name string `json:"name"`
			Env  string `json:"env"`
		} `json:"headers"`
	} `json:"otlp"`
	Traces struct {
		ExportRatio      float64 `json:"exportRatio"`
		PropagateSampled float64 `json:"propagateSampled"`
	} `json:"traces"`
}

// Search — поиск ёмкости: частоты в тысячных it/s и точность границы (доля, 0,1 — 10%). hold.min — AdaptiveHold,
// hold.max — длительность единственной полки каждого нагрузочного workflow, а её частота — доля workflow в смеси.
type Search struct {
	FromMilli int64   `json:"fromMilli"`
	ToMilli   int64   `json:"toMilli"`
	Precision float64 `json:"precision"`
	// Unit — "rooms": уровень — комнат в игре одновременно (room-search), From/To — целые комнаты × 1000; "" — частота.
	Unit string `json:"unit"`
	// Units — как сценарий называет одну комнату и несколько (`x-capacitylab-load.units` workflow: game/games); nil —
	// room/rooms. Движок только переносит их в сводку и живой ход.
	Units *UnitNames `json:"units,omitempty"`
	// RoomStartEveryMs — темп старта комнат поиска комнат, ms (не меньше 1000); 0 — раз в секунду.
	RoomStartEveryMs int64 `json:"roomStartEveryMs,omitempty"`
}

// UnitNames — название единицы поиска комнат: одна и несколько.
type UnitNames struct {
	One  string `json:"one"`
	Many string `json:"many"`
}

// AdaptiveHold — `hold.min` ступени нужной длины; `hold.max` — длительность полки в фазах.
type AdaptiveHold struct {
	MinSeconds int64 `json:"minSeconds"`
}

// Correlation — заголовки корреляции.
type Correlation struct {
	Profile         string `json:"profile"`
	TraceContext    string `json:"traceContext"`
	LoadRunIDHeader string `json:"loadRunIdHeader"`
}

// Operation — HTTP-операция цели.
type Operation struct {
	ID               string     `json:"id"`
	DeploymentID     string     `json:"deploymentId"`
	Name             string     `json:"name"`      // подпись в отчёте: читает сервис
	Websocket        bool       `json:"websocket"` // признак рукопожатия: читает допуск
	Method           string     `json:"method"`
	Path             string     `json:"path"`
	Headers          jsonv.Raw  `json:"headers"`
	Body             *Body      `json:"body"`
	ExpectedStatuses []int      `json:"expectedStatuses"`
	ResponseChecks   []Check    `json:"responseChecks"`
	BusinessRefusals *[]Refusal `json:"businessRefusals"`
	MaxResponseBytes int        `json:"maxResponseBytes"`
}

// Body — тело операции: json, text, urlencoded или multipart.
type Body struct {
	Kind  string    `json:"kind"`
	Value jsonv.Raw `json:"value"`
}

// Check — проверка ответа.
type Check struct {
	Kind     string    `json:"kind"`
	Expected jsonv.Raw `json:"expected"`
	Pointer  string    `json:"pointer"`
}

// Refusal — объявленный бизнес-отказ.
type Refusal struct {
	ID       string `json:"id"`
	Statuses []int  `json:"statuses"`
	Match    *Check `json:"match"`
}

// Secret — куда операция кладёт секрет.
type Secret struct {
	OperationID string `json:"operationId"`
	Name        string `json:"name"`
	Env         string `json:"env"`
	Placement   struct {
		Kind    string `json:"kind"`
		Pointer string `json:"pointer"`
		Name    string `json:"name"`
		Prefix  string `json:"prefix"`
	} `json:"placement"`
}

// Phase — отрезок расписания: частота линейно от StartRateMilli до RateMilli (тысячные итерации в секунду).
type Phase struct {
	ID                 string `json:"id"`
	StartsAfterSeconds int64  `json:"startsAfterSeconds"`
	DurationSeconds    int64  `json:"durationSeconds"`
	StartRateMilli     int64  `json:"startRateMilli"`
	RateMilli          int64  `json:"rateMilli"`
}

// Arrivals — как приходят итерации: open, closed или once. Поля закрытой модели: потолок частоты, пауза
// пользователя после итерации, разгон и удержание населения. Intervals открытой модели — `uniform` ("" — он же) или
// `poisson` (schedule.Cursor).
type Arrivals struct {
	Kind          string `json:"kind"`
	Intervals     string `json:"intervals"`
	MaxRateMilli  int64  `json:"maxRateMilli"`
	ThinkMinMs    int64  `json:"thinkMinMs"`
	ThinkMaxMs    int64  `json:"thinkMaxMs"`
	RampUpSeconds int64  `json:"rampUpSeconds"`
	HoldSeconds   int64  `json:"holdSeconds"`
}

// Workflow — сценарий смеси или фона.
type Workflow struct {
	ID           string   `json:"id"`
	DeploymentID string   `json:"deploymentId"`
	OperationID  string   `json:"operationId"`
	Role         string   `json:"role"`
	Program      Program  `json:"program"`
	Phases       []Phase  `json:"phases"`
	Arrivals     Arrivals `json:"arrivals"`
	MaxInFlight  int      `json:"maxInFlight"`
	DrainSeconds int      `json:"drainSeconds"`
	// Connections — `shared` (по умолчанию) или `per-iteration` (httpc.Connections).
	Connections string `json:"connections"`
	// Room — каждая итерация — комната из Size участников (load-rooms); nil — без комнат.
	Room *Room `json:"room"`
}

// Room — `workflow.room` плана.
type Room struct {
	Size int `json:"size"`
}

// RoleWorkflow — setup или teardown.
type RoleWorkflow struct {
	ID           string  `json:"id"`
	DeploymentID string  `json:"deploymentId"`
	Program      Program `json:"program"`
}

// Program — бизнес-операция: входы и шаги по порядку, у структурной — ещё Program.
type Program struct {
	ID          string      `json:"id"`
	Name        string      `json:"name"`
	Inputs      jsonv.Raw   `json:"inputs"`
	InputSchema jsonv.Raw   `json:"inputSchema"`
	Steps       []Step      `json:"steps"`
	Program     *Structured `json:"program"`
}

// Step — шаг-запрос.
type Step struct {
	StepID              string        `json:"stepId"`
	OperationID         string        `json:"operationId"`
	MaxExecutions       int           `json:"maxExecutions"`
	Parameters          []Parameter   `json:"parameters"`
	Replacements        []Replacement `json:"replacements"`
	SuccessCriteria     []Criterion   `json:"successCriteria"`
	Outputs             jsonv.Raw     `json:"outputs"`
	TimeoutMilliseconds *int64        `json:"timeoutMilliseconds"`
	Stream              string        `json:"stream"`
	StreamHoldMs        int64         `json:"streamHoldMs"`
	StreamConfig        jsonv.Raw     `json:"streamConfig"`
	Websocket           jsonv.Raw     `json:"websocket"`
	Voice               jsonv.Raw     `json:"voice"`
	Seats               []int         `json:"seats"`
	Client              *Client       `json:"client"`
}

// Client — клиентское поведение шага: паузы до/после и повторы обычного HTTP-шага.
type Client struct {
	Pause *ClientPause `json:"pause"`
	Retry *ClientRetry `json:"retry"`
}

// ClientPause — границы равномерной паузы в миллисекундах (фиксированная — min == max).
type ClientPause struct {
	BeforeMinMs int64 `json:"beforeMinMs"`
	BeforeMaxMs int64 `json:"beforeMaxMs"`
	AfterMinMs  int64 `json:"afterMinMs"`
	AfterMaxMs  int64 `json:"afterMaxMs"`
}

// ClientRetry — политика повторов обычного HTTP-шага.
type ClientRetry struct {
	MaxAttempts       int      `json:"maxAttempts"`
	On                []string `json:"on"`
	Backoff           string   `json:"backoff"`
	DelayMs           int64    `json:"delayMs"`
	MaxDelayMs        int64    `json:"maxDelayMs"`
	Jitter            string   `json:"jitter"`
	RespectRetryAfter *bool    `json:"respectRetryAfter"`
}

// UnmarshalJSON разбирает известные клиентские поля и отказывает незнакомым с engine_feature: старый образ
// мог молча игнорировать client, новый обязан назвать неподдерживаемое поведение до первого запроса.
func (c *Client) UnmarshalJSON(data []byte) error {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return fmt.Errorf("engine_feature: client behavior is not supported: %w", err)
	}
	if len(raw) == 0 {
		return fmt.Errorf("plan: client behavior needs pause or retry")
	}
	for key, value := range raw {
		if bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			return fmt.Errorf("plan: client.%s cannot be null", key)
		}
		switch key {
		case "pause":
			var pause ClientPause
			if err := strictClientField(value, &pause); err != nil {
				return fmt.Errorf("engine_feature: client behavior is not supported: %w", err)
			}
			c.Pause = &pause
		case "retry":
			var retry ClientRetry
			if err := strictClientField(value, &retry); err != nil {
				return fmt.Errorf("engine_feature: client behavior is not supported: %w", err)
			}
			c.Retry = &retry
		default:
			return fmt.Errorf("engine_feature: client behavior is not supported: unknown field %q", key)
		}
	}
	return nil
}

func strictClientField(data json.RawMessage, target any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	return dec.Decode(target)
}

// RespectsRetryAfter — respectRetryAfter по умолчанию true (компилятор пишет поле явно).
func (r *ClientRetry) RespectsRetryAfter() bool {
	return r == nil || r.RespectRetryAfter == nil || *r.RespectRetryAfter
}

// Parameter — значение в путь, запрос, заголовок или cookie.
type Parameter struct {
	In    string    `json:"in"`
	Name  string    `json:"name"`
	Value jsonv.Raw `json:"value"`
}

// Replacement — значение в тело по указателю.
type Replacement struct {
	Target string    `json:"target"`
	Value  jsonv.Raw `json:"value"`
}

// Criterion — критерий успеха: простое сравнение, jsonpath или выражение (токены в ОПН).
type Criterion struct {
	Kind      string    `json:"kind"`
	Left      string    `json:"left"`
	Op        string    `json:"op"`
	Right     jsonv.Raw `json:"right"`
	Context   string    `json:"context"`
	Condition string    `json:"condition"`
	Tokens    []Token   `json:"tokens"`
}

// Token — токен условия.
type Token struct {
	Kind       string    `json:"kind"`
	Value      jsonv.Raw `json:"value"`
	Expression string    `json:"expression"`
	Op         string    `json:"op"`
}

// Structured — структурная программа: workflow, вход и общие бюджеты.
type Structured struct {
	Entry     string                        `json:"entry"`
	Workflows map[string]StructuredWorkflow `json:"workflows"`
	Limits    Limits                        `json:"limits"`
}

// Limits — бюджеты одной корневой итерации.
type Limits struct {
	MaxRequests        int     `json:"maxRequests"`
	MaxTransitions     int     `json:"maxTransitions"`
	MaxDepth           int     `json:"maxDepth"`
	MaxConcurrency     int     `json:"maxConcurrency"`
	MaxDurationSeconds float64 `json:"maxDurationSeconds"`
	MaxValueBytes      int     `json:"maxValueBytes"`
	MaxDataBytes       int     `json:"maxDataBytes"`
}

// StructuredWorkflow — один workflow программы.
type StructuredWorkflow struct {
	Inputs      jsonv.Raw `json:"inputs"`
	InputSchema jsonv.Raw `json:"inputSchema"`
	Steps       []Node    `json:"steps"`
	Outputs     jsonv.Raw `json:"outputs"`
}

// Node — шаг структурного workflow: request, call или wait.
type Node struct {
	Kind            string      `json:"kind"`
	StepID          string      `json:"stepId"`
	Request         *Step       `json:"request"`
	WorkflowID      string      `json:"workflowId"`
	Arguments       jsonv.Raw   `json:"arguments"`
	Outputs         jsonv.Raw   `json:"outputs"`
	Seconds         float64     `json:"seconds"`
	SuccessCriteria []Criterion `json:"successCriteria"`
	Controls        Controls    `json:"controls"`
}

// ID — id шага.
func (n *Node) ID() string {
	if n.Kind == "request" && n.Request != nil {
		return n.Request.StepID
	}
	return n.StepID
}

// Controls — управление шагом.
type Controls struct {
	MaxVisits int `json:"maxVisits"`
	Schedule  struct {
		Kind  string   `json:"kind"`
		Steps []string `json:"steps"`
	} `json:"schedule"`
	Repetition struct {
		Kind     string    `json:"kind"`
		From     jsonv.Raw `json:"from"`
		Input    string    `json:"input"`
		MaxItems int       `json:"maxItems"`
	} `json:"repetition"`
	BeforeSeconds float64  `json:"beforeSeconds"`
	AfterSeconds  float64  `json:"afterSeconds"`
	OnSuccess     []Action `json:"onSuccess"`
	OnFailure     []Action `json:"onFailure"`
}

// Action — end, goto или retry.
type Action struct {
	Kind              string      `json:"kind"`
	Name              string      `json:"name"`
	Target            Target      `json:"target"`
	Criteria          []Criterion `json:"criteria"`
	RetryLimit        int         `json:"retryLimit"`
	RetryAfterSeconds float64     `json:"retryAfterSeconds"`
}

// Target — куда ведёт действие: self, step или workflow.
type Target struct {
	Kind       string    `json:"kind"`
	StepID     string    `json:"stepId"`
	WorkflowID string    `json:"workflowId"`
	Arguments  jsonv.Raw `json:"arguments"`
}

// Decode разбирает план и проверяет схему. Незнакомое поле — отказ: молча пропущенное поле плана — это прогон не с той
// нагрузкой.
func Decode(data []byte) (*Plan, error) {
	var p Plan
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&p); err != nil {
		return nil, fmt.Errorf("plan: %w", err)
	}
	if p.Schema != Schema {
		return nil, fmt.Errorf("plan: schema %q, want %q", p.Schema, Schema)
	}
	return &p, nil
}

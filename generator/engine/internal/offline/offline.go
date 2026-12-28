// Package offline — офлайн-вход движка для образа Enterprise (design.md, «Граница движка»):
// `capacitylab-engine run --plan plan.json --summary summary.json`. Без Worker: старт сразу, снимки —
// строками JSON в stdout, сводка summary/2 — в файл, последняя строка stdout — исход прогона. Ядро то же,
// что у облачного входа (runner.Load); вместо job.Client здесь локальный «отправитель»: файл и stdout.
package offline

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"

	"capacitylab.dev/engine/internal/job"
)

// ResultSchema — схема последней строки stdout: исход прогона.
const ResultSchema = "capacitylab.offline-result/1"

// Коды выхода офлайн-входа.
const (
	ExitOK      = 0 // сводка записана: план выполнен, самоостановка или stop по сигналу
	ExitAborted = 1 // прогон оборван (ошибка плана, setup, движка); сводка, если есть, всё равно записана
	ExitUsage   = 2 // неверные флаги или файлы
)

// Config — входы офлайн-прогона.
type Config struct {
	// PlanPath — план capacitylab.load-plan/1 (то, что печатает `capacitylab-load compile`).
	PlanPath string
	// SummaryPath — куда записать сводку summary/2.
	SummaryPath string
	// SecretsPath — JSON-объект { имя: значение } секретов плана; "" — без секретов. Файл, а не argv или
	// окружение: значения не видны в списке процессов.
	SecretsPath string
	// RunID — id прогона для заголовка корреляции; "" — offline_<случайный>.
	RunID string
}

// Result — последняя строка stdout.
type Result struct {
	Schema  string `json:"schema"`
	RunID   string `json:"run_id"`
	Outcome string `json:"outcome"` // completed | self_stop | stopped | aborted
	Reason  string `json:"reason,omitempty"`
}

// Complete — названы план и файл сводки: без них прогона нет.
func (c Config) Complete() bool { return c.PlanPath != "" && c.SummaryPath != "" }

// UsageError — ошибка входов: прогон не начинался.
type UsageError struct{ msg string }

func (e *UsageError) Error() string { return e.msg }

// Job собирает задание { run_id, plan, secrets } из файлов — то же, что облачный движок получает от Worker.
func Job(cfg Config) ([]byte, string, error) {
	if !cfg.Complete() {
		return nil, "", &UsageError{"--plan and --summary are required"}
	}
	planRaw, err := os.ReadFile(cfg.PlanPath)
	if err != nil {
		return nil, "", &UsageError{"plan: " + err.Error()}
	}
	if !json.Valid(planRaw) {
		return nil, "", &UsageError{"plan: " + cfg.PlanPath + " is not JSON"}
	}
	secrets := map[string]string{}
	if cfg.SecretsPath != "" {
		raw, err := os.ReadFile(cfg.SecretsPath)
		if err != nil {
			return nil, "", &UsageError{"secrets: " + err.Error()}
		}
		// Текст ошибки разбора не печатаем: в нём мог бы оказаться кусок значения.
		if json.Unmarshal(raw, &secrets) != nil {
			return nil, "", &UsageError{"secrets: " + cfg.SecretsPath + " must be a JSON object of strings"}
		}
	}
	runID := cfg.RunID
	if runID == "" {
		var b [6]byte
		_, _ = rand.Read(b[:])
		runID = "offline_" + hex.EncodeToString(b[:])
	}
	raw, err := json.Marshal(struct {
		RunID   string            `json:"run_id"`
		Plan    json.RawMessage   `json:"plan"`
		Secrets map[string]string `json:"secrets"`
	}{runID, planRaw, secrets})
	if err != nil {
		return nil, "", &UsageError{"plan: " + err.Error()}
	}
	return raw, runID, nil
}

// Run — весь офлайн-прогон: задание из файлов, нагрузка до конца плана или до stop, сводка в файл, исход
// последней строкой в stdout. stop закрывается по SIGTERM/SIGINT (cmd): это та же команда stop, что
// облачному движку шлёт Worker (задача 12a), — нагрузка встаёт, итерации в полёте дорабатывают ≤ 2 s,
// teardown ≤ 3 s, сводка того, что успели.
func Run(ctx context.Context, cfg Config, load job.Load, stop <-chan struct{}, stdout io.Writer, logf func(string)) int {
	raw, runID, err := Job(cfg)
	if err != nil {
		logf("run: " + err.Error())
		return ExitUsage
	}
	if cfg.SecretsPath != "" {
		if st, err := os.Stat(cfg.SecretsPath); err == nil && st.Mode().Perm()&0o077 != 0 {
			logf(fmt.Sprintf("run: warning: secrets file %s is readable by group or others (mode %04o): chmod 600 it",
				cfg.SecretsPath, st.Mode().Perm()))
		}
	}
	// Файл сводки проверяем до нагрузки: прогон без места для сводки бесполезен.
	dir := filepath.Dir(cfg.SummaryPath)
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		logf("run: summary: directory " + dir + " does not exist")
		return ExitUsage
	}
	var mu sync.Mutex
	line := func(b []byte) {
		mu.Lock()
		defer mu.Unlock()
		_, _ = stdout.Write(append(b, '\n'))
	}
	body, o, reason := load(ctx, raw, job.Control{Stop: stop, Publish: func(s job.Snapshot) {
		if b, err := s.Line(); err == nil {
			line(b)
		}
	}})
	res := Result{Schema: ResultSchema, RunID: runID, Outcome: outcomeName(o), Reason: job.SafeReason(reason)}
	code := ExitOK
	if o == job.Aborted {
		code = ExitAborted
	}
	if err := writeFile(cfg.SummaryPath, body); err != nil {
		logf("run: summary: " + err.Error())
		res.Outcome, res.Reason, code = "aborted", "summary not written", ExitAborted
	}
	if b, err := json.Marshal(res); err == nil {
		line(b)
	}
	return code
}

func outcomeName(o job.Outcome) string {
	switch o {
	case job.Completed:
		return "completed"
	case job.SelfStop:
		return "self_stop"
	case job.Stopped:
		return "stopped"
	}
	return "aborted"
}

// writeFile пишет сводку через временный файл рядом: читатель не увидит половину JSON.
func writeFile(path string, body []byte) error {
	if len(body) == 0 {
		return errors.New("empty summary")
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".summary-*.json")
	if err != nil {
		return err
	}
	name := tmp.Name()
	_, werr := tmp.Write(body)
	cerr := tmp.Close()
	if werr != nil || cerr != nil {
		_ = os.Remove(name)
		return fmt.Errorf("write: %w", errors.Join(werr, cerr))
	}
	if err := os.Chmod(name, 0o644); err != nil {
		_ = os.Remove(name)
		return err
	}
	if err := os.Rename(name, path); err != nil {
		_ = os.Remove(name)
		return err
	}
	return nil
}

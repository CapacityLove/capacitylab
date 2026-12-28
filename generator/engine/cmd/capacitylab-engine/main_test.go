package main

import (
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/runner"
)

func TestRunRefusesUnknownCommands(t *testing.T) {
	for _, args := range [][]string{nil, {"cloud"}, {"run", "extra"}, {"version", "extra"}} {
		if code := run(args); code != 2 {
			t.Errorf("%v: exit %d, want 2", args, code)
		}
	}
	if code := run([]string{"version"}); code != 0 {
		t.Errorf("version: exit %d", code)
	}
}

// Без окружения машины run выходит с ошибкой до первого запроса.
func TestRunWithoutEnvironmentFails(t *testing.T) {
	t.Setenv("JOB_URL", "")
	if code := run([]string{"run"}); code != 1 {
		t.Fatalf("exit %d, want 1", code)
	}
}

// Офлайн-вход без --plan или --summary, с лишним аргументом, неверным PEM или половиной пары mTLS — код 2
// до нагрузки.
func TestRunOfflineRefusesBadFlags(t *testing.T) {
	dir := t.TempDir()
	plan := filepath.Join(dir, "plan.json")
	if err := os.WriteFile(plan, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	sum := filepath.Join(dir, "s.json")
	for _, args := range [][]string{
		{"--plan", plan},
		{"--summary", sum},
		{"--plan", plan, "--summary", sum, "extra"},
		{"--plan", plan, "--summary", sum, "--client-cert", plan},
		{"--plan", plan, "--summary", sum, "--ca-cert", plan},
		{"--plan", plan, "--summary", sum, "--bogus"},
	} {
		if code := runOffline(args, func() <-chan struct{} { return nil }, io.Discard, runner.Options{}); code != 2 {
			t.Errorf("%v: exit %d, want 2", args, code)
		}
	}
	if _, err := os.Stat(sum); err == nil {
		t.Fatal("summary written for a refused run")
	}
}

// SIGTERM процессу закрывает канал stop — тот же путь, что команда stop от Worker; второй сигнал — выход 130.
func TestStopOnSignalClosesOnSIGTERM(t *testing.T) {
	exited := make(chan int, 1)
	stop := stopOnSignal(func(code int) { exited <- code })
	defer signal.Reset(syscall.SIGTERM, syscall.SIGINT)
	if err := syscall.Kill(os.Getpid(), syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	select {
	case <-stop:
	case <-time.After(5 * time.Second):
		t.Fatal("stop not closed after SIGTERM")
	}
	select {
	case code := <-exited:
		t.Fatalf("exit %d after the first signal", code)
	case <-time.After(100 * time.Millisecond):
	}
	if err := syscall.Kill(os.Getpid(), syscall.SIGINT); err != nil {
		t.Fatal(err)
	}
	select {
	case code := <-exited:
		if code != 130 {
			t.Fatalf("exit %d, want 130", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no exit after the second signal")
	}
}

// Флаги офлайна на облачной машине (JOB_URL или RUN_TOKEN в окружении) — код 2 до чтения файлов.
func TestRunOfflineRefusedOnCloudMachine(t *testing.T) {
	for _, env := range []string{"JOB_URL", "RUN_TOKEN"} {
		t.Run(env, func(t *testing.T) {
			t.Setenv("JOB_URL", "")
			t.Setenv("RUN_TOKEN", "")
			t.Setenv(env, "x")
			if code := run([]string{"run", "--plan", "p.json", "--summary", "s.json"}); code != 2 {
				t.Fatalf("exit %d, want 2", code)
			}
		})
	}
}

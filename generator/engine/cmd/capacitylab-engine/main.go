// capacitylab-engine — собственный генератор нагрузки CapacityLab (openspec/changes/archive/2026-12-13-own-generator).
// `run` без флагов — облачный прогон по окружению машины (JOB_URL, RESULT_URL, RUN_TOKEN, MAX_SECONDS):
// задание, (у части прогона из нескольких машин — общий старт от RunCoordinator), нагрузка по плану load-plan/1, сводка summary/2 (internal/job, internal/runner).
// `run --plan plan.json --summary summary.json` — офлайн-вход образа Enterprise без Worker (internal/offline):
// снимки строками в stdout, сводка в файл, SIGTERM/SIGINT — команда stop. `version` печатает
// версию, `check` — с какими правами и лимитами ядра движок запущен в машине (тест образа: uid 1000,
// RLIMIT_NOFILE, sysctl).
package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/netip"
	"os"
	"os/signal"
	"runtime/debug"
	"syscall"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/machine"
	"capacitylab.dev/engine/internal/offline"
	"capacitylab.dev/engine/internal/runner"
)

// Version — версия движка; меняется вместе с тегом образа FLY_IMAGE.
const Version = "0.1.0"

const usage = "usage: capacitylab-engine run [--plan FILE --summary FILE [--secrets FILE] [--run-id ID] [--ca-cert PEM] [--client-cert PEM --client-key PEM]] | version | check"

func main() {
	// Мягкий предел кучи — 70% памяти машины, если его не задали (issue #308): у края памяти GC, а не OOM.
	if os.Getenv("GOMEMLIMIT") == "" {
		if limit := machine.MemoryLimit("/proc", "/sys/fs/cgroup"); limit > 0 {
			debug.SetMemoryLimit(limit)
		}
	}
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) > 1 && args[0] == "run" {
		// Облачная машина с флагами офлайна — ошибка запуска: без Worker сводка ушла бы в файл, а не в CapacityLab.
		if os.Getenv("JOB_URL") != "" || os.Getenv("RUN_TOKEN") != "" {
			fmt.Fprintln(os.Stderr, "run: --plan is the offline entry; JOB_URL or RUN_TOKEN is set, so this is a cloud machine: use `run` without flags")
			return offline.ExitUsage
		}
		return runOffline(args[1:], func() <-chan struct{} { return stopOnSignal(os.Exit) }, os.Stdout, runner.Options{})
	}
	if len(args) != 1 {
		fmt.Fprintln(os.Stderr, usage)
		return 2
	}
	switch args[0] {
	case "run":
		return runCloud()
	case "version":
		fmt.Println("capacitylab-engine " + Version)
		return 0
	case "check":
		report, err := machine.Read("/proc")
		if err != nil {
			fmt.Fprintln(os.Stderr, "check: "+err.Error())
			return 1
		}
		report.Engine = Version
		out, err := json.Marshal(report)
		if err != nil {
			fmt.Fprintln(os.Stderr, "check: "+err.Error())
			return 1
		}
		fmt.Println(string(out))
		return 0
	default:
		fmt.Fprintln(os.Stderr, usage)
		return 2
	}
}

// runCloud — облачный прогон. Токен прогона живёт только в job.Client и в лог не попадает.
func runCloud() int {
	cfg, err := job.FromEnv(os.Getenv)
	if err != nil {
		fmt.Fprintln(os.Stderr, "run: "+err.Error())
		return job.ExitFailed
	}
	logf := func(s string) { fmt.Fprintln(os.Stderr, s) }
	return job.New(cfg).Run(context.Background(), runner.Load(runner.Options{Logf: logf}), logf)
}

// runOffline — офлайн-прогон Enterprise. o — подмены тестов (цель); Policy и TLSConfig ставит сам вход.
// onStop ставит обработчик сигналов только после проверки флагов: отказ не должен его оставлять.
func runOffline(args []string, onStop func() <-chan struct{}, stdout io.Writer, o runner.Options) int {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var cfg offline.Config
	fs.StringVar(&cfg.PlanPath, "plan", "", "план capacitylab.load-plan/1")
	fs.StringVar(&cfg.SummaryPath, "summary", "", "куда записать сводку summary/2")
	fs.StringVar(&cfg.SecretsPath, "secrets", "", "JSON-объект секретов плана")
	fs.StringVar(&cfg.RunID, "run-id", "", "id прогона")
	caCert := fs.String("ca-cert", "", "корпоративный корень PEM (к системным)")
	clientCert := fs.String("client-cert", "", "клиентский сертификат mTLS PEM")
	clientKey := fs.String("client-key", "", "ключ клиентского сертификата PEM")
	logf := func(s string) { fmt.Fprintln(os.Stderr, s) }
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 || !cfg.Complete() {
		fmt.Fprintln(os.Stderr, usage)
		return offline.ExitUsage
	}
	conf, err := tlsConfig(*caCert, *clientCert, *clientKey)
	if err != nil {
		logf("run: " + err.Error())
		return offline.ExitUsage
	}
	o.TLSConfig = conf
	// Цель клиента — в его частной сети (10.x, 172.16.x, 192.168.x): запрет адресов облака здесь не нужен.
	o.Policy = func(netip.Addr) error { return nil }
	o.Logf = logf
	return offline.Run(context.Background(), cfg, runner.Load(o), onStop(), stdout, logf)
}

// tlsConfig — база TLS офлайн-входа: корень клиента к системным и сертификат mTLS; nil — ничего не задано.
func tlsConfig(caCert, clientCert, clientKey string) (*tls.Config, error) {
	if caCert == "" && clientCert == "" && clientKey == "" {
		return nil, nil
	}
	conf := &tls.Config{MinVersion: tls.VersionTLS12}
	if caCert != "" {
		pem, err := os.ReadFile(caCert)
		if err != nil {
			return nil, fmt.Errorf("ca-cert: %w", err)
		}
		pool, err := x509.SystemCertPool()
		if err != nil || pool == nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(pem) {
			return nil, errors.New("ca-cert: no PEM certificate in " + caCert)
		}
		conf.RootCAs = pool
	}
	if (clientCert == "") != (clientKey == "") {
		return nil, errors.New("--client-cert and --client-key go together")
	}
	if clientCert != "" {
		pair, err := tls.LoadX509KeyPair(clientCert, clientKey)
		if err != nil {
			// Текст ошибки разбора ключа не печатаем: только что файлы не подошли.
			return nil, errors.New("client-cert/client-key: not a valid PEM certificate and key pair")
		}
		conf.Certificates = []tls.Certificate{pair}
	}
	return conf, nil
}

// stopOnSignal закрывает канал по первому SIGTERM или SIGINT: так `docker stop` и Ctrl-C останавливают
// прогон со сводкой. Второй сигнал — выход сразу с кодом 130 (exit), без сводки: оператор не хочет ждать.
func stopOnSignal(exit func(int)) <-chan struct{} {
	sig := make(chan os.Signal, 2)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	stop := make(chan struct{})
	go func() {
		<-sig
		fmt.Fprintln(os.Stderr, "engine: signal, stopping (a second signal exits at once)")
		close(stop)
		<-sig
		fmt.Fprintln(os.Stderr, "engine: second signal, exiting without a summary")
		exit(130)
	}()
	return stop
}

// Облачный вход движка для сквозных тестов (cli/e2e): тот же job.Client и раннер, но цель — на этой же машине. В
// рабочем бинаре такие адреса запрещены, поэтому вход отдельный и в образ не попадает.
package main

import (
	"context"
	"fmt"
	"net/netip"
	"os"

	"capacitylab.dev/engine/internal/job"
	"capacitylab.dev/engine/internal/runner"
)

func main() {
	cfg, err := job.FromEnv(os.Getenv)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(job.ExitFailed)
	}
	logf := func(s string) { fmt.Fprintln(os.Stderr, s) }
	load := runner.Load(runner.Options{Logf: logf, Policy: func(netip.Addr) error { return nil }})
	os.Exit(job.New(cfg).Run(context.Background(), load, logf))
}

package machine

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func fakeProc(t *testing.T, ports, reuse string) string {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, "sys", "net", "ipv4")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, value := range map[string]string{"ip_local_port_range": ports, "tcp_tw_reuse": reuse} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(value), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestReadNormalizesSysctlsAndReportsTheProcess(t *testing.T) {
	report, err := Read(fakeProc(t, "1024\t65535\n", "1\n"))
	if err != nil {
		t.Fatal(err)
	}
	if report.LocalPorts != "1024 65535" || report.TCPTWReuse != "1" {
		t.Fatalf("sysctls: %q %q", report.LocalPorts, report.TCPTWReuse)
	}
	if report.UID != os.Getuid() || report.GID != os.Getgid() {
		t.Fatalf("ids: %d %d", report.UID, report.GID)
	}
	if report.NoFile.Soft == 0 || report.NoFile.Soft > report.NoFile.Hard {
		t.Fatalf("nofile: %+v", report.NoFile)
	}
	if report.Groups == nil {
		t.Fatal("groups must be a list, never null")
	}
}

func TestReadNamesAMissingSysctl(t *testing.T) {
	root := fakeProc(t, "1024 65535", "1")
	if err := os.Remove(filepath.Join(root, "sys", "net", "ipv4", "tcp_tw_reuse")); err != nil {
		t.Fatal(err)
	}
	_, err := Read(root)
	if err == nil || !strings.Contains(err.Error(), "net.ipv4.tcp_tw_reuse") {
		t.Fatalf("want an error naming the sysctl, got %v", err)
	}
}

func TestMemoryLimit(t *testing.T) {
	proc, cgroup := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(proc, "meminfo"), []byte("MemTotal:        2000000 kB\nMemFree: 1 kB\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := MemoryLimit(proc, cgroup); got != 1433600000 {
		t.Fatalf("без cgroup — от MemTotal: %d", got)
	}
	if err := os.WriteFile(filepath.Join(cgroup, "memory.max"), []byte("max\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := MemoryLimit(proc, cgroup); got != 1433600000 {
		t.Fatalf("memory.max=max — от MemTotal: %d", got)
	}
	if err := os.WriteFile(filepath.Join(cgroup, "memory.max"), []byte("1000000000\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := MemoryLimit(proc, cgroup); got != 700000000 {
		t.Fatalf("memory.max меньше MemTotal: %d", got)
	}
	if err := os.WriteFile(filepath.Join(cgroup, "memory.max"), []byte("9000000000\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := MemoryLimit(proc, cgroup); got != 1433600000 {
		t.Fatalf("memory.max больше MemTotal — от MemTotal: %d", got)
	}
	if got := MemoryLimit(t.TempDir(), cgroup); got != 6300000000 {
		t.Fatalf("без meminfo — от memory.max: %d", got)
	}
	if got := MemoryLimit(t.TempDir(), t.TempDir()); got != 0 {
		t.Fatalf("память не узнать: %d", got)
	}
}

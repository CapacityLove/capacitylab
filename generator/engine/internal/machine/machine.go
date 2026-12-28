// Package machine сообщает, в каком окружении запущен движок: пользователь, лимит файлов и
// настройки ядра, которые ставит generator/entrypoint-root.sh. По этому отчёту тест образа
// проверяет сброс прав, а замер 5a — что лимиты применились.
package machine

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// Limit — мягкий и жёсткий предел ресурса.
type Limit struct {
	Soft uint64 `json:"soft"`
	Hard uint64 `json:"hard"`
}

// Report — что видит движок в машине.
type Report struct {
	Engine string `json:"engine"`
	UID    int    `json:"uid"`
	GID    int    `json:"gid"`
	Groups []int  `json:"groups"`
	// Go с 1.19 сам поднимает мягкий предел файлов до жёсткого: доказательство — hard.
	NoFile     Limit  `json:"nofile"`
	LocalPorts string `json:"ip_local_port_range"`
	TCPTWReuse string `json:"tcp_tw_reuse"`
}

// Read собирает отчёт; procRoot — корень procfs (в тестах — каталог с теми же файлами).
func Read(procRoot string) (Report, error) {
	var nofile syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_NOFILE, &nofile); err != nil {
		return Report{}, fmt.Errorf("RLIMIT_NOFILE: %w", err)
	}
	groups, err := os.Getgroups()
	if err != nil {
		return Report{}, fmt.Errorf("groups: %w", err)
	}
	ports, err := readSysctl(procRoot, "net/ipv4/ip_local_port_range")
	if err != nil {
		return Report{}, err
	}
	reuse, err := readSysctl(procRoot, "net/ipv4/tcp_tw_reuse")
	if err != nil {
		return Report{}, err
	}
	if groups == nil {
		groups = []int{}
	}
	return Report{
		UID:        os.Getuid(),
		GID:        os.Getgid(),
		Groups:     groups,
		NoFile:     Limit{Soft: nofile.Cur, Hard: nofile.Max},
		LocalPorts: ports,
		TCPTWReuse: reuse,
	}, nil
}

// readSysctl читает значение из procfs, сводя пробелы и табуляции к одному пробелу.
func readSysctl(procRoot, name string) (string, error) {
	raw, err := os.ReadFile(filepath.Join(procRoot, "sys", name))
	if err != nil {
		return "", fmt.Errorf("sysctl %s: %w", strings.ReplaceAll(name, "/", "."), err)
	}
	return strings.Join(strings.Fields(string(raw)), " "), nil
}

// MemoryShare — доля памяти машины под мягкий предел кучи Go (GOMEMLIMIT): у края памяти GC учащается, а не
// машина падает по OOM. Частоту GC на здоровой куче задаёт GOGC (по умолчанию; поднять — только после замера,
// design.md, «Самоконтроль генератора»).
const MemoryShare = 0.7

// MemoryLimit — GOMEMLIMIT в байтах: MemoryShare от меньшего из memory.max cgroup v2 (cgroupRoot) и MemTotal
// в meminfo procfs; что не прочитать или не число ("max") — не в счёт. 0 — память не узнать.
func MemoryLimit(procRoot, cgroupRoot string) int64 {
	var total float64
	if b, err := os.ReadFile(filepath.Join(cgroupRoot, "memory.max")); err == nil {
		fmt.Sscan(strings.TrimSpace(string(b)), &total) // "max" не число: остаётся 0
	}
	if b, err := os.ReadFile(filepath.Join(procRoot, "meminfo")); err == nil {
		for _, line := range strings.Split(string(b), "\n") {
			var kb float64
			if _, err := fmt.Sscanf(line, "MemTotal: %f kB", &kb); err == nil && kb > 0 {
				if total <= 0 || kb*1024 < total {
					total = kb * 1024
				}
				break
			}
		}
	}
	return int64(total * MemoryShare)
}

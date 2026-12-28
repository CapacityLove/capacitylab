package workflow

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"strconv"
	"time"
)

// deterministicUnit — первое 64-битное слово SHA-256 от длины-префиксованных частей: без crypto/rand и без
// зависимости от времени, одинаковые run id и план дают одинаковые выборки.
func deterministicUnit(parts []string) uint64 {
	h := sha256.New()
	var size [4]byte
	for _, part := range parts {
		binary.BigEndian.PutUint32(size[:], uint32(len(part)))
		h.Write(size[:])
		h.Write([]byte(part))
	}
	sum := h.Sum(nil)
	return binary.BigEndian.Uint64(sum[:8])
}

// sampleMs — равномерное целое в [minMs, maxMs] включительно; фиксированное значение возвращается как есть.
func sampleMs(parts []string, minMs, maxMs int64) int64 {
	if maxMs <= minMs {
		return minMs
	}
	span := uint64(maxMs-minMs) + 1
	return minMs + int64(deterministicUnit(parts)%span)
}

// seedParts — кортеж засева из design.md: run id, workflow, часть/машина, ключ итерации, seat, шаг, вид выборки,
// номер попытки (для джиттера).
func (r *run) seedParts(stepID, kind string, attempt int) []string {
	key := r.it.IterationKey
	if r.it.Role != "" || key == "" {
		key = "once"
	}
	seat := ""
	if r.it.Room != nil {
		seat = strconv.Itoa(r.it.Room.Seat())
	}
	return []string{
		r.e.opts.LoadRunID,
		r.prog.id,
		r.e.partKey,
		key,
		seat,
		stepID,
		kind,
		strconv.Itoa(attempt),
	}
}

// clientPauseMs — выбранная пауза шага на посещение: один раз для before/after.
func (r *run) clientPauseMs(stepID string, before bool, minMs, maxMs int64) time.Duration {
	if maxMs <= 0 {
		return 0
	}
	kind := "pause.after"
	if before {
		kind = "pause.before"
	}
	return time.Duration(sampleMs(r.seedParts(stepID, kind, 0), minMs, maxMs)) * time.Millisecond
}

// waitPause — таймер паузы/ожидания между попытками; отменяется контекстом итерации (stageContext поиска,
// остановка прогона) и не переходит за срок setup/teardown.
func (r *run) waitPause(d time.Duration, deadline time.Time) error {
	if d <= 0 {
		return nil
	}
	if !deadline.IsZero() {
		left := deadline.Sub(r.now())
		if left <= 0 {
			return context.DeadlineExceeded
		}
		if d >= left {
			if err := r.sleep(left); err != nil {
				return err
			}
			return context.DeadlineExceeded
		}
	}
	return r.sleep(d)
}

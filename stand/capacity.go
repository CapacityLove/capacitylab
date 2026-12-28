package main

import (
	"context"
	"sync/atomic"
	"time"
)

type class string

const (
	classHTTP   class = "http"
	classStream class = "stream"
)

type poolState struct {
	active int
	queued int
	freed  chan struct{}
}

type lease struct {
	s        *Server
	class    class
	once     atomic.Bool
	factor   float64
	drop     bool
	overload bool
}

func (l *lease) Release() {
	if l == nil || !l.once.CompareAndSwap(false, true) {
		return
	}
	l.s.mu.Lock()
	pool := l.s.poolFor(l.class)
	pool.active--
	close(pool.freed)
	pool.freed = make(chan struct{})
	l.s.mu.Unlock()
}

func (l *lease) Factor() float64 { return l.factor }
func (l *lease) Drop() bool      { return l.drop }

type acquireResult struct {
	lease     *lease
	rejected  bool
	status    int
	cancelled bool
}

func capacityOf(p Profile, cls class) Capacity {
	if cls == classHTTP {
		return p.HTTP.Capacity.Capacity
	}
	return Capacity(p.Stream.Capacity)
}

func degradeFactorFor(c Capacity, active int) float64 {
	if c.Slots <= 0 || c.Overload != "degrade" {
		return 1
	}
	ratio := float64(active) / float64(c.Slots)
	if ratio <= 1 {
		return 1
	}
	return 1 + c.DegradeFactor*(ratio-1)
}

// currentStreamFactor returns the degrade multiplier sampled at this instant.
func (s *Server) currentStreamFactor() float64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := Capacity(s.profile.Stream.Capacity)
	if c.Slots <= 0 || c.Overload != "degrade" {
		return 1
	}
	return degradeFactorFor(c, s.streamPool.active)
}

// acquireSlot atomically snapshots the profile and reserves a slot in one lock.
// It returns the snapshot used by the request so later profile changes do not
// affect in-flight work.
func (s *Server) acquireSlot(ctx context.Context, cls class) (Profile, acquireResult) {
	s.mu.Lock()
	p := s.profile
	c := capacityOf(p, cls)
	pool := s.poolFor(cls)
	if c.Slots <= 0 {
		pool.active++
		s.mu.Unlock()
		return p, acquireResult{lease: &lease{s: s, class: cls, factor: 1}}
	}
	if pool.active < c.Slots {
		pool.active++
		factor := degradeFactorFor(c, pool.active)
		s.mu.Unlock()
		return p, acquireResult{lease: &lease{s: s, class: cls, factor: factor}}
	}
	switch c.Overload {
	case "reject":
		s.mu.Unlock()
		return p, acquireResult{rejected: true, status: c.RejectStatus}
	case "drop":
		pool.active++
		s.mu.Unlock()
		return p, acquireResult{lease: &lease{s: s, class: cls, factor: 1, drop: true, overload: true}}
	case "degrade":
		pool.active++
		factor := degradeFactorFor(c, pool.active)
		s.mu.Unlock()
		return p, acquireResult{lease: &lease{s: s, class: cls, factor: factor, overload: true}}
	case "queue":
		if c.QueueLimit <= 0 || pool.queued >= c.QueueLimit {
			s.mu.Unlock()
			if !waitCtx(ctx, time.Duration(c.RejectWaitMs)*time.Millisecond) {
				return p, acquireResult{cancelled: true}
			}
			return p, acquireResult{rejected: true, status: c.RejectStatus}
		}
		pool.queued++
		deadline := time.Now().Add(time.Duration(c.QueueTimeoutMs) * time.Millisecond)
		for {
			if pool.active < c.Slots {
				pool.queued--
				pool.active++
				factor := degradeFactorFor(c, pool.active)
				s.mu.Unlock()
				return p, acquireResult{lease: &lease{s: s, class: cls, factor: factor}}
			}
			freed := pool.freed
			s.mu.Unlock()
			remaining := time.Until(deadline)
			if remaining <= 0 {
				s.mu.Lock()
				pool.queued--
				s.mu.Unlock()
				if !waitCtx(ctx, time.Duration(c.RejectWaitMs)*time.Millisecond) {
					return p, acquireResult{cancelled: true}
				}
				return p, acquireResult{rejected: true, status: c.RejectStatus}
			}
			timer := time.NewTimer(remaining)
			select {
			case <-ctx.Done():
				timer.Stop()
				s.mu.Lock()
				pool.queued--
				s.mu.Unlock()
				return p, acquireResult{cancelled: true}
			case <-timer.C:
				s.mu.Lock()
				pool.queued--
				s.mu.Unlock()
				if !waitCtx(ctx, time.Duration(c.RejectWaitMs)*time.Millisecond) {
					return p, acquireResult{cancelled: true}
				}
				return p, acquireResult{rejected: true, status: c.RejectStatus}
			case <-freed:
				timer.Stop()
				s.mu.Lock()
				// loop re-checks active under the lock; queued remains counted until granted
			}
		}
	default:
		s.mu.Unlock()
		return p, acquireResult{rejected: true, status: c.RejectStatus}
	}
}

func waitCtx(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		select {
		case <-ctx.Done():
			return false
		default:
			return true
		}
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-ctx.Done():
		return false
	}
}

// prng is a small deterministic splitmix64 generator.
type prng struct {
	state uint64
}

func splitmix64(x uint64) uint64 {
	x += 0x9e3779b97f4a7c15
	x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9
	x = (x ^ (x >> 27)) * 0x94d049bb133111eb
	return x ^ (x >> 31)
}

func newPRNG(seed uint64, cls class, ordinal uint64) *prng {
	classBit := uint64(0x517cc1b727220a95)
	if cls == classStream {
		classBit = 0x6eed0e9da4d94a4f
	}
	return &prng{state: splitmix64(seed ^ classBit ^ ordinal)}
}

func (r *prng) next() uint64 {
	r.state = splitmix64(r.state)
	return r.state
}

// Uint64 returns a pseudorandom value.
func (r *prng) Uint64() uint64 { return r.next() }

// Float64 returns a value in [0,1).
func (r *prng) Float64() float64 {
	return float64(r.next()>>11) / float64(uint64(1)<<53)
}

// Jitter returns an integer in [-span, +span].
func (r *prng) Jitter(span int) int {
	if span <= 0 {
		return 0
	}
	n := 2*span + 1
	return int(r.next()%uint64(n)) - span
}

func (s *Server) nextRequestOrdinal(cls class) uint64 {
	if cls == classHTTP {
		return s.httpOrdinal.Add(1) - 1
	}
	return s.streamOrdinal.Add(1) - 1
}

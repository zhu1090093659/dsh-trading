// Package recovery bounds unexpected host restarts per sliding window.
package recovery

import (
	"strconv"
	"sync"
	"time"
)

const (
	Max    = 3
	Window = 10 * time.Minute
)

type Plan struct {
	Recover   bool
	Attempt   int
	ExitTimes []time.Time
	Max       int
	Window    time.Duration
}

func (p Plan) WindowShort() string {
	if m := int(p.Window / time.Minute); m > 0 {
		return strconv.Itoa(m) + "min"
	}
	return p.Window.String()
}

type Budget struct {
	mu        sync.Mutex
	exitTimes []time.Time
}

func NewBudget() *Budget { return &Budget{} }

func (b *Budget) Record(now time.Time) Plan {
	b.mu.Lock()
	defer b.mu.Unlock()
	kept := make([]time.Time, 0, len(b.exitTimes)+1)
	for _, t := range b.exitTimes {
		if now.Sub(t) < Window {
			kept = append(kept, t)
		}
	}
	kept = append(kept, now)
	b.exitTimes = kept
	return Plan{Recover: len(kept) <= Max, Attempt: len(kept), ExitTimes: append([]time.Time(nil), kept...), Max: Max, Window: Window}
}

func (b *Budget) Reset()       { b.mu.Lock(); b.exitTimes = nil; b.mu.Unlock() }
func (b *Budget) Pending() int { b.mu.Lock(); defer b.mu.Unlock(); return len(b.exitTimes) }

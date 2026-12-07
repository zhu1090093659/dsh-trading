package recovery

import (
	"math/rand/v2"
	"testing"
	"time"
)

// Go-side deterministic property test mirroring BUG-304 bounded sliding-window auto-restart budget.

func TestBudgetSlidingWindowProperty_BUG304(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x5eed1234, 0x304))
	for run := range 80 {
		b := NewBudget()
		now := time.Unix(1_700_000_000, 0)
		var all []time.Time

		steps := 1 + rng.IntN(12)
		for range steps {
			now = now.Add(time.Duration(rng.IntN(int(Window/time.Second)+60)) * time.Second)
			plan := b.Record(now)
			all = append(all, now)
			inWindow := 0
			for _, ts := range all {
				if now.Sub(ts) < Window {
					inWindow++
				}
			}
			if plan.Attempt != inWindow {
				t.Fatalf("run %d: attempt=%d, want %d", run, plan.Attempt, inWindow)
			}
			if plan.Recover != (inWindow <= Max) {
				t.Fatalf("run %d: recover=%v for attempt=%d/%d", run, plan.Recover, inWindow, Max)
			}
			if b.Pending() != inWindow {
				t.Fatalf("run %d: Pending()=%d, want %d", run, b.Pending(), inWindow)
			}
		}

		// Quiet window >= Window restores full budget.
		afterQuiet := b.Record(now.Add(Window))
		if afterQuiet.Attempt != 1 || !afterQuiet.Recover {
			t.Fatalf("run %d: quiet window did not reset budget: %+v", run, afterQuiet)
		}

		// Explicit manual Reset restores full budget immediately.
		b.Reset()
		if b.Pending() != 0 {
			t.Fatalf("run %d: Pending()=%d after Reset, want 0", run, b.Pending())
		}
		afterReset := b.Record(now.Add(Window + time.Second))
		if afterReset.Attempt != 1 || !afterReset.Recover {
			t.Fatalf("run %d: manual Reset did not restore budget: %+v", run, afterReset)
		}
	}
}

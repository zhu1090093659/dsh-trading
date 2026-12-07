package instance

import (
	"errors"
	"math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// BUG-341: Single-instance Acquire, socket path length bounds, exclusivity, handover, and idempotent Release.

func randIdent(rng *rand.Rand, minLen, maxLen int) string {
	const alpha = "abcdefghijklmnopqrstuvwxyz0123456789_-"
	n := minLen + rng.IntN(maxLen-minLen+1)
	b := make([]byte, n)
	for i := range b {
		b[i] = alpha[rng.IntN(len(alpha))]
	}
	return string(b)
}

func TestSocketPathBoundsProperty_BUG341(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x5eed1234, 0x341))
	seenLong := map[string]string{}
	for i := range 200 {
		segs := make([]string, 1+rng.IntN(12))
		for j := range segs {
			segs[j] = randIdent(rng, 2, 22)
		}
		lockPath := filepath.Join(append([]string{"/tmp"}, segs...)...) + ".lock"
		got := socketPath(lockPath)
		if len(got) > maxUnixSocketPath {
			t.Fatalf("run %d: socketPath(%q) len=%d exceeds maxUnixSocketPath=%d", i, lockPath, len(got), maxUnixSocketPath)
		}
		if !strings.HasSuffix(got, ".sock") {
			t.Fatalf("run %d: socketPath(%q)=%q missing .sock suffix", i, lockPath, got)
		}
		if got2 := socketPath(lockPath); got != got2 {
			t.Fatalf("run %d: socketPath not deterministic: %q vs %q", i, got, got2)
		}
		if len(lockPath+".sock") > maxUnixSocketPath {
			if prev, exists := seenLong[got]; exists && prev != lockPath {
				t.Fatalf("run %d: unexpected hash collision for %q and %q -> %q", i, prev, lockPath, got)
			}
			seenLong[got] = lockPath
		} else if got != lockPath+".sock" {
			t.Fatalf("run %d: short lockPath %q expected %q, got %q", i, lockPath, lockPath+".sock", got)
		}
	}
}

func TestAcquireExclusivityAndHandoverProperty_BUG341(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x5eed1234, 0x34101))
	base := t.TempDir()
	for i := range 25 {
		depth := 1 + rng.IntN(4)
		parts := []string{base}
		for range depth {
			parts = append(parts, randIdent(rng, 4, 28))
		}
		lockPath := filepath.Join(append(parts, "instance.lock")...)

		focused := make(chan struct{}, 2)
		first, err := Acquire(lockPath, func() { focused <- struct{}{} })
		if err != nil {
			t.Fatalf("run %d (%q): first Acquire failed: %v", i, lockPath, err)
		}

		second, err := Acquire(lockPath, nil)
		if !errors.Is(err, ErrRunning) || second != nil {
			first.Release()
			t.Fatalf("run %d: second Acquire got (%v, %v), want (nil, ErrRunning)", i, second, err)
		}
		if runtime.GOOS != "windows" {
			select {
			case <-focused:
			case <-time.After(2 * time.Second):
				first.Release()
				t.Fatalf("run %d: first instance did not receive handover focus", i)
			}
		}

		// Release must be idempotent and remove any created handover socket.
		first.Release()
		first.Release()
		if runtime.GOOS != "windows" {
			if _, statErr := os.Stat(socketPath(lockPath)); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("run %d: socket %q still present after Release", i, socketPath(lockPath))
			}
		}

		// Re-acquiring after Release must succeed cleanly.
		third, err := Acquire(lockPath, nil)
		if err != nil {
			t.Fatalf("run %d: re-Acquire after Release failed: %v", i, err)
		}
		third.Release()
	}
}

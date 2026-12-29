package shell

import (
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo"

	"github.com/dshtrading/desktop-mygo/internal/recovery"
)

func TestWindowOptionsPropagatesStateKey(t *testing.T) {
	mainShell := &Shell{opts: Options{Name: "dsh-trading", StateKey: "main"}}
	opts := mainShell.windowOptions("http://127.0.0.1:3456")
	if opts.StateKey != "main" {
		t.Errorf("StateKey = %q, want %q", opts.StateKey, "main")
	}
	if len(opts.Page.TrustedOrigins) != 1 || opts.Page.TrustedOrigins[0] != "http://127.0.0.1:3456" {
		t.Errorf("TrustedOrigins = %v, want [http://127.0.0.1:3456]", opts.Page.TrustedOrigins)
	}
	if !opts.Page.HighRefreshRate {
		t.Error("HighRefreshRate = false, want true")
	}
	if opts.Page.BackgroundThrottling != mygo.ThrottlingOff {
		t.Errorf("BackgroundThrottling = %v, want %v", opts.Page.BackgroundThrottling, mygo.ThrottlingOff)
	}

	drillShell := &Shell{opts: Options{Name: "DSH Mygo Drill"}}
	if got := drillShell.windowOptions("http://127.0.0.1:3456").StateKey; got != "" {
		t.Errorf("drill StateKey = %q, want empty", got)
	}
}

func TestTeardownReleasesKeepRunningAndSecondInstanceOnce(t *testing.T) {
	// Nil hooks must be safe when teardown runs before WhenReady or in unit tests.
	empty := &Shell{}
	empty.teardown()
	empty.teardown()

	var keepReleases, secondOffs int
	s := &Shell{
		keepRunning:       func() { keepReleases++ },
		offSecondInstance: func() { secondOffs++ },
	}
	s.teardown()
	s.teardown()
	if keepReleases != 1 {
		t.Errorf("keepRunning released %d times, want 1", keepReleases)
	}
	if secondOffs != 1 {
		t.Errorf("offSecondInstance called %d times, want 1", secondOffs)
	}
}

func TestOnRenderProcessGoneRecoversUpToBudget(t *testing.T) {
	reloads := 0
	liveExited := make(chan struct{})
	closedExited := make(chan struct{})
	close(closedExited)

	s := &Shell{
		metrics:      Metrics{BridgeCalls: map[string]int{}},
		host:         &hostProcess{exited: liveExited},
		targetURL:    "http://127.0.0.1:3456/?token=x",
		budget:       recovery.NewBudget(),
		renderBudget: recovery.NewBudget(),
		reloadPage:   func() { reloads++ },
	}

	// Guards must suppress reloads during boot, teardown, missing URL, or dead host.
	s.booting = true
	s.onRenderProcessGone("browser-exited")
	s.booting = false
	s.tearingDown = true
	s.onRenderProcessGone("browser-exited")
	s.tearingDown = false
	s.targetURL = ""
	s.onRenderProcessGone("browser-exited")
	s.targetURL = "http://127.0.0.1:3456/?token=x"
	s.host = &hostProcess{exited: closedExited}
	s.onRenderProcessGone("browser-exited")
	if reloads != 0 {
		t.Fatalf("reloads = %d during guarded states, want 0", reloads)
	}

	s.host = &hostProcess{exited: liveExited}
	for i := 1; i <= recovery.Max; i++ {
		s.onRenderProcessGone("browser-exited")
		m := s.Metrics()
		if reloads != i || m.RenderRecoveries != i || m.RenderProcessCrashes != i {
			t.Fatalf("crash #%d: reloads=%d recoveries=%d crashes=%d, want all %d", i, reloads, m.RenderRecoveries, m.RenderProcessCrashes, i)
		}
	}

	s.onRenderProcessGone("browser-exited")
	m := s.Metrics()
	if reloads != recovery.Max || m.RenderRecoveries != recovery.Max || m.RenderProcessCrashes != recovery.Max+1 {
		t.Fatalf("after budget spent: reloads=%d recoveries=%d crashes=%d, want %d/%d/%d",
			reloads, m.RenderRecoveries, m.RenderProcessCrashes, recovery.Max, recovery.Max, recovery.Max+1)
	}
	if !slices.ContainsFunc(s.logTail, func(line string) bool { return strings.Contains(line, "renderer restart budget spent") }) {
		t.Errorf("logTail = %v, want renderer restart budget spent line", s.logTail)
	}

	// Set booting=true so the background go d.shell.boot() inside Retry returns immediately.
	s.mu.Lock()
	s.booting = true
	s.mu.Unlock()
	if reply := (desktopService{shell: s}).Retry(); reply != "ok" {
		t.Fatalf("Retry() = %q, want ok", reply)
	}
	if s.renderBudget.Pending() != 0 || s.budget.Pending() != 0 {
		t.Errorf("budgets after Retry: render=%d host=%d, want 0/0", s.renderBudget.Pending(), s.budget.Pending())
	}
}

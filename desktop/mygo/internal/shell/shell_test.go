package shell

import "testing"

func TestWindowOptionsPropagatesStateKey(t *testing.T) {
	mainShell := &Shell{opts: Options{Name: "dsh-trading", StateKey: "main"}}
	opts := mainShell.windowOptions("http://127.0.0.1:3456")
	if opts.StateKey != "main" {
		t.Errorf("StateKey = %q, want %q", opts.StateKey, "main")
	}
	if len(opts.Page.TrustedOrigins) != 1 || opts.Page.TrustedOrigins[0] != "http://127.0.0.1:3456" {
		t.Errorf("TrustedOrigins = %v, want [http://127.0.0.1:3456]", opts.Page.TrustedOrigins)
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

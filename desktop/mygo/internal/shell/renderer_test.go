package shell

import (
	"strings"
	"testing"

	"github.com/egoist/mygo"

	"github.com/dshtrading/desktop-mygo/internal/renderer"
)

func TestRendererLogKeepsTheLevelsTheHostLogCarries(t *testing.T) {
	s := &Shell{metrics: Metrics{BridgeCalls: map[string]int{}}}
	s.rendererLog(renderer.Entry{Level: "info", Message: "the GUI narrating itself"})
	s.rendererLog(renderer.Entry{Level: "debug", Message: "more noise"})
	s.rendererLog(renderer.Entry{Level: "log", Message: "more noise"})
	if len(s.logTail) != 0 {
		t.Fatalf("logTail = %v, want the quiet levels dropped", s.logTail)
	}
	s.rendererLog(renderer.Entry{Level: "warn", Message: "Failed to load plugins", Source: "app.js", Line: 7})
	if len(s.logTail) != 1 {
		t.Fatalf("logTail = %v, want one line", s.logTail)
	}
	want := "[renderer] warning app.js:7 Failed to load plugins"
	if s.logTail[0] != want {
		t.Errorf("logTail[0] = %q, want %q", s.logTail[0], want)
	}
}

func TestRendererLogMasksNothingItShouldNot(t *testing.T) {
	s := &Shell{metrics: Metrics{BridgeCalls: map[string]int{}}}
	s.rendererLog(renderer.Entry{Level: "error", Message: "request failed: /?token=deadbeef", Source: "app.js", Line: 1})
	if len(s.logTail) != 1 {
		t.Fatalf("logTail = %v, want one line", s.logTail)
	}
	if strings.Contains(s.logTail[0], "deadbeef") {
		t.Errorf("logTail[0] = %q, still carries the token", s.logTail[0])
	}
}

func TestOnConsoleMessageForwardsWarnAndErrorAndMasksTokens(t *testing.T) {
	s := &Shell{metrics: Metrics{BridgeCalls: map[string]int{}}}
	s.onConsoleMessage(mygo.ConsoleMessage{Level: mygo.ConsoleLog, Text: "log noise"})
	s.onConsoleMessage(mygo.ConsoleMessage{Level: mygo.ConsoleInfo, Text: "info noise"})
	s.onConsoleMessage(mygo.ConsoleMessage{Level: mygo.ConsoleDebug, Text: "debug noise"})
	if len(s.logTail) != 0 {
		t.Fatalf("logTail = %v, want quiet levels dropped", s.logTail)
	}
	s.onConsoleMessage(mygo.ConsoleMessage{Level: mygo.ConsoleWarn, Text: "slow tick", URL: "http://127.0.0.1:3456/app.js", Line: 12})
	s.onConsoleMessage(mygo.ConsoleMessage{Level: mygo.ConsoleError, Text: "Uncaught Error: bad", URL: "http://127.0.0.1:3456/app.js", Line: 34})
	s.onConsoleMessage(mygo.ConsoleMessage{Level: mygo.ConsoleError, Text: "failed /?token=secret123"})
	if len(s.logTail) != 3 {
		t.Fatalf("logTail length = %d, want 3: %v", len(s.logTail), s.logTail)
	}
	if want := "[renderer] warning http://127.0.0.1:3456/app.js:12 slow tick"; s.logTail[0] != want {
		t.Errorf("logTail[0] = %q, want %q", s.logTail[0], want)
	}
	if want := "[renderer] error http://127.0.0.1:3456/app.js:34 Uncaught Error: bad"; s.logTail[1] != want {
		t.Errorf("logTail[1] = %q, want %q", s.logTail[1], want)
	}
	if strings.Contains(s.logTail[2], "secret123") {
		t.Errorf("logTail[2] = %q, still carries the token", s.logTail[2])
	}
	if !strings.HasPrefix(s.logTail[2], "[renderer] error failed ") {
		t.Errorf("logTail[2] = %q, want error line without source", s.logTail[2])
	}
}

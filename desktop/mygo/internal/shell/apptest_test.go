package shell

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo/apptest"
)

func TestMain(m *testing.M) {
	os.Exit(apptest.Run(m))
}

func TestRevealLogUsesRevealItemAndLogsErrors(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "dsh-host.log")
	if err := os.WriteFile(logPath, []byte("ok\n"), 0o644); err != nil {
		t.Fatalf("WriteFile err = %v", err)
	}
	absPath, err := filepath.Abs(logPath)
	if err != nil {
		t.Fatalf("Abs err = %v", err)
	}

	s := &Shell{logName: logPath, metrics: Metrics{BridgeCalls: map[string]int{}}}
	svc := desktopService{shell: s}

	apptest.Reset()
	apptest.FailReveals(nil)
	if reply := svc.RevealLog(); reply != "ok" {
		t.Fatalf("RevealLog() = %q, want ok", reply)
	}
	if got := s.Metrics().BridgeCalls["revealLog"]; got != 1 {
		t.Errorf("BridgeCalls[revealLog] = %d, want 1", got)
	}
	if got := apptest.Revealed(); !slices.Equal(got, []string{absPath}) {
		t.Errorf("Revealed() = %v, want [%s]", got, absPath)
	}

	apptest.Reset()
	apptest.FailReveals(errors.New("finder unavailable"))
	t.Cleanup(func() { apptest.FailReveals(nil) })
	if reply := svc.RevealLog(); reply != "ok" {
		t.Fatalf("RevealLog() on failure = %q, want ok", reply)
	}
	if !slices.ContainsFunc(s.logTail, func(line string) bool {
		return strings.Contains(line, "[desktop] revealing log") && strings.Contains(line, "finder unavailable")
	}) {
		t.Errorf("logTail = %v, want revealing log failure mentioning finder unavailable", s.logTail)
	}

	apptest.Reset()
	apptest.FailReveals(nil)
	s.mu.Lock()
	s.logName = filepath.Join(t.TempDir(), "missing.log")
	s.logTail = nil
	s.mu.Unlock()
	if reply := svc.RevealLog(); reply != "ok" {
		t.Fatalf("RevealLog() on missing file = %q, want ok", reply)
	}
	if got := apptest.Revealed(); len(got) != 0 {
		t.Errorf("Revealed() on missing file = %v, want empty", got)
	}
	if !slices.ContainsFunc(s.logTail, func(line string) bool {
		return strings.Contains(line, "[desktop] revealing log")
	}) {
		t.Errorf("logTail = %v, want revealing log error for missing file", s.logTail)
	}
}

func TestOpenVCRedistDownloadOpensExternalURL(t *testing.T) {
	s := &Shell{metrics: Metrics{BridgeCalls: map[string]int{}}}
	apptest.Reset()
	if reply := (desktopService{shell: s}).OpenVCRedistDownload(); reply != "ok" {
		t.Fatalf("OpenVCRedistDownload() = %q, want ok", reply)
	}
	if got := apptest.OpenedURLs(); !slices.Equal(got, []string{vcRedistDownloadURL}) {
		t.Errorf("OpenedURLs() = %v, want [%s]", got, vcRedistDownloadURL)
	}
}

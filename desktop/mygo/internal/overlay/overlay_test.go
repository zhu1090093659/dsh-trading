package overlay

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/dshtrading/desktop-mygo/internal/launch"
)

func writeFixtureFile(t *testing.T, target, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatalf("MkdirAll(%s) err = %v", target, err)
	}
	if err := os.WriteFile(target, []byte(content), 0o644); err != nil {
		t.Fatalf("WriteFile(%s) err = %v", target, err)
	}
}

func makeBundled(t *testing.T, nodeVersion, host string) launch.RuntimePaths {
	t.Helper()
	resources := filepath.Join(t.TempDir(), "resources")
	paths := launch.ResolveRuntimePaths(resources)
	writeFixtureFile(t, paths.NodeBin, "#!/bin/sh\n")
	writeFixtureFile(t, filepath.Join(paths.NodeHome, ".node-version"), nodeVersion+"\n")
	writeFixtureFile(t, paths.HostBin, "console.log('bundled')\n")
	writeFixtureFile(t, filepath.Join(paths.ProfileSeed, "package.json"), `{"name":"dsh-profile-trading-web"}`)
	writeFixtureFile(t, paths.StampFile, `{"node":"`+nodeVersion+`","host":"`+host+`","profileHash":"bundled-hash"}`)
	return paths
}

func makeRelease(t *testing.T, home, tag, host string) string {
	t.Helper()
	dir := filepath.Join(RootDir(home), ReleasesDir, tag)
	writeFixtureFile(t, filepath.Join(dir, "host", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"), "console.log('overlay')\n")
	writeFixtureFile(t, filepath.Join(dir, "profile-trading", "package.json"), `{"name":"dsh-profile-trading-web"}`)
	writeFixtureFile(t, filepath.Join(dir, "VERSION.json"), `{"node":"v24.22.3","host":"`+host+`","profileHash":"overlay-hash"}`)
	return dir
}

func writeActiveRecord(t *testing.T, home string, rec Record) {
	t.Helper()
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		t.Fatalf("marshal err = %v", err)
	}
	writeFixtureFile(t, ActivePath(RootDir(home)), string(data))
}

func TestSelectUsesBundledWhenNoActiveOverlay(t *testing.T) {
	bundled := makeBundled(t, "v24.22.3", "@deepseek-ai/dsh@0.4.1-alpha.1")
	home := filepath.Join(t.TempDir(), "home-trading")

	got := Select(bundled, home, "0.12.5", nil)
	if got.Source != SourceBundled {
		t.Fatalf("Source = %q, want %q", got.Source, SourceBundled)
	}
	if got.Paths.HostBin != bundled.HostBin {
		t.Errorf("HostBin = %q, want %q", got.Paths.HostBin, bundled.HostBin)
	}
}

func TestSelectPendingVerifyAndPruneObsolete(t *testing.T) {
	bundled := makeBundled(t, "v24.22.3", "@deepseek-ai/dsh@0.4.1-alpha.1")
	home := filepath.Join(t.TempDir(), "home-trading")
	prevDir := makeRelease(t, home, "v0.12.6", "@deepseek-ai/dsh@0.4.5")
	nextDir := makeRelease(t, home, "v0.13.0", "@deepseek-ai/dsh@0.5.0")
	writeActiveRecord(t, home, Record{
		Schema: Schema, Version: "0.13.0", Tag: "v0.13.0", Host: "@deepseek-ai/dsh@0.5.0",
		NodeMajor: 24, MinNode: "24.0.0", RuntimeDir: "releases/v0.13.0", Status: StatusPending, BootAttempts: 0,
		Previous: &Record{
			Version: "0.12.6", Tag: "v0.12.6", Host: "@deepseek-ai/dsh@0.4.5",
			NodeMajor: 24, MinNode: "24.0.0", RuntimeDir: "releases/v0.12.6", Status: StatusVerified,
		},
	})

	chosen := Select(bundled, home, "0.12.5", nil)
	if chosen.Source != SourceOverlay {
		t.Fatalf("Source = %q, want %q", chosen.Source, SourceOverlay)
	}
	if chosen.Paths.NodeBin != bundled.NodeBin || chosen.Paths.Root != bundled.Root {
		t.Errorf("overlay must preserve bundled node & root: got %+v", chosen.Paths)
	}
	if chosen.Overlay == nil || chosen.Overlay.BootAttempts != 1 {
		t.Fatalf("BootAttempts = %+v, want 1", chosen.Overlay)
	}
	if !MarkVerified(home, "0.13.0", nil) {
		t.Fatal("MarkVerified = false, want true")
	}
	after := readActive(RootDir(home))
	if after == nil || after.Status != StatusVerified || after.BootAttempts != 0 || after.Previous != nil {
		t.Fatalf("verified active record = %+v, want verified with cleared previous", after)
	}
	if _, err := os.Stat(nextDir); err != nil {
		t.Errorf("active release removed unexpectedly: %v", err)
	}
	if _, err := os.Stat(prevDir); !os.IsNotExist(err) {
		t.Errorf("obsolete release %s should have been pruned", prevDir)
	}
}

func TestRollbackPendingRestoresPreviousVerifiedOverlay(t *testing.T) {
	bundled := makeBundled(t, "v24.22.3", "@deepseek-ai/dsh@0.4.1-alpha.1")
	home := filepath.Join(t.TempDir(), "home-trading")
	prevDir := makeRelease(t, home, "v0.13.0", "@deepseek-ai/dsh@0.5.0")
	badDir := makeRelease(t, home, "v0.14.0", "@deepseek-ai/dsh@0.6.0")
	writeActiveRecord(t, home, Record{
		Schema: Schema, Version: "0.14.0", Tag: "v0.14.0", Host: "@deepseek-ai/dsh@0.6.0",
		NodeMajor: 24, RuntimeDir: "releases/v0.14.0", Status: StatusPending, BootAttempts: 1,
		Previous: &Record{
			Version: "0.13.0", Tag: "v0.13.0", Host: "@deepseek-ai/dsh@0.5.0",
			NodeMajor: 24, RuntimeDir: "releases/v0.13.0", Status: StatusVerified,
		},
	})

	res := RollbackPending(home, "0.14.0", "host crashed", nil)
	if !res.RolledBack || res.Target != "previous" || res.Version != "0.13.0" {
		t.Fatalf("RollbackPending = %+v, want previous 0.13.0", res)
	}
	if _, err := os.Stat(badDir); !os.IsNotExist(err) {
		t.Errorf("failed release dir %s was not removed", badDir)
	}
	if _, err := os.Stat(prevDir); err != nil {
		t.Errorf("previous release dir %s missing: %v", prevDir, err)
	}
	next := Select(bundled, home, "0.12.5", nil)
	if next.Source != SourceOverlay || next.Overlay == nil || next.Overlay.Version != "0.13.0" {
		t.Fatalf("Select after rollback = %+v, want overlay 0.13.0", next)
	}
}

func TestSelectRejectsExhaustedNodeMismatchTraversalAndSuperseded(t *testing.T) {
	bundled := makeBundled(t, "v24.22.3", "@deepseek-ai/dsh@0.4.1-alpha.1")

	hExhausted := filepath.Join(t.TempDir(), "h1-trading")
	makeRelease(t, hExhausted, "v0.13.0", "@deepseek-ai/dsh@0.5.0")
	writeActiveRecord(t, hExhausted, Record{
		Schema: Schema, Version: "0.13.0", Tag: "v0.13.0", Host: "@deepseek-ai/dsh@0.5.0",
		NodeMajor: 24, RuntimeDir: "releases/v0.13.0", Status: StatusPending, BootAttempts: MaxPendingBootAttempts,
	})
	if got := Select(bundled, hExhausted, "0.12.5", nil); got.Source != SourceBundled {
		t.Errorf("exhausted Source = %q, want bundled", got.Source)
	}

	hNode := filepath.Join(t.TempDir(), "h2-trading")
	makeRelease(t, hNode, "v0.13.0", "@deepseek-ai/dsh@0.5.0")
	writeActiveRecord(t, hNode, Record{
		Schema: Schema, Version: "0.13.0", Tag: "v0.13.0", Host: "@deepseek-ai/dsh@0.5.0",
		NodeMajor: 26, RuntimeDir: "releases/v0.13.0", Status: StatusVerified,
	})
	if got := Select(bundled, hNode, "0.12.5", nil); got.Source != SourceBundled {
		t.Errorf("node mismatch Source = %q, want bundled", got.Source)
	}

	hTraversal := filepath.Join(t.TempDir(), "h3-trading")
	writeActiveRecord(t, hTraversal, Record{
		Schema: Schema, Version: "0.13.0", Tag: "v0.13.0", Host: "@deepseek-ai/dsh@0.5.0",
		NodeMajor: 24, RuntimeDir: "../escape", Status: StatusVerified,
	})
	if got := Select(bundled, hTraversal, "0.12.5", nil); got.Source != SourceBundled {
		t.Errorf("traversal Source = %q, want bundled", got.Source)
	}

	hSuperseded := filepath.Join(t.TempDir(), "h4-trading")
	relDir := makeRelease(t, hSuperseded, "v0.13.0", "@deepseek-ai/dsh@0.5.0")
	writeActiveRecord(t, hSuperseded, Record{
		Schema: Schema, Version: "0.13.0", Tag: "v0.13.0", Host: "@deepseek-ai/dsh@0.5.0",
		NodeMajor: 24, RuntimeDir: "releases/v0.13.0", Status: StatusVerified,
	})
	got := Select(bundled, hSuperseded, "0.13.1", nil)
	if got.Source != SourceBundled || !got.Superseded {
		t.Fatalf("superseded Select = %+v, want bundled + superseded", got)
	}
	if _, err := os.Stat(relDir); !os.IsNotExist(err) {
		t.Errorf("superseded release %s should be cleaned up", relDir)
	}
}

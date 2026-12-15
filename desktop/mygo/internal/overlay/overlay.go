// Package overlay resolves and health-guards user-writable desktop runtime overlays.
package overlay

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/dshtrading/desktop-mygo/internal/launch"
)

const (
	Schema                 = 1
	DirName                = "runtime"
	ReleasesDir            = "releases"
	ActiveFile             = "active.json"
	MaxPendingBootAttempts = 2

	SourceBundled = "bundled"
	SourceOverlay = "overlay"

	StatusPending  = "pending"
	StatusVerified = "verified"
)

var (
	hostSpecRe = regexp.MustCompile(`^@deepseek-ai/dsh@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$`)
	semverRe   = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$`)
	digitsRe   = regexp.MustCompile(`^\d+$`)
	winDriveRe = regexp.MustCompile(`^[a-zA-Z]:`)
)

type Record struct {
	Schema       int     `json:"schema"`
	Version      string  `json:"version"`
	Tag          string  `json:"tag"`
	Host         string  `json:"host"`
	NodeMajor    int     `json:"nodeMajor"`
	MinNode      string  `json:"minNode,omitempty"`
	RuntimeDir   string  `json:"runtimeDir"`
	Status       string  `json:"status"`
	BootAttempts int     `json:"bootAttempts"`
	InstalledAt  string  `json:"installedAt,omitempty"`
	Previous     *Record `json:"previous,omitempty"`
}

type Selection struct {
	Paths          launch.RuntimePaths
	Source         string
	Overlay        *Record
	OverlayRoot    string
	Superseded     bool
	RolledBackFrom string
}

type RollbackResult struct {
	RolledBack bool
	Target     string
	Version    string
}

type SemVer struct {
	Major int
	Minor int
	Patch int
	Pre   []string
}

type versionStamp struct {
	Host string `json:"host"`
}

func RootDir(home string) string           { return filepath.Join(home, DirName) }
func ActivePath(overlayRoot string) string { return filepath.Join(overlayRoot, ActiveFile) }

func ParseSemver(raw string) (SemVer, bool) {
	m := semverRe.FindStringSubmatch(strings.TrimSpace(raw))
	if m == nil {
		return SemVer{}, false
	}
	major, err1 := strconv.Atoi(m[1])
	minor, err2 := strconv.Atoi(m[2])
	patch, err3 := strconv.Atoi(m[3])
	if err1 != nil || err2 != nil || err3 != nil {
		return SemVer{}, false
	}
	var pre []string
	if m[4] != "" {
		pre = strings.Split(m[4], ".")
	}
	return SemVer{Major: major, Minor: minor, Patch: patch, Pre: pre}, true
}

func compareIdentifiers(a, b string) int {
	aNum := digitsRe.MatchString(a)
	bNum := digitsRe.MatchString(b)
	if aNum && bNum {
		ai, _ := strconv.Atoi(a)
		bi, _ := strconv.Atoi(b)
		if ai < bi {
			return -1
		}
		if ai > bi {
			return 1
		}
		return 0
	}
	if aNum {
		return -1
	}
	if bNum {
		return 1
	}
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

func CompareSemver(a, b SemVer) int {
	if a.Major != b.Major {
		if a.Major < b.Major {
			return -1
		}
		return 1
	}
	if a.Minor != b.Minor {
		if a.Minor < b.Minor {
			return -1
		}
		return 1
	}
	if a.Patch != b.Patch {
		if a.Patch < b.Patch {
			return -1
		}
		return 1
	}
	if len(a.Pre) == 0 && len(b.Pre) == 0 {
		return 0
	}
	if len(a.Pre) == 0 {
		return 1
	}
	if len(b.Pre) == 0 {
		return -1
	}
	n := len(a.Pre)
	if len(b.Pre) > n {
		n = len(b.Pre)
	}
	for i := 0; i < n; i++ {
		if i >= len(a.Pre) {
			return -1
		}
		if i >= len(b.Pre) {
			return 1
		}
		if diff := compareIdentifiers(a.Pre[i], b.Pre[i]); diff != 0 {
			return diff
		}
	}
	return 0
}

func ReadBundledNodeVersion(nodeHome string) string {
	data, err := os.ReadFile(filepath.Join(nodeHome, ".node-version"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func IsNodeCompatible(bundledNodeRaw string, nodeMajor int, minNode string) bool {
	bundled, ok := ParseSemver(bundledNodeRaw)
	if !ok || nodeMajor <= 0 || bundled.Major != nodeMajor {
		return false
	}
	if trimmed := strings.TrimSpace(minNode); trimmed != "" {
		minVer, ok := ParseSemver(trimmed)
		if !ok || CompareSemver(bundled, minVer) < 0 {
			return false
		}
	}
	return true
}

func ResolveSafeReleaseDir(overlayRoot, runtimeDir string) (string, bool) {
	trimmed := strings.TrimSpace(runtimeDir)
	if trimmed == "" {
		return "", false
	}
	norm := strings.ReplaceAll(trimmed, `\`, "/")
	if filepath.IsAbs(trimmed) || strings.HasPrefix(norm, "/") || strings.Contains(norm, "..") || winDriveRe.MatchString(norm) {
		return "", false
	}
	releasesRoot, err := filepath.Abs(filepath.Join(overlayRoot, ReleasesDir))
	if err != nil {
		return "", false
	}
	candidate, err := filepath.Abs(filepath.Join(overlayRoot, filepath.FromSlash(norm)))
	if err != nil {
		return "", false
	}
	prefix := releasesRoot + string(filepath.Separator)
	if !strings.HasPrefix(candidate, prefix) {
		return "", false
	}
	return candidate, true
}

func isRegularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func readActive(overlayRoot string) *Record {
	data, err := os.ReadFile(ActivePath(overlayRoot))
	if err != nil {
		return nil
	}
	var rec Record
	if json.Unmarshal(data, &rec) != nil {
		return nil
	}
	return &rec
}

func writeActiveAtomic(overlayRoot string, rec *Record) error {
	target := ActivePath(overlayRoot)
	if rec == nil {
		if err := os.Remove(target); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	if err := os.MkdirAll(overlayRoot, 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp-%d-%d", target, os.Getpid(), time.Now().UnixNano())
	if err := os.WriteFile(tmp, append(data, '\n'), 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func overlayPaths(bundled launch.RuntimePaths, releaseDir string) launch.RuntimePaths {
	hostModules := filepath.Join(releaseDir, "host", "node_modules")
	return launch.RuntimePaths{
		Root:        bundled.Root,
		NodeHome:    bundled.NodeHome,
		NodeBin:     bundled.NodeBin,
		HostModules: hostModules,
		HostBin:     filepath.Join(hostModules, filepath.FromSlash("@deepseek-ai/dsh/lib/bin.js")),
		ProfileSeed: filepath.Join(releaseDir, "profile-trading"),
		StampFile:   filepath.Join(releaseDir, "VERSION.json"),
	}
}

func validateEntry(entry *Record, overlayRoot, bundledNode string) (string, string) {
	if entry == nil {
		return "", "malformed overlay entry"
	}
	if _, ok := ParseSemver(entry.Version); !ok {
		return "", "invalid version"
	}
	if strings.TrimSpace(entry.Tag) == "" {
		return "", "missing tag"
	}
	if !hostSpecRe.MatchString(strings.TrimSpace(entry.Host)) {
		return "", "invalid host specifier"
	}
	if entry.Status != StatusPending && entry.Status != StatusVerified {
		return "", fmt.Sprintf("unsupported status %q", entry.Status)
	}
	if entry.Status == StatusPending && entry.BootAttempts >= MaxPendingBootAttempts {
		return "", fmt.Sprintf("trial boot budget exhausted (%d/%d)", entry.BootAttempts, MaxPendingBootAttempts)
	}
	if !IsNodeCompatible(bundledNode, entry.NodeMajor, entry.MinNode) {
		return "", fmt.Sprintf("bundled node %q incompatible with nodeMajor=%d minNode=%q", bundledNode, entry.NodeMajor, entry.MinNode)
	}
	releaseDir, ok := ResolveSafeReleaseDir(overlayRoot, entry.RuntimeDir)
	if !ok {
		return "", "unsafe runtimeDir path"
	}
	hostBin := filepath.Join(releaseDir, "host", "node_modules", filepath.FromSlash("@deepseek-ai/dsh/lib/bin.js"))
	if !isRegularFile(hostBin) {
		return "", "missing host entrypoint"
	}
	if !isRegularFile(filepath.Join(releaseDir, "profile-trading", "package.json")) {
		return "", "missing profile-trading/package.json"
	}
	stampBytes, err := os.ReadFile(filepath.Join(releaseDir, "VERSION.json"))
	if err != nil {
		return "", "VERSION.json missing"
	}
	var stamp versionStamp
	if json.Unmarshal(stampBytes, &stamp) != nil || strings.TrimSpace(stamp.Host) != strings.TrimSpace(entry.Host) {
		return "", "VERSION.json host mismatch"
	}
	return releaseDir, ""
}

func stripPrevious(entry *Record) *Record {
	return &Record{
		Schema:       Schema,
		Version:      entry.Version,
		Tag:          entry.Tag,
		Host:         strings.TrimSpace(entry.Host),
		NodeMajor:    entry.NodeMajor,
		MinNode:      strings.TrimSpace(entry.MinNode),
		RuntimeDir:   entry.RuntimeDir,
		Status:       StatusVerified,
		BootAttempts: 0,
		InstalledAt:  entry.InstalledAt,
	}
}

func pruneObsoleteReleases(overlayRoot string, keepDirs []string, log func(string)) {
	releasesRoot := filepath.Join(overlayRoot, ReleasesDir)
	entries, err := os.ReadDir(releasesRoot)
	if err != nil {
		return
	}
	keep := make(map[string]bool, len(keepDirs))
	for _, dir := range keepDirs {
		if abs, err := filepath.Abs(dir); err == nil {
			keep[abs] = true
		}
	}
	var removed []string
	for _, entry := range entries {
		full, err := filepath.Abs(filepath.Join(releasesRoot, entry.Name()))
		if err != nil || keep[full] {
			continue
		}
		if err := os.RemoveAll(full); err != nil {
			logf(log, "[desktop] failed to prune obsolete runtime overlay %s: %v", entry.Name(), err)
			continue
		}
		removed = append(removed, entry.Name())
	}
	if len(removed) > 0 {
		logf(log, "[desktop] pruned obsolete runtime overlay(s): %s", strings.Join(removed, ", "))
	}
}

func logf(log func(string), format string, args ...any) {
	if log != nil {
		log(fmt.Sprintf(format, args...))
	}
}

func Select(bundled launch.RuntimePaths, home, bundledAppVersion string, log func(string)) Selection {
	overlayRoot := RootDir(home)
	active := readActive(overlayRoot)
	if active == nil || active.Schema != Schema {
		return Selection{Paths: bundled, Source: SourceBundled, OverlayRoot: overlayRoot}
	}

	bundledVer, bOK := ParseSemver(bundledAppVersion)
	activeVer, aOK := ParseSemver(active.Version)
	if bOK && aOK && CompareSemver(bundledVer, activeVer) >= 0 {
		logf(log, "[desktop] bundled app %s supersedes runtime overlay %s; using bundled runtime", bundledAppVersion, active.Version)
		_ = writeActiveAtomic(overlayRoot, nil)
		pruneObsoleteReleases(overlayRoot, nil, log)
		return Selection{Paths: bundled, Source: SourceBundled, OverlayRoot: overlayRoot, Superseded: true}
	}

	nodeVer := ReadBundledNodeVersion(bundled.NodeHome)
	if releaseDir, reason := validateEntry(active, overlayRoot, nodeVer); reason == "" {
		effective := *active
		if effective.Status == StatusPending {
			effective.BootAttempts++
			if err := writeActiveAtomic(overlayRoot, &effective); err != nil {
				logf(log, "[desktop] failed to persist overlay trial attempt; falling back to bundled runtime: %v", err)
				return Selection{Paths: bundled, Source: SourceBundled, OverlayRoot: overlayRoot}
			}
			logf(log, "[desktop] trying pending runtime overlay %s (%s, attempt %d/%d)", effective.Version, effective.Host, effective.BootAttempts, MaxPendingBootAttempts)
		} else {
			logf(log, "[desktop] using verified runtime overlay %s (%s)", effective.Version, effective.Host)
		}
		return Selection{
			Paths:       overlayPaths(bundled, releaseDir),
			Source:      SourceOverlay,
			Overlay:     &effective,
			OverlayRoot: overlayRoot,
		}
	} else {
		logf(log, "[desktop] runtime overlay %s rejected (%s); attempting fallback", active.Version, reason)
	}

	failedDir, _ := ResolveSafeReleaseDir(overlayRoot, active.RuntimeDir)
	if active.Previous != nil && active.Previous.Status == StatusVerified {
		if prevDir, reason := validateEntry(active.Previous, overlayRoot, nodeVer); reason == "" {
			promoted := stripPrevious(active.Previous)
			_ = writeActiveAtomic(overlayRoot, promoted)
			if failedDir != "" && failedDir != prevDir {
				_ = os.RemoveAll(failedDir)
			}
			logf(log, "[desktop] rolled back runtime overlay to verified %s (%s)", promoted.Version, promoted.Host)
			return Selection{
				Paths:          overlayPaths(bundled, prevDir),
				Source:         SourceOverlay,
				Overlay:        promoted,
				OverlayRoot:    overlayRoot,
				RolledBackFrom: active.Version,
			}
		}
	}

	_ = writeActiveAtomic(overlayRoot, nil)
	pruneObsoleteReleases(overlayRoot, nil, log)
	logf(log, "[desktop] fell back to bundled runtime")
	return Selection{Paths: bundled, Source: SourceBundled, OverlayRoot: overlayRoot, RolledBackFrom: active.Version}
}

func MarkVerified(home, expectedVersion string, log func(string)) bool {
	overlayRoot := RootDir(home)
	active := readActive(overlayRoot)
	if active == nil || active.Schema != Schema || active.Version != expectedVersion {
		return false
	}
	keepDir, ok := ResolveSafeReleaseDir(overlayRoot, active.RuntimeDir)
	if active.Status != StatusVerified || active.Previous != nil || active.BootAttempts != 0 {
		verified := stripPrevious(active)
		if err := writeActiveAtomic(overlayRoot, verified); err != nil {
			logf(log, "[desktop] failed to mark runtime overlay verified: %v", err)
			return false
		}
		logf(log, "[desktop] verified runtime overlay %s (%s)", verified.Version, verified.Host)
	}
	if ok {
		pruneObsoleteReleases(overlayRoot, []string{keepDir}, log)
	}
	return true
}

func RollbackPending(home, failedVersion, reason string, log func(string)) RollbackResult {
	overlayRoot := RootDir(home)
	active := readActive(overlayRoot)
	if active == nil || active.Schema != Schema || active.Version != failedVersion || active.Status != StatusPending {
		return RollbackResult{RolledBack: false}
	}
	logf(log, "[desktop] pending runtime overlay %s failed during startup (%s); rolling back", failedVersion, reason)
	failedDir, _ := ResolveSafeReleaseDir(overlayRoot, active.RuntimeDir)
	var prevDir string
	if active.Previous != nil && active.Previous.Status == StatusVerified {
		prevDir, _ = ResolveSafeReleaseDir(overlayRoot, active.Previous.RuntimeDir)
	}
	if failedDir != "" && failedDir != prevDir {
		_ = os.RemoveAll(failedDir)
	}
	if active.Previous != nil && active.Previous.Status == StatusVerified && prevDir != "" {
		if info, err := os.Stat(prevDir); err == nil && info.IsDir() {
			promoted := stripPrevious(active.Previous)
			if err := writeActiveAtomic(overlayRoot, promoted); err == nil {
				logf(log, "[desktop] restored previous verified runtime overlay %s", promoted.Version)
				return RollbackResult{RolledBack: true, Target: "previous", Version: promoted.Version}
			}
		}
	}
	_ = writeActiveAtomic(overlayRoot, nil)
	logf(log, "[desktop] restored bundled runtime after failed overlay trial")
	return RollbackResult{RolledBack: true, Target: SourceBundled}
}

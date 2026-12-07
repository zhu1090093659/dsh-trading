// Package profile seeds the trading-web profile of a DSH home from the desktop payload.
package profile

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	SeedMarker     = ".dsh-desktop-seed.json"
	PatchLayer     = "cordis.patch.yml"
	seedTimeFormat = "2006-01-02T15:04:05.000Z"
)

var reseedDrops = []string{"node_modules", "package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"}

type Stamp struct {
	Node        string `json:"node"`
	Host        string `json:"host"`
	ProfileHash string `json:"profileHash"`
	WebAll      string `json:"webAll"`
}

type Action string

const (
	Seed   Action = "seed"
	Reseed Action = "reseed"
	Leave  Action = "leave"
)

type Marker struct {
	Stamp      string `json:"stamp"`
	SeededAt   string `json:"seededAt"`
	AppVersion string `json:"appVersion,omitempty"`
}

func readJSON[T any](path string) *T {
	data, err := os.ReadFile(path)
	var out T
	if err != nil || json.Unmarshal(data, &out) != nil {
		return nil
	}
	return &out
}

func ReadStamp(path string) *Stamp   { return readJSON[Stamp](path) }
func ReadMarker(path string) *Marker { return readJSON[Marker](path) }

func StampText(stamp *Stamp) string {
	if stamp == nil {
		return "unknown"
	}
	content := stamp.ProfileHash
	if content == "" {
		content = stamp.WebAll
	}
	return strings.Join([]string{stamp.Node, stamp.Host, content}, " / ")
}

func Decide(profileDir, stamp string) Action {
	if _, err := os.Stat(filepath.Join(profileDir, "package.json")); err != nil {
		return Seed
	}
	if m := ReadMarker(filepath.Join(profileDir, SeedMarker)); m == nil || m.Stamp == stamp {
		return Leave
	}
	return Reseed
}

func Apply(seedDir, profileDir string, action Action, stamp, appVersion string) error {
	if action == Leave {
		return nil
	}
	manifest := filepath.Join(seedDir, "package.json")
	if info, err := os.Stat(manifest); err != nil || info.IsDir() {
		return fmt.Errorf("bundled profile seed is missing: %s", manifest)
	}
	if action == Reseed {
		for _, name := range reseedDrops {
			if err := os.RemoveAll(filepath.Join(profileDir, name)); err != nil {
				return fmt.Errorf("clearing %s of the seeded profile: %w", name, err)
			}
		}
	}
	if err := os.MkdirAll(profileDir, 0o755); err != nil {
		return err
	}
	err := filepath.WalkDir(seedDir, func(src string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(seedDir, src)
		if err != nil || rel == "." {
			return err
		}
		if action == Reseed && strings.HasPrefix(rel, PatchLayer) {
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		dst := filepath.Join(profileDir, rel)
		switch {
		case entry.IsDir():
			return os.MkdirAll(dst, 0o755)
		case entry.Type()&os.ModeSymlink != 0:
			return fmt.Errorf("profile seed contains a symlink: %s", rel)
		case !entry.Type().IsRegular():
			return fmt.Errorf("profile seed contains an unsupported entry: %s", rel)
		}
		info, err := os.Stat(src)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(src)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return err
		}
		return os.WriteFile(dst, data, info.Mode().Perm())
	})
	if err != nil {
		return err
	}
	data, err := json.MarshalIndent(Marker{stamp, time.Now().UTC().Format(seedTimeFormat), appVersion}, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(profileDir, SeedMarker), append(data, '\n'), 0o644)
}

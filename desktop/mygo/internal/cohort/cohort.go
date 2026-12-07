// Package cohort normalizes the live profile's core @deepseek-ai packages onto the bundled runtime.
package cohort

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	Scope     = "@deepseek-ai"
	walkDepth = 6
)

type Result struct {
	Relinked []string
	Failed   []string
}

type entry struct{ pkg, path string }

func Normalize(profileDir, hostModulesDir string, log func(string)) Result {
	res := Result{Relinked: []string{}, Failed: []string{}}
	root, scopeDir := filepath.Join(profileDir, "node_modules"), filepath.Join(hostModulesDir, Scope)
	if !pathKind(root, true) || !pathKind(scopeDir, true) {
		return res
	}
	for _, found := range collectCorePackages(root, 0) {
		bundled := filepath.Join(scopeDir, found.pkg)
		if !pathKind(filepath.Join(bundled, "package.json"), false) || sameResolved(found.path, bundled) {
			continue
		}
		if err := relink(bundled, found.path); err != nil {
			res.Failed = append(res.Failed, found.path)
			if log != nil {
				log(fmt.Sprintf("[desktop] core package relink failed: %s (%v)", found.path, err))
			}
			continue
		}
		res.Relinked = append(res.Relinked, found.path)
	}
	return res
}

func collectCorePackages(root string, depth int) []entry {
	if depth > walkDepth {
		return nil
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	var found []entry
	for _, child := range entries {
		p := filepath.Join(root, child.Name())
		isLink := child.Type()&os.ModeSymlink != 0
		if child.Name() == Scope {
			if pkgs, err := os.ReadDir(p); err == nil {
				for _, pkg := range pkgs {
					if pkg.IsDir() || pkg.Type()&os.ModeSymlink != 0 {
						found = append(found, entry{pkg.Name(), filepath.Join(p, pkg.Name())})
					}
				}
			}
			continue
		}
		if isLink || !child.IsDir() {
			continue
		}
		if strings.HasPrefix(child.Name(), "@") {
			if scoped, err := os.ReadDir(p); err == nil {
				for _, pkg := range scoped {
					if pkg.IsDir() && pkg.Type()&os.ModeSymlink == 0 {
						found = append(found, collectCorePackages(filepath.Join(p, pkg.Name(), "node_modules"), depth+1)...)
					}
				}
			}
			continue
		}
		found = append(found, collectCorePackages(filepath.Join(p, "node_modules"), depth+1)...)
	}
	return found
}

func relink(bundled, dst string) error {
	if err := os.RemoveAll(dst); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	return os.Symlink(bundled, dst)
}

func sameResolved(a, b string) bool {
	ra, errA := filepath.EvalSymlinks(a)
	rb, errB := filepath.EvalSymlinks(b)
	return errA == nil && errB == nil && ra == rb
}

func pathKind(p string, wantDir bool) bool {
	info, err := os.Stat(p)
	return err == nil && info.IsDir() == wantDir
}

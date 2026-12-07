// Package preflight decides whether this machine can show the shell's WebView2 window.
package preflight

import (
	"cmp"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

const (
	Download   = "https://go.microsoft.com/fwlink/p/?LinkId=2124703"
	browserExe = "msedgewebview2.exe"
	clientDir  = "EBWebView"
	clientDLL  = "EmbeddedBrowserWebView.dll"
)

type Roots struct{ Fixed, Machine, User string }

func RootsFor(getenv func(string) string) Roots {
	join := func(base string) string {
		if base == "" {
			return ""
		}
		return filepath.Join(base, "Microsoft", "EdgeWebView", "Application")
	}
	return Roots{getenv("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER"), join(getenv("ProgramFiles(x86)")), join(getenv("LOCALAPPDATA"))}
}

func Locate(roots Roots) (string, bool) {
	if roots.Fixed != "" {
		if runtimeAt(roots.Fixed) {
			return roots.Fixed, true
		}
		return "", false
	}
	for _, root := range []string{roots.Machine, roots.User} {
		if dir := newestRuntime(root); dir != "" {
			return dir, true
		}
	}
	return "", false
}

func newestRuntime(root string) string {
	entries, err := os.ReadDir(root)
	if err != nil {
		return ""
	}
	newest, newestVer := "", []int(nil)
	for _, e := range entries {
		dir := filepath.Join(root, e.Name())
		if !e.IsDir() || !runtimeAt(dir) {
			continue
		}
		if ver := parseVersion(e.Name()); newest == "" || compareVersions(ver, newestVer) > 0 {
			newest, newestVer = dir, ver
		}
	}
	return newest
}

func runtimeAt(dir string) bool {
	_, err1 := os.Stat(filepath.Join(dir, browserExe))
	_, err2 := os.Stat(filepath.Join(dir, clientDir, archDir(), clientDLL))
	return err1 == nil && err2 == nil
}

func archDir() string {
	return map[string]string{"arm64": "arm64", "386": "x86"}[runtime.GOARCH] + map[bool]string{true: "x64"}[runtime.GOARCH != "arm64" && runtime.GOARCH != "386"]
}

func parseVersion(name string) []int {
	parts := strings.Split(name, ".")
	ver := make([]int, len(parts))
	for i, part := range parts {
		n, err := strconv.Atoi(part)
		if err != nil {
			return nil
		}
		ver[i] = n
	}
	return ver
}

func compareVersions(a, b []int) int {
	for i := range max(len(a), len(b)) {
		var x, y int
		if i < len(a) {
			x = a[i]
		}
		if i < len(b) {
			y = b[i]
		}
		if c := cmp.Compare(x, y); c != 0 {
			return c
		}
	}
	return 0
}

func MissingLine(roots Roots) string {
	var searched []string
	if roots.Fixed != "" {
		searched = append(searched, "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER="+roots.Fixed)
	}
	for _, dir := range []string{roots.Machine, roots.User} {
		if dir != "" {
			searched = append(searched, dir)
		}
	}
	where := " in any install location this machine names"
	if len(searched) > 0 {
		where = " under " + strings.Join(searched, ", ")
	}
	return "the Microsoft Edge WebView2 Runtime is missing: no " + browserExe +
		" with " + filepath.Join(clientDir, archDir(), clientDLL) + where + "; it comes from " + Download
}

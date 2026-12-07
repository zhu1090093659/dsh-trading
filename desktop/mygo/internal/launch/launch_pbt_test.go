package launch

import (
	"fmt"
	"math/rand/v2"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Go-side deterministic property tests mirroring desktop bugs BUG-108, BUG-124, BUG-281, BUG-298, BUG-303.

func randChars(rng *rand.Rand, alphabet string, minLen, maxLen int) string {
	n := minLen + rng.IntN(maxLen-minLen+1)
	b := make([]byte, n)
	for i := range b {
		b[i] = alphabet[rng.IntN(len(alphabet))]
	}
	return string(b)
}

func TestFileURLForWindowsAndPosixProperty_BUG108(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x5eed1234, 0x108))
	drives := []string{"C", "D", "E", "Z"}
	for i := range 120 {
		seg1 := randChars(rng, "abcXYZ012 _-", 1, 10)
		seg2 := randChars(rng, "abc012", 1, 8)
		winPath := drives[rng.IntN(len(drives))] + `:\` + seg1 + `\` + seg2 + `\hook.mjs`
		winURL := fileURLFor("windows", winPath)
		if !strings.HasPrefix(winURL, "file:///") || strings.Contains(winURL, `\`) {
			t.Fatalf("run %d: invalid windows file URL for %q -> %q", i, winPath, winURL)
		}
		posixPath := "/" + seg1 + "/" + seg2 + "/hook.mjs"
		posixURL := fileURLFor("linux", posixPath)
		if !strings.HasPrefix(posixURL, "file:///") {
			t.Fatalf("run %d: invalid posix file URL for %q -> %q", i, posixPath, posixURL)
		}
	}
}

func TestSelectDshHomeProperty_BUG124_BUG281(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x5eed1234, 0x281))
	for i := range 120 {
		user := randChars(rng, "abcdefghijklmnopqrstuvwxyz0123456789", 2, 10)
		homeDir := filepath.Join("/home", user)
		// Unset/blank always resolves to ~/.dsh-trading (BUG-124)
		blanks := []string{"", " ", "   ", "\t\n"}
		rawBlank := blanks[rng.IntN(len(blanks))]
		selBlank := SelectDshHome(func(string) string { return rawBlank }, homeDir)
		if selBlank.Home != filepath.Join(homeDir, ".dsh-trading") || selBlank.Ignored != "" {
			t.Fatalf("run %d: blank DSH_HOME=%q -> %+v", i, rawBlank, selBlank)
		}
		// Non-trading explicit home is ignored; trading home is honored with ~ expansion (BUG-281)
		leaf := randChars(rng, "abcdefghijklmnopqrstuvwxyz", 2, 10)
		isTrading := rng.IntN(2) == 0
		prefix := []string{"", "~/", `~\`, "/opt/"}[rng.IntN(4)]
		name := leaf + "-plain"
		if isTrading {
			name = leaf + "-trading"
		}
		raw := "  " + prefix + name + "  "
		sel := SelectDshHome(func(string) string { return raw }, homeDir)
		if !isTrading {
			if sel.Home != filepath.Join(homeDir, ".dsh-trading") || sel.Ignored != strings.TrimSpace(raw) {
				t.Fatalf("run %d: non-trading %q -> %+v", i, raw, sel)
			}
		} else {
			if sel.Ignored != "" || !strings.Contains(sel.Home, "-trading") {
				t.Fatalf("run %d: trading %q -> %+v", i, raw, sel)
			}
		}
	}
}

func TestParseTokenURLAndMaskProperty_BUG298(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x5eed1234, 0x298))
	for i := range 120 {
		port := 1024 + rng.IntN(60000)
		tok := randChars(rng, "0123456789abcdef", 12, 32)
		want := fmt.Sprintf("http://127.0.0.1:%d/?token=%s", port, tok)
		line := TokenLinePrefix + want
		if rng.IntN(2) == 0 {
			line += fmt.Sprintf(" (LAN: http://192.168.1.%d:%d/?token=%s)", 2+rng.IntN(200), port, tok)
		}
		got, ok := ParseTokenURL(line)
		if !ok || got != want {
			t.Fatalf("run %d: ParseTokenURL(%q) = (%q, %v), want (%q, true)", i, line, got, ok, want)
		}
		masked := MaskText(line)
		if strings.Contains(masked, tok) {
			t.Fatalf("run %d: MaskText leaked token %q in %q", i, tok, masked)
		}
	}
}

func TestFormatExitLineProperty_BUG303(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x5eed1234, 0x303))
	for i := range 100 {
		codeVal := rng.IntN(255)
		var code *int
		if rng.IntN(2) == 0 {
			code = &codeVal
		}
		sig := []string{"", "SIGTERM", "SIGKILL"}[rng.IntN(3)]
		byShell := rng.IntN(2) == 0
		elapsed := time.Duration(rng.IntN(60000)-5000) * time.Millisecond
		line := FormatExitLine(code, sig, byShell, elapsed, "diag")
		wantInit := "initiatedBy=host"
		if byShell {
			wantInit = "initiatedBy=shell"
		}
		if !strings.Contains(line, wantInit) {
			t.Fatalf("run %d: missing %q in %q", i, wantInit, line)
		}
		hasAfter := strings.Contains(line, "after=")
		if hasAfter != (elapsed > 0) {
			t.Fatalf("run %d: elapsed=%v hasAfter=%v in %q", i, elapsed, hasAfter, line)
		}
	}
}

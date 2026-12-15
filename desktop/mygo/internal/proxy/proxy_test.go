package proxy

import (
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseMacScutilExtractsHTTPHTTPSAndExceptions(t *testing.T) {
	raw := `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  ExcludeSimpleHostnames : 1
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
}`
	got := ParseMacScutil(raw)
	if got.Source != "macos-scutil" || got.HTTPProxy != "http://127.0.0.1:7890" || got.HTTPSProxy != "http://127.0.0.1:7890" {
		t.Fatalf("ParseMacScutil = %+v", got)
	}
	if !strings.Contains(got.NoProxy, "*.local") || !strings.Contains(got.NoProxy, "<local>") {
		t.Errorf("NoProxy = %q, want exceptions + <local>", got.NoProxy)
	}
}

func TestParseWindowsRegHandlesEnabledAndDisabledProxy(t *testing.T) {
	enabled := `HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
    ProxyOverride    REG_SZ    localhost;127.*;<local>`
	got := ParseWindowsReg(enabled)
	if got.Source != "windows-registry" || got.HTTPSProxy != "http://127.0.0.1:7890" {
		t.Fatalf("ParseWindowsReg(enabled) = %+v", got)
	}
	disabled := `    ProxyEnable    REG_DWORD    0x0`
	if off := ParseWindowsReg(disabled); off.Source != "none" {
		t.Fatalf("ParseWindowsReg(disabled) = %+v, want none", off)
	}
}

func TestBuildPlanRespectsPriorityAndMarksInjectedSystemProxy(t *testing.T) {
	osProxy := OSProxy{Source: "macos-scutil", HTTPProxy: "http://127.0.0.1:7890", HTTPSProxy: "http://127.0.0.1:7890"}
	sys := BuildPlan(nil, SavedConfig{Mode: "system"}, osProxy)
	if sys.EnvOverlay["HTTPS_PROXY"] != "http://127.0.0.1:7890" || sys.EnvOverlay["DSH_TRADING_INJECTED_SYSTEM_PROXY"] != "1" || sys.EnvOverlay["NODE_USE_ENV_PROXY"] != "1" {
		t.Fatalf("system plan = %+v", sys)
	}
	if !strings.Contains(sys.EnvOverlay["NO_PROXY"], "127.0.0.1") {
		t.Errorf("NO_PROXY missing loopback: %q", sys.EnvOverlay["NO_PROXY"])
	}

	socks := BuildPlan(nil, SavedConfig{Mode: "custom", URL: "socks5://127.0.0.1:1080"}, OSProxy{Source: "none"})
	if socks.EnvOverlay["ALL_PROXY"] != "socks5://127.0.0.1:1080" || socks.EnvOverlay["HTTP_PROXY"] != "" || socks.EnvOverlay["NODE_USE_ENV_PROXY"] != "" {
		t.Fatalf("socks plan = %+v", socks)
	}

	direct := BuildPlan([]string{"HTTPS_PROXY=http://127.0.0.1:7890"}, SavedConfig{Mode: "direct"}, osProxy)
	if direct.Source != "direct" || direct.EnvOverlay["HTTPS_PROXY"] != "" {
		t.Fatalf("direct plan = %+v", direct)
	}
}

func TestReadSavedConfigAndRedactURL(t *testing.T) {
	dir := t.TempDir()
	yaml := `- insert:
    - id: dsh-trading-market-router
      name: '@dshtrading/router'
      config:
        proxy:
          mode: custom
          url: 'http://alice:secret@127.0.0.1:8080'
          noProxy: 'internal.corp'
`
	if err := os.WriteFile(filepath.Join(dir, "cordis.patch.yml"), []byte(yaml), 0o644); err != nil {
		t.Fatalf("WriteFile err = %v", err)
	}
	cfg := ReadSavedConfig(dir)
	if cfg.Mode != "custom" || cfg.URL != "http://alice:secret@127.0.0.1:8080" || cfg.NoProxy != "internal.corp" {
		t.Fatalf("ReadSavedConfig = %+v", cfg)
	}
	if got := RedactURL(cfg.URL); got != "http://***@127.0.0.1:8080" {
		t.Errorf("RedactURL = %q, want redacted credentials", got)
	}
}

func TestDetectOSFallsBackToSystemProxyWhenStaticManualIsNone(t *testing.T) {
	mustURL := func(raw string) *url.URL {
		t.Helper()
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("url.Parse(%q) err = %v", raw, err)
		}
		return u
	}

	t.Run("darwin PAC fallback populates HTTP/HTTPS and BuildPlan overlay", func(t *testing.T) {
		var probed []string
		got := DetectOS(DetectOptions{
			GOOS: "darwin",
			Exec: func(string, ...string) (string, error) {
				return `<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  ProxyAutoConfigEnable : 1
  ProxyAutoConfigURLString : http://127.0.0.1:7890/pac.js
}`, nil
			},
			SystemProxy: func(target *url.URL) *url.URL {
				probed = append(probed, target.Scheme+"://"+target.Host)
				if target.Scheme == "https" {
					return mustURL("http://alice:secret@127.0.0.1:8443")
				}
				return mustURL("http://127.0.0.1:8080")
			},
		})
		if got.Source != "system-netproxy" || got.HTTPSProxy != "http://alice:secret@127.0.0.1:8443" || got.HTTPProxy != "http://127.0.0.1:8080" {
			t.Fatalf("DetectOS(darwin PAC) = %+v", got)
		}
		if len(probed) != 2 || probed[0] != "https://example.com" || probed[1] != "http://example.com" {
			t.Errorf("probed targets = %v, want https://example.com and http://example.com", probed)
		}
		if redacted := RedactURL(got.HTTPSProxy); redacted != "http://***@127.0.0.1:8443" {
			t.Errorf("RedactURL = %q, want redacted credentials", redacted)
		}
		plan := BuildPlan(nil, SavedConfig{Mode: "system"}, got)
		if plan.Source != "system-netproxy" ||
			plan.EnvOverlay["HTTPS_PROXY"] != "http://alice:secret@127.0.0.1:8443" ||
			plan.EnvOverlay["HTTP_PROXY"] != "http://127.0.0.1:8080" ||
			plan.EnvOverlay["DSH_TRADING_INJECTED_SYSTEM_PROXY"] != "1" ||
			plan.EnvOverlay["NODE_USE_ENV_PROXY"] != "1" ||
			plan.EnvOverlay["DSH_TRADING_DESKTOP_SYSTEM_PROXY_HTTPS"] != "http://alice:secret@127.0.0.1:8443" ||
			!strings.Contains(plan.EnvOverlay["NO_PROXY"], "127.0.0.1") {
			t.Fatalf("BuildPlan(PAC) = %+v", plan)
		}
	})

	t.Run("windows AutoConfigURL fallback resolves socks5 proxy", func(t *testing.T) {
		got := DetectOS(DetectOptions{
			GOOS: "windows",
			Exec: func(string, ...string) (string, error) {
				return `HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Internet Settings
    ProxyEnable    REG_DWORD    0x0
    AutoConfigURL    REG_SZ    http://proxy.corp/wpad.dat`, nil
			},
			SystemProxy: func(target *url.URL) *url.URL {
				return mustURL("socks5://127.0.0.1:1080")
			},
		})
		if got.Source != "system-netproxy" || got.HTTPProxy != "socks5://127.0.0.1:1080" || got.HTTPSProxy != "socks5://127.0.0.1:1080" {
			t.Fatalf("DetectOS(windows PAC socks5) = %+v", got)
		}
		plan := BuildPlan(nil, SavedConfig{Mode: "system"}, got)
		if plan.EnvOverlay["ALL_PROXY"] != "socks5://127.0.0.1:1080" ||
			plan.EnvOverlay["DSH_TRADING_INJECTED_SYSTEM_PROXY"] != "1" ||
			plan.EnvOverlay["NODE_USE_ENV_PROXY"] != "" {
			t.Fatalf("BuildPlan(PAC socks5) = %+v", plan)
		}
	})

	t.Run("linux auto mode falls back to native system proxy", func(t *testing.T) {
		got := DetectOS(DetectOptions{
			GOOS: "linux",
			Exec: func(string, ...string) (string, error) { return "'auto'\n", nil },
			ReadFile: func(string) (string, error) {
				return "", errors.New("not found")
			},
			SystemProxy: func(target *url.URL) *url.URL {
				if target.Scheme == "https" {
					return mustURL("http://127.0.0.1:7890")
				}
				return nil
			},
		})
		if got.Source != "system-netproxy" || got.HTTPSProxy != "http://127.0.0.1:7890" || got.HTTPProxy != "" {
			t.Fatalf("DetectOS(linux auto) = %+v", got)
		}
	})

	t.Run("static manual proxy wins without calling system proxy fallback", func(t *testing.T) {
		called := false
		got := DetectOS(DetectOptions{
			GOOS: "darwin",
			Exec: func(string, ...string) (string, error) {
				return `<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  ExceptionsList : <array> {
    0 : *.local
  }
}`, nil
			},
			SystemProxy: func(*url.URL) *url.URL {
				called = true
				return mustURL("http://127.0.0.1:9999")
			},
		})
		if called {
			t.Fatal("SystemProxy fallback was called even though static manual proxy succeeded")
		}
		if got.Source != "macos-scutil" || got.HTTPSProxy != "http://127.0.0.1:7890" || got.NoProxy != "*.local" {
			t.Fatalf("DetectOS(darwin manual) = %+v", got)
		}
	})

	t.Run("direct or unsupported system proxy returns none", func(t *testing.T) {
		gotDirect := DetectOS(DetectOptions{
			GOOS:        "windows",
			Exec:        func(string, ...string) (string, error) { return "", errors.New("reg unavailable") },
			SystemProxy: func(*url.URL) *url.URL { return nil },
		})
		if gotDirect.Source != "none" {
			t.Fatalf("DetectOS(direct) = %+v, want none", gotDirect)
		}
		gotUnsupported := DetectOS(DetectOptions{
			GOOS:        "darwin",
			Exec:        func(string, ...string) (string, error) { return "", errors.New("scutil failed") },
			SystemProxy: func(*url.URL) *url.URL { return mustURL("ftp://proxy.local:21") },
		})
		if gotUnsupported.Source != "none" {
			t.Fatalf("DetectOS(unsupported) = %+v, want none", gotUnsupported)
		}
	})
}

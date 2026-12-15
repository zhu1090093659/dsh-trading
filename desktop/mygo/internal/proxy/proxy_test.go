package proxy

import (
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

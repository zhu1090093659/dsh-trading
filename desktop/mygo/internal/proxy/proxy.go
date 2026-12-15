// Package proxy resolves saved and OS system proxy settings for the dsh host.
package proxy

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo/netproxy"
)

const (
	detectTimeout = 1500 * time.Millisecond
	routerEntryID = "dsh-trading-market-router"
)

var (
	loopbackNoProxy  = []string{"localhost", "127.0.0.1", "::1", "[::1]"}
	explicitEnvNames = []string{"http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"}
	schemePrefixRe   = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9+.-]*://`)
	digitsRe         = regexp.MustCompile(`^\d+$`)
	yamlIDRe         = regexp.MustCompile(`^(?:-\s+)?id:\s*(.+)$`)
	yamlKVRe         = regexp.MustCompile(`^(mode|url|noProxy):\s*(.*)$`)
	scutilArrayRe    = regexp.MustCompile(`(?i)^ExceptionsList\s*:\s*<array>\s*\{$`)
	scutilItemRe     = regexp.MustCompile(`^\d+\s*:\s*(.+)$`)
	scutilKVRe       = regexp.MustCompile(`^([A-Za-z0-9_]+)\s*:\s*(.+)$`)
	winRegLineRe     = regexp.MustCompile(`^\s*([A-Za-z0-9_]+)\s+REG_[A-Z0-9_]+\s+(.+)$`)
	noProxySplitRe   = regexp.MustCompile(`[,\s;]+`)
	credFallbackRe   = regexp.MustCompile(`//[^/@]+@`)
	gsettingsQuoteRe = regexp.MustCompile(`'([^']+)'|"([^"]+)"`)
	kdeHostPortRe    = regexp.MustCompile(`^(.+?)\s+(\d{1,5})$`)
)

type SavedConfig struct {
	Mode    string
	URL     string
	NoProxy string
}

type OSProxy struct {
	Source     string
	HTTPProxy  string
	HTTPSProxy string
	NoProxy    string
}

type Plan struct {
	Mode       string
	Source     string
	HTTPProxy  string
	HTTPSProxy string
	EnvOverlay map[string]string
}

type DetectOptions struct {
	GOOS        string
	Exec        func(name string, args ...string) (string, error)
	ReadFile    func(path string) (string, error)
	HomeDir     string
	SystemProxy func(target *url.URL) *url.URL
}

func bracketHost(h string) string {
	if strings.Contains(h, ":") && !strings.HasPrefix(h, "[") {
		return "[" + h + "]"
	}
	return h
}

func formatProxyAuthority(host, port, scheme string) string {
	h := strings.TrimSpace(host)
	if h == "" {
		return ""
	}
	p := strings.TrimSpace(port)
	if digitsRe.MatchString(p) {
		if n, err := strconv.Atoi(p); err == nil && n > 0 {
			return fmt.Sprintf("%s://%s:%d", scheme, bracketHost(h), n)
		}
	}
	return fmt.Sprintf("%s://%s", scheme, bracketHost(h))
}

func ensureScheme(raw, scheme string) string {
	t := strings.TrimSpace(raw)
	if t == "" {
		return ""
	}
	if schemePrefixRe.MatchString(t) {
		return t
	}
	return scheme + "://" + t
}

func isSocksProxyURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme == "" {
		return false
	}
	switch strings.ToLower(u.Scheme) {
	case "socks", "socks5", "socks5h":
		return true
	default:
		return false
	}
}

func validateProxyURL(raw string) (string, bool) {
	t := strings.TrimSpace(raw)
	if t == "" {
		return "", false
	}
	u, err := url.Parse(t)
	if err != nil || u.Hostname() == "" {
		return "", false
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https", "socks", "socks5", "socks5h":
		return t, true
	default:
		return "", false
	}
}

func RedactURL(raw string) string {
	t := strings.TrimSpace(raw)
	if t == "" {
		return ""
	}
	u, err := url.Parse(t)
	if err != nil {
		return credFallbackRe.ReplaceAllString(t, "//***@")
	}
	if u.User == nil {
		return t
	}
	host := u.Hostname()
	if port := u.Port(); port != "" {
		host = bracketHost(host) + ":" + port
	} else {
		host = bracketHost(host)
	}
	p := u.Path
	if p == "/" {
		p = ""
	}
	return fmt.Sprintf("%s://***@%s%s", u.Scheme, host, p)
}

func MergeNoProxy(lists ...string) string {
	var merged []string
	seen := make(map[string]bool)
	for _, list := range lists {
		if strings.TrimSpace(list) == "" {
			continue
		}
		for _, raw := range noProxySplitRe.Split(list, -1) {
			e := strings.TrimSpace(raw)
			if e == "" {
				continue
			}
			if e == "*" {
				return "*"
			}
			k := strings.ToLower(e)
			if !seen[k] {
				seen[k] = true
				merged = append(merged, e)
			}
		}
	}
	for _, lb := range loopbackNoProxy {
		if !seen[lb] {
			seen[lb] = true
			merged = append(merged, lb)
		}
	}
	return strings.Join(merged, ",")
}

func unquoteScalar(raw string, yaml bool) string {
	v := strings.TrimSpace(raw)
	if v == "" || (yaml && (v == "~" || v == "null")) {
		return ""
	}
	if len(v) >= 2 && strings.HasPrefix(v, `"`) && strings.HasSuffix(v, `"`) {
		inner := v[1 : len(v)-1]
		if yaml {
			inner = strings.ReplaceAll(inner, `\"`, `"`)
			inner = strings.ReplaceAll(inner, `\\`, `\`)
		}
		return inner
	}
	if len(v) >= 2 && strings.HasPrefix(v, "'") && strings.HasSuffix(v, "'") {
		inner := v[1 : len(v)-1]
		if yaml {
			inner = strings.ReplaceAll(inner, "''", "'")
		}
		return inner
	}
	if yaml {
		if idx := strings.Index(v, " #"); idx != -1 {
			return strings.TrimSpace(v[:idx])
		}
	}
	return v
}

func ReadSavedConfig(profileDir string) SavedConfig {
	data, err := os.ReadFile(filepath.Join(profileDir, "cordis.patch.yml"))
	if err != nil {
		return SavedConfig{Mode: "system"}
	}
	entryIndent, cfgIndent, proxyIndent := -1, -1, -1
	found, inCfg, inProxy := false, false, false
	raw := make(map[string]string)
	for _, line := range strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n") {
		t := strings.TrimSpace(line)
		if t == "" || strings.HasPrefix(t, "#") {
			continue
		}
		ind := len(line) - len(strings.TrimLeft(line, " \t"))
		if m := yamlIDRe.FindStringSubmatch(t); m != nil {
			if unquoteScalar(m[1], true) == routerEntryID {
				found = true
				entryIndent = ind
				if strings.HasPrefix(t, "-") {
					entryIndent += 2
				}
				inCfg, inProxy = false, false
				continue
			}
			if found && ind <= entryIndent {
				break
			}
		}
		if !found {
			continue
		}
		if ind < entryIndent {
			break
		}
		if t == "config:" && ind >= entryIndent {
			inCfg, cfgIndent, inProxy = true, ind, false
			continue
		}
		if inCfg && ind <= cfgIndent {
			inCfg, inProxy = false, false
		}
		if !inCfg {
			continue
		}
		if t == "proxy:" && ind > cfgIndent {
			inProxy, proxyIndent = true, ind
			continue
		}
		if inProxy {
			if ind <= proxyIndent {
				inProxy = false
				continue
			}
			if kv := yamlKVRe.FindStringSubmatch(t); kv != nil {
				raw[kv[1]] = unquoteScalar(kv[2], true)
			}
		}
	}
	mode := "system"
	if raw["mode"] == "custom" || raw["mode"] == "direct" || raw["mode"] == "system" {
		mode = raw["mode"]
	}
	return SavedConfig{Mode: mode, URL: raw["url"], NoProxy: raw["noProxy"]}
}

func finalizeProxy(source, httpURL, httpsURL, socksURL, noProxy string) OSProxy {
	httpProxy := httpURL
	if httpProxy == "" && httpsURL == "" {
		httpProxy = socksURL
	}
	httpsProxy := httpsURL
	if httpsProxy == "" {
		httpsProxy = httpURL
	}
	if httpsProxy == "" {
		httpsProxy = socksURL
	}
	if httpProxy == "" && httpsProxy == "" {
		return OSProxy{Source: "none"}
	}
	return OSProxy{Source: source, HTTPProxy: httpProxy, HTTPSProxy: httpsProxy, NoProxy: noProxy}
}

func ParseMacScutil(output string) OSProxy {
	kv := make(map[string]string)
	var exc []string
	inExc := false
	for _, rawLine := range strings.Split(strings.ReplaceAll(output, "\r\n", "\n"), "\n") {
		l := strings.TrimSpace(rawLine)
		if inExc {
			if l == "}" {
				inExc = false
				continue
			}
			if m := scutilItemRe.FindStringSubmatch(l); m != nil {
				exc = append(exc, strings.TrimSpace(m[1]))
			}
			continue
		}
		if scutilArrayRe.MatchString(l) {
			inExc = true
			continue
		}
		if m := scutilKVRe.FindStringSubmatch(l); m != nil {
			kv[m[1]] = strings.TrimSpace(m[2])
		}
	}
	var httpURL, httpsURL, socksURL string
	if kv["HTTPEnable"] == "1" {
		httpURL = formatProxyAuthority(kv["HTTPProxy"], kv["HTTPPort"], "http")
	}
	if kv["HTTPSEnable"] == "1" {
		host := kv["HTTPSProxy"]
		if strings.Contains(host, "://") {
			httpsURL = host
		} else {
			httpsURL = formatProxyAuthority(host, kv["HTTPSPort"], "http")
		}
	}
	if kv["SOCKSEnable"] == "1" {
		socksURL = formatProxyAuthority(kv["SOCKSProxy"], kv["SOCKSPort"], "socks5")
	}
	if kv["ExcludeSimpleHostnames"] == "1" {
		exc = append(exc, "<local>")
	}
	return finalizeProxy("macos-scutil", httpURL, httpsURL, socksURL, strings.Join(exc, ","))
}

func ParseWindowsReg(output string) OSProxy {
	vals := make(map[string]string)
	for _, line := range strings.Split(strings.ReplaceAll(output, "\r\n", "\n"), "\n") {
		if m := winRegLineRe.FindStringSubmatch(line); m != nil {
			vals[m[1]] = strings.TrimSpace(m[2])
		}
	}
	en := strings.ToLower(vals["ProxyEnable"])
	if en != "0x1" && en != "1" {
		return OSProxy{Source: "none"}
	}
	server := strings.TrimSpace(vals["ProxyServer"])
	var httpURL, httpsURL, socksURL string
	if strings.Contains(server, "=") {
		for _, seg := range strings.Split(server, ";") {
			k, target, ok := strings.Cut(seg, "=")
			if !ok {
				continue
			}
			target = strings.TrimSpace(target)
			if target == "" {
				continue
			}
			switch strings.ToLower(strings.TrimSpace(k)) {
			case "http":
				httpURL = ensureScheme(target, "http")
			case "https":
				httpsURL = ensureScheme(target, "http")
			case "socks", "socks5":
				socksURL = ensureScheme(target, "socks5")
			}
		}
	} else if server != "" {
		httpURL = ensureScheme(server, "http")
		httpsURL = httpURL
	}
	var overrides []string
	for _, s := range strings.Split(vals["ProxyOverride"], ";") {
		if trimmed := strings.TrimSpace(s); trimmed != "" {
			overrides = append(overrides, trimmed)
		}
	}
	return finalizeProxy("windows-registry", httpURL, httpsURL, socksURL, strings.Join(overrides, ","))
}

func ParseKdeKioslaverc(content string) OSProxy {
	inProxy := false
	entries := make(map[string]string)
	for _, rawLine := range strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n") {
		l := strings.TrimSpace(rawLine)
		if l == "" || strings.HasPrefix(l, "#") || strings.HasPrefix(l, ";") {
			continue
		}
		if strings.HasPrefix(l, "[") {
			inProxy = strings.EqualFold(l, "[Proxy Settings]")
			continue
		}
		if inProxy {
			if k, v, ok := strings.Cut(l, "="); ok {
				entries[strings.TrimSpace(k)] = strings.TrimSpace(v)
			}
		}
	}
	if entries["ProxyType"] != "1" {
		return OSProxy{Source: "none"}
	}
	norm := func(val, scheme string) string {
		t := strings.TrimSpace(val)
		if t == "" {
			return ""
		}
		if m := kdeHostPortRe.FindStringSubmatch(t); m != nil {
			return ensureScheme(m[1]+":"+m[2], scheme)
		}
		return ensureScheme(t, scheme)
	}
	return finalizeProxy("linux-kde", norm(entries["httpProxy"], "http"), norm(entries["httpsProxy"], "http"), norm(entries["socksProxy"], "socks5"), entries["NoProxyFor"])
}

func defaultExec(name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), detectTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).Output()
	return string(out), err
}

func defaultReadFile(p string) (string, error) {
	data, err := os.ReadFile(p)
	return string(data), err
}

func detectNativeSystemProxy(probe func(*url.URL) *url.URL) OSProxy {
	if probe == nil {
		return OSProxy{Source: "none"}
	}
	var httpURL, httpsURL, socksURL string
	assign := func(target *url.URL, dst *string) {
		u := probe(target)
		if u == nil {
			return
		}
		raw, ok := validateProxyURL(u.String())
		if !ok {
			return
		}
		if isSocksProxyURL(raw) {
			if socksURL == "" {
				socksURL = raw
			}
			return
		}
		*dst = raw
	}
	assign(&url.URL{Scheme: "https", Host: "example.com", Path: "/"}, &httpsURL)
	assign(&url.URL{Scheme: "http", Host: "example.com", Path: "/"}, &httpURL)
	return finalizeProxy("system-netproxy", httpURL, httpsURL, socksURL, "")
}

func DetectOS(opts DetectOptions) OSProxy {
	goos := opts.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	run := opts.Exec
	if run == nil {
		run = defaultExec
	}
	read := opts.ReadFile
	if read == nil {
		read = defaultReadFile
	}
	home := opts.HomeDir
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	systemProbe := opts.SystemProxy
	if systemProbe == nil && goos == runtime.GOOS {
		systemProbe = netproxy.System
	}
	switch goos {
	case "darwin":
		if out, err := run("scutil", "--proxy"); err == nil {
			if res := ParseMacScutil(out); res.Source != "none" {
				return res
			}
		}
	case "windows":
		if out, err := run("reg", "query", `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`); err == nil {
			if res := ParseWindowsReg(out); res.Source != "none" {
				return res
			}
		}
	case "linux":
		if mode, err := run("gsettings", "get", "org.gnome.system.proxy", "mode"); err == nil && unquoteScalar(mode, false) == "manual" {
			get := func(sub, key string) string {
				schema := "org.gnome.system.proxy"
				if sub != "" {
					schema += "." + sub
				}
				v, _ := run("gsettings", "get", schema, key)
				return v
			}
			httpHost := unquoteScalar(get("http", "host"), false)
			httpURL := formatProxyAuthority(httpHost, unquoteScalar(get("http", "port"), false), "http")
			httpsURL := formatProxyAuthority(unquoteScalar(get("https", "host"), false), unquoteScalar(get("https", "port"), false), "http")
			socksURL := formatProxyAuthority(unquoteScalar(get("socks", "host"), false), unquoteScalar(get("socks", "port"), false), "socks5")
			var exc []string
			for _, m := range gsettingsQuoteRe.FindAllStringSubmatch(get("", "ignore-hosts"), -1) {
				v := strings.TrimSpace(m[1])
				if v == "" {
					v = strings.TrimSpace(m[2])
				}
				if v != "" {
					exc = append(exc, v)
				}
			}
			if res := finalizeProxy("linux-gsettings", httpURL, httpsURL, socksURL, strings.Join(exc, ",")); res.Source != "none" {
				return res
			}
		}
		for _, rel := range []string{".config/kioslaverc", ".kde/share/config/kioslaverc"} {
			if content, err := read(filepath.Join(home, rel)); err == nil {
				if res := ParseKdeKioslaverc(content); res.Source != "none" {
					return res
				}
			}
		}
	}
	return detectNativeSystemProxy(systemProbe)
}

func injectEnvForProxy(overlay map[string]string, httpProxy, httpsProxy, noProxy string, markSystem bool) {
	if isSocksProxyURL(httpProxy) || isSocksProxyURL(httpsProxy) {
		target := httpsProxy
		if target == "" {
			target = httpProxy
		}
		overlay["all_proxy"] = target
		overlay["ALL_PROXY"] = target
	} else {
		if httpProxy != "" {
			overlay["http_proxy"] = httpProxy
			overlay["HTTP_PROXY"] = httpProxy
		}
		if httpsProxy != "" {
			overlay["https_proxy"] = httpsProxy
			overlay["HTTPS_PROXY"] = httpsProxy
		}
		overlay["NODE_USE_ENV_PROXY"] = "1"
	}
	merged := MergeNoProxy(noProxy)
	overlay["no_proxy"] = merged
	overlay["NO_PROXY"] = merged
	if markSystem {
		overlay["DSH_TRADING_INJECTED_SYSTEM_PROXY"] = "1"
	}
}

func envMap(parentEnv []string) map[string]string {
	out := make(map[string]string, len(parentEnv))
	for _, entry := range parentEnv {
		if k, v, ok := strings.Cut(entry, "="); ok {
			out[k] = v
		}
	}
	return out
}

func BuildPlan(parentEnv []string, saved SavedConfig, osProxy OSProxy) Plan {
	mode := saved.Mode
	if mode != "custom" && mode != "direct" {
		mode = "system"
	}
	overlay := make(map[string]string)
	hintHTTP := osProxy.HTTPProxy
	hintHTTPS := osProxy.HTTPSProxy
	if hintHTTPS == "" {
		hintHTTPS = hintHTTP
	}
	if hintHTTP != "" {
		overlay["DSH_TRADING_DESKTOP_SYSTEM_PROXY_HTTP"] = hintHTTP
	}
	if hintHTTPS != "" {
		overlay["DSH_TRADING_DESKTOP_SYSTEM_PROXY_HTTPS"] = hintHTTPS
	}
	if osProxy.NoProxy != "" {
		overlay["DSH_TRADING_DESKTOP_SYSTEM_PROXY_NO_PROXY"] = osProxy.NoProxy
	}
	if mode == "direct" {
		return Plan{Mode: mode, Source: "direct", EnvOverlay: overlay}
	}
	if mode == "custom" {
		val, ok := validateProxyURL(saved.URL)
		if !ok {
			return Plan{Mode: mode, Source: "none", EnvOverlay: overlay}
		}
		injectEnvForProxy(overlay, val, val, saved.NoProxy, false)
		return Plan{Mode: mode, Source: "custom", HTTPProxy: val, HTTPSProxy: val, EnvOverlay: overlay}
	}
	env := envMap(parentEnv)
	for _, name := range explicitEnvNames {
		if strings.TrimSpace(env[name]) != "" {
			httpVal := firstNonEmpty(env["http_proxy"], env["HTTP_PROXY"], env["all_proxy"], env["ALL_PROXY"])
			httpsVal := firstNonEmpty(env["https_proxy"], env["HTTPS_PROXY"], env["all_proxy"], env["ALL_PROXY"])
			return Plan{Mode: "system", Source: "env", HTTPProxy: httpVal, HTTPSProxy: httpsVal, EnvOverlay: overlay}
		}
	}
	if hintHTTP != "" || hintHTTPS != "" {
		src := osProxy.Source
		if src == "" || src == "none" {
			src = "system"
		}
		injectEnvForProxy(overlay, hintHTTP, hintHTTPS, MergeNoProxy(osProxy.NoProxy, saved.NoProxy), true)
		return Plan{Mode: "system", Source: src, HTTPProxy: hintHTTP, HTTPSProxy: hintHTTPS, EnvOverlay: overlay}
	}
	return Plan{Mode: "system", Source: "none", EnvOverlay: overlay}
}

func Bootstrap(profileDir string, parentEnv []string) Plan {
	saved := ReadSavedConfig(profileDir)
	osProxy := DetectOS(DetectOptions{})
	return BuildPlan(parentEnv, saved, osProxy)
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

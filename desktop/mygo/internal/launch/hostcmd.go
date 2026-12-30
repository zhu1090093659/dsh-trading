package launch

import (
	"net/url"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

const (
	profileName              = "trading-web"
	hostBindAddress          = "127.0.0.1"
	HomeEnv                  = "DSH_HOME"
	ShellPIDEnv              = "DSH_DESKTOP_SHELL_PID"
	RuntimeOverlayEnv        = "DSH_DESKTOP_RUNTIME_OVERLAY"
	RuntimeOverlayDirEnv     = "DSH_DESKTOP_RUNTIME_OVERLAY_DIR"
	InstallationDirectoryEnv = "DSH_DESKTOP_INSTALLATION_DIRECTORY"
	ShellKindEnv             = "DSH_DESKTOP_SHELL_KIND"
	ShellVersionEnv          = "DSH_DESKTOP_SHELL_VERSION"
)

type HostSpec struct {
	Paths                 RuntimePaths
	Hooks                 []string
	Port                  int
	Home                  string
	ShellPID              int
	ParentEnv             []string
	ExtraEnv              map[string]string
	PrimaryRuntime        string
	RuntimeOverlayDir     string
	InstallationDirectory string
	ShellKind             string
	ShellVersion          string
}

func (s HostSpec) Args() []string {
	args := []string{"--max-http-header-size=" + strconv.Itoa(MaxHTTPHeaderBytes)}
	for _, hook := range s.Hooks {
		args = append(args, "--import", FileURL(hook))
	}
	return append(args, s.Paths.HostBin, "--profile", profileName, "--no-open", "--host", hostBindAddress, "--port", strconv.Itoa(s.Port))
}

func (s HostSpec) Env() []string { return s.envFor(runtime.GOOS) }
func (s HostSpec) Dir() string   { return s.Home }

func (s HostSpec) envFor(goos string) []string {
	env := s.ParentEnv
	for k, v := range s.ExtraEnv {
		env = setEnv(env, k, v)
	}
	env = setEnv(setEnv(env, HomeEnv, s.Home), ShellPIDEnv, strconv.Itoa(s.ShellPID))
	if s.PrimaryRuntime != "" {
		env = setEnv(env, PrimaryRuntimeEnv, s.PrimaryRuntime)
	}
	if s.RuntimeOverlayDir != "" {
		env = setEnv(setEnv(env, RuntimeOverlayEnv, "1"), RuntimeOverlayDirEnv, s.RuntimeOverlayDir)
	}
	if goos == "windows" && s.InstallationDirectory != "" {
		env = setEnv(env, InstallationDirectoryEnv, s.InstallationDirectory)
	}
	if s.ShellKind != "" {
		env = setEnv(env, ShellKindEnv, s.ShellKind)
	}
	if s.ShellVersion != "" {
		env = setEnv(env, ShellVersionEnv, s.ShellVersion)
	}
	key, current := lookupPath(env, goos)
	value := nodeBinDir(goos, s.Paths.NodeHome) + pathListSeparator(goos) + current
	env = setEnv(env, key, value)
	if goos == "windows" {
		env = setEnv(setEnv(env, "PATH", value), "Path", value)
	}
	return unsetEnv(env, "ELECTRON_RUN_AS_NODE")
}

func lookupPath(env []string, goos string) (string, string) {
	for i := len(env) - 1; i >= 0; i-- {
		if name, val, ok := strings.Cut(env[i], "="); ok && (name == "PATH" || (goos == "windows" && strings.EqualFold(name, "PATH"))) {
			return name, val
		}
	}
	return "PATH", ""
}

func FileURL(path string) string {
	abs, err := filepath.Abs(path)
	if err != nil {
		abs = path
	}
	return fileURLFor(runtime.GOOS, abs)
}

func fileURLFor(goos, abs string) string {
	p := abs
	if goos == "windows" {
		p = strings.ReplaceAll(p, `\`, "/")
		if !strings.HasPrefix(p, "/") {
			p = "/" + p
		}
	}
	return (&url.URL{Scheme: "file", Path: p}).String()
}

func setEnv(env []string, key, value string) []string {
	prefix := key + "="
	out := append([]string(nil), env...)
	for i, entry := range out {
		if strings.HasPrefix(entry, prefix) {
			out[i] = prefix + value
			return out
		}
	}
	return append(out, prefix+value)
}

func unsetEnv(env []string, key string) []string {
	prefix := key + "="
	out := make([]string, 0, len(env))
	for _, entry := range env {
		if !strings.HasPrefix(entry, prefix) {
			out = append(out, entry)
		}
	}
	return out
}

func lookupEnv(env []string, key string) (string, bool) {
	prefix := key + "="
	for i := len(env) - 1; i >= 0; i-- {
		if val, ok := strings.CutPrefix(env[i], prefix); ok {
			return val, true
		}
	}
	return "", false
}

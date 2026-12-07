package launch

import (
	"os"
	"path/filepath"
	"strings"
)

const (
	PrimaryRuntimeEnv      = "DSH_PRIMARY_RUNTIME"
	primaryRuntimeManifest = "runtime.json"
	AbsentPrimaryRuntime   = "absent (Office skills and load_workspace_dependencies stay disabled)"
)

type PrimaryRuntime struct {
	Path      string
	Inherited string
}

func ResolvePrimaryRuntime(runtimeRoot, home string) PrimaryRuntime {
	for _, dir := range []string{
		filepath.Join(runtimeRoot, "primary-runtime"),
		filepath.Join(home, "dsh-runtimes", "dsh-primary-runtime"),
	} {
		if info, err := os.Stat(filepath.Join(dir, "runtime.json")); err == nil && !info.IsDir() {
			return PrimaryRuntime{Path: dir}
		}
	}
	return PrimaryRuntime{}
}

func (p PrimaryRuntime) WithInherited(v string) PrimaryRuntime {
	p.Inherited = strings.TrimSpace(v)
	return p
}
func (p PrimaryRuntime) Enabled() bool { return p.Path != "" }

func (p PrimaryRuntime) LogValue() string {
	if p.Enabled() {
		return p.Path
	}
	if p.Inherited != "" {
		return "absent from the app payload and the trading home; the inherited " + PrimaryRuntimeEnv + "=" + p.Inherited + " passes through to the host"
	}
	return AbsentPrimaryRuntime
}

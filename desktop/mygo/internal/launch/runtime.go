package launch

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
)

const MaxHTTPHeaderBytes = 65536

type RuntimePaths struct {
	Root, NodeHome, NodeBin, HostBin, HostModules, ProfileSeed, StampFile string
}

func nodeBinDir(goos, nodeHome string) string {
	if goos == "windows" {
		return nodeHome
	}
	return filepath.Join(nodeHome, "bin")
}

func pathListSeparator(goos string) string {
	if goos == "windows" {
		return ";"
	}
	return ":"
}

func ResolveRuntimePaths(resourcesRoot string) RuntimePaths {
	return resolveRuntimePathsFor(runtime.GOOS, resourcesRoot)
}

func nodeExecutableName(goos string) string {
	if goos == "windows" {
		return "node.exe"
	}
	return "node"
}

func resolveRuntimePathsFor(goos, resourcesRoot string) RuntimePaths {
	root := filepath.Join(resourcesRoot, "runtime")
	nodeHome := filepath.Join(root, "node")
	hostModules := filepath.Join(root, "host", "node_modules")
	return RuntimePaths{
		Root: root, NodeHome: nodeHome,
		NodeBin:     filepath.Join(nodeBinDir(goos, nodeHome), nodeExecutableName(goos)),
		HostBin:     filepath.Join(hostModules, filepath.FromSlash("@deepseek-ai/dsh/lib/bin.js")),
		HostModules: hostModules,
		ProfileSeed: filepath.Join(root, "profile-trading"),
		StampFile:   filepath.Join(root, "VERSION.json"),
	}
}

func ProfileDir(home string) string { return filepath.Join(home, "profiles", profileName) }

func (p RuntimePaths) Validate() error {
	for _, path := range []string{p.NodeBin, p.HostBin} {
		info, err := os.Stat(path)
		if err != nil {
			return fmt.Errorf("bundled runtime is missing: %s", path)
		}
		if info.IsDir() {
			return fmt.Errorf("bundled runtime is not a file: %s", path)
		}
	}
	return nil
}

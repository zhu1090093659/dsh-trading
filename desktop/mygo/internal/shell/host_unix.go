//go:build !windows

package shell

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

type processGroup struct{ pid int }

func newHostTree() (hostTree, error)                     { return &processGroup{}, nil }
func configureHostCommand(cmd *exec.Cmd)                 { cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true} }
func (g *processGroup) close()                           {}
func (h *hostProcess) awaitEnd(limit time.Duration) bool { return h.awaitExit(limit) }

func (g *processGroup) bind(p *os.Process) error {
	if p == nil {
		return errors.New("host process group: no process to bind")
	}
	g.pid = p.Pid
	return nil
}

func (g *processGroup) terminate() {
	if g.pid != 0 {
		_ = syscall.Kill(-g.pid, syscall.SIGTERM)
	}
}
func (g *processGroup) kill() {
	if g.pid != 0 {
		_ = syscall.Kill(-g.pid, syscall.SIGKILL)
	}
}
func (g *processGroup) gone() bool {
	return g.pid == 0 || errors.Is(syscall.Kill(-g.pid, 0), syscall.ESRCH)
}

func exitedOnSignal(state *os.ProcessState) string {
	if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		return status.Signal().String()
	}
	return ""
}

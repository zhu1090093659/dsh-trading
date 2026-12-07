package shell

import (
	"bufio"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"

	"github.com/dshtrading/desktop-mygo/internal/launch"
)

type hostProcess struct {
	cmd       *exec.Cmd
	tree      hostTree
	exited    chan struct{}
	startedAt time.Time
	expected  atomic.Bool
	mu        sync.Mutex
	code      *int
	signal    string
}

type hostTree interface {
	bind(*os.Process) error
	terminate()
	kill()
	gone() bool
	close()
}

const pollInterval = 25 * time.Millisecond

func startHost(spec launch.HostSpec, onLine func(string), onExit func(*int, string, bool)) (*hostProcess, error) {
	reader, writer, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	tree, err := newHostTree()
	if err != nil {
		_ = reader.Close()
		_ = writer.Close()
		return nil, err
	}
	cmd := exec.Command(spec.Paths.NodeBin, spec.Args()...)
	cmd.Dir, cmd.Env, cmd.Stdout, cmd.Stderr = spec.Dir(), spec.Env(), writer, writer
	configureHostCommand(cmd)
	cleanup := func() { tree.close(); _ = reader.Close(); _ = writer.Close() }
	if err := cmd.Start(); err != nil {
		cleanup()
		return nil, err
	}
	if err := tree.bind(cmd.Process); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		cleanup()
		return nil, err
	}
	_ = writer.Close()
	host := &hostProcess{cmd: cmd, tree: tree, exited: make(chan struct{}), startedAt: time.Now()}
	go host.read(reader, onLine)
	go host.wait(onExit)
	return host, nil
}

func (h *hostProcess) read(reader *os.File, onLine func(string)) {
	defer reader.Close()
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		if line := scanner.Text(); onLine != nil && line != "" {
			onLine(line)
		}
	}
}

func (h *hostProcess) wait(onExit func(*int, string, bool)) {
	_ = h.cmd.Wait()
	h.mu.Lock()
	if state := h.cmd.ProcessState; state != nil {
		if name := exitedOnSignal(state); name != "" {
			h.signal = name
		} else {
			code := state.ExitCode()
			h.code = &code
		}
	}
	code, signal := h.code, h.signal
	h.mu.Unlock()
	close(h.exited)
	if onExit != nil {
		onExit(code, signal, h.expected.Load())
	}
}

func (h *hostProcess) exitState() (*int, string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.code, h.signal
}

func (h *hostProcess) pid() int {
	if h.cmd.Process == nil {
		return 0
	}
	return h.cmd.Process.Pid
}

func (h *hostProcess) stop(grace, killWait time.Duration) string {
	defer h.tree.close()
	if h.exitedAlready() {
		return "already exited"
	}
	h.expected.Store(true)
	h.tree.terminate()
	if h.awaitExit(grace) {
		return "reaped"
	}
	h.tree.kill()
	if h.awaitEnd(killWait) {
		return "reaped"
	}
	return "not reaped"
}

func (h *hostProcess) exitedAlready() bool {
	select {
	case <-h.exited:
		return true
	default:
		return false
	}
}

func (h *hostProcess) awaitExit(limit time.Duration) bool {
	timer := time.NewTimer(limit)
	defer timer.Stop()
	select {
	case <-h.exited:
		return true
	case <-timer.C:
		return false
	}
}

func (h *hostProcess) awaitTree(deadline time.Time) bool {
	return awaitCondition(deadline, func() bool { return h.exitedAlready() && h.tree.gone() })
}

func awaitCondition(deadline time.Time, condition func() bool) bool {
	for {
		if condition() {
			return true
		}
		if !time.Now().Before(deadline) {
			return false
		}
		time.Sleep(pollInterval)
	}
}

func (h *hostProcess) groupGone() bool { return h.tree == nil || h.tree.gone() }

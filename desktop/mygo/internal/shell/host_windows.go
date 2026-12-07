//go:build windows

package shell

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const taskkillTimeout = 10 * time.Second

type jobTree struct {
	job       windows.Handle
	pid       int
	closed    bool
	lastAlive int
	observed  bool
}

func newHostTree() (hostTree, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, fmt.Errorf("creating the host job object: %w", err)
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		_ = windows.CloseHandle(job)
		return nil, fmt.Errorf("arming the host job object: %w", err)
	}
	return &jobTree{job: job}, nil
}

func configureHostCommand(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW, HideWindow: true}
}

func (t *jobTree) bind(p *os.Process) error {
	if p == nil {
		return errors.New("host job: no process to bind")
	}
	h, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(p.Pid))
	if err != nil {
		return fmt.Errorf("opening host pid %d to assign it to its job: %w", p.Pid, err)
	}
	defer windows.CloseHandle(h)
	if err := windows.AssignProcessToJobObject(t.job, h); err != nil {
		return fmt.Errorf("assigning host pid %d to its job: %w", p.Pid, err)
	}
	t.pid = p.Pid
	return nil
}

func (t *jobTree) terminate() {
	if t.pid != 0 {
		_ = taskkill(t.pid, false)
	}
}

func (t *jobTree) kill() {
	if t.pid == 0 {
		return
	}
	_ = taskkill(t.pid, true)
	if t.job != 0 {
		_ = windows.TerminateJobObject(t.job, 1)
	}
}

func (t *jobTree) gone() bool {
	if t.closed {
		return t.observed && t.lastAlive == 0
	}
	if t.job == 0 {
		return true
	}
	alive, err := t.activeProcesses()
	return err == nil && alive == 0
}

func (t *jobTree) close() {
	if t.job == 0 {
		return
	}
	alive, err := t.activeProcesses()
	t.lastAlive, t.observed, t.closed = alive, err == nil, true
	_ = windows.CloseHandle(t.job)
	t.job = 0
}

func (t *jobTree) activeProcesses() (int, error) {
	var info struct {
		TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime int64
		TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses     uint32
	}
	var returned uint32
	if err := windows.QueryInformationJobObject(t.job, windows.JobObjectBasicAccountingInformation,
		uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)), &returned); err != nil {
		return 0, err
	}
	return int(info.ActiveProcesses), nil
}

func (h *hostProcess) awaitEnd(limit time.Duration) bool { return h.awaitTree(time.Now().Add(limit)) }
func exitedOnSignal(*os.ProcessState) string             { return "" }

func taskkill(pid int, force bool) error {
	args := []string{"/PID", strconv.Itoa(pid), "/T"}
	if force {
		args = append(args, "/F")
	}
	ctx, cancel := context.WithTimeout(context.Background(), taskkillTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "taskkill", args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW, HideWindow: true}
	return cmd.Run()
}

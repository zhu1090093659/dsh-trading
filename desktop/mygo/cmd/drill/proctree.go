package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	pollInterval  = 50 * time.Millisecond
	residueQuiet  = 300 * time.Millisecond
	reapWait      = 10 * time.Second
	proctreeUsage = "proctree: observe a shell's process tree and write JSON evidence.\n  mygo-drill proctree [flags] [-- command args...]\n"
)

type (
	process struct {
		pid, ppid       int
		exe, cmd, start string
	}
	procRecord struct {
		PID     int    `json:"pid"`
		PPID    int    `json:"ppid"`
		Exe     string `json:"exe"`
		Cmdline string `json:"cmdline"`
		InTree  bool   `json:"inTree"`
	}
	snapshot struct {
		at        time.Time
		total     int
		processes []process
	}
	lister  func() ([]process, error)
	tracker struct {
		root int
		seen map[string]process
	}
	proctreeOptions struct {
		out, report, shell             string
		settle, appear, grace, residue time.Duration
	}
	proctreeEvidence struct {
		command                 []string
		startedAt               time.Time
		shellPID                int
		before, running, after  snapshot
		tracked                 *tracker
		settled, exited, forced bool
		quit                    string
		exitCode                *int
	}
	proctreePhase struct {
		TakenAt   string       `json:"takenAt"`
		Total     int          `json:"totalProcesses"`
		Processes []procRecord `json:"processes"`
	}
	proctreeReport struct {
		Mode       string        `json:"mode"`
		StartedAt  string        `json:"startedAt"`
		FinishedAt string        `json:"finishedAt"`
		Command    []string      `json:"command"`
		ShellPID   int           `json:"shellPid"`
		Quit       string        `json:"quitRequest,omitempty"`
		Settled    bool          `json:"treeSettled"`
		Exited     bool          `json:"exitedOnRequest"`
		Forced     bool          `json:"forced"`
		ExitCode   *int          `json:"exitCode"`
		Tracked    int           `json:"trackedProcesses"`
		Residual   []procRecord  `json:"residual"`
		Before     proctreePhase `json:"before"`
		Running    proctreePhase `json:"running"`
		After      proctreePhase `json:"after"`
		OK         bool          `json:"ok"`
		Reason     string        `json:"reason,omitempty"`
	}
)

func (p process) identity() string { return strconv.Itoa(p.pid) + "@" + p.start }
func sortByPID(s []process) {
	slices.SortFunc(s, func(a, b process) int { return cmp.Compare(a.pid, b.pid) })
}

func treeOf(processes []process, root int) []process {
	byPID := make(map[int]process, len(processes))
	for _, p := range processes {
		byPID[p.pid] = p
	}
	tree := make([]process, 0, len(processes))
	for _, p := range processes {
		for pid, steps := p.pid, 0; steps <= len(byPID); steps++ {
			if pid == root {
				tree = append(tree, p)
				break
			}
			parent, ok := byPID[pid]
			if !ok || parent.ppid == pid || parent.ppid == 0 {
				break
			}
			pid = parent.ppid
		}
	}
	sortByPID(tree)
	return tree
}

func treeSignature(tree []process) string {
	ids := make([]string, len(tree))
	for i, p := range tree {
		ids[i] = p.identity()
	}
	slices.Sort(ids)
	return strings.Join(ids, ",")
}

func newTracker(root int) *tracker { return &tracker{root: root, seen: map[string]process{}} }
func (t *tracker) count() int      { return len(t.seen) }
func (t *tracker) add(tree []process) {
	for _, p := range tree {
		t.seen[p.identity()] = p
	}
}
func (t *tracker) survivors(processes []process) []process {
	var alive []process
	for _, p := range processes {
		if _, ok := t.seen[p.identity()]; ok && p.pid != t.root {
			alive = append(alive, p)
		}
	}
	sortByPID(alive)
	return alive
}
func (t *tracker) residue(final snapshot) []procRecord {
	return recordsOf(t.survivors(final.processes), true)
}

func recordsOf(procs []process, inTree bool) []procRecord {
	out := make([]procRecord, len(procs))
	for i, p := range procs {
		out[i] = procRecord{p.pid, p.ppid, p.exe, p.cmd, inTree}
	}
	return out
}

func settleStable(list lister, selectFn func([]process) (kept, subset []process, emptyResult bool), minSubset int, quiet, limit time.Duration) (snapshot, bool, error) {
	deadline := time.Now().Add(limit)
	var prev string
	var since time.Time
	for havePrev := false; ; time.Sleep(pollInterval) {
		processes, err := list()
		now := time.Now()
		if err != nil {
			return snapshot{at: now}, false, err
		}
		kept, subset, emptyResult := selectFn(processes)
		reading := snapshot{at: now, total: len(processes), processes: kept}
		if len(subset) == 0 {
			return reading, emptyResult, nil
		}
		if sig := treeSignature(subset); !havePrev || sig != prev {
			prev, since, havePrev = sig, now, true
		} else if now.Sub(since) >= quiet && len(subset) >= minSubset {
			return reading, true, nil
		}
		if !now.Before(deadline) {
			return reading, false, nil
		}
	}
}

func settleTree(list lister, root int, quiet, limit time.Duration) (snapshot, *tracker, bool, error) {
	tracked := newTracker(root)
	reading, ok, err := settleStable(list, func(procs []process) ([]process, []process, bool) {
		tree := treeOf(procs, root)
		tracked.add(tree)
		return tree, tree, false
	}, 2, quiet, limit)
	return reading, tracked, ok, err
}

func settleResidue(list lister, tracked *tracker, quiet, limit time.Duration) (snapshot, bool) {
	reading, ok, err := settleStable(list, func(procs []process) ([]process, []process, bool) {
		return procs, tracked.survivors(procs), true
	}, 1, quiet, limit)
	return reading, err == nil && ok
}

func runProctree(args []string, stderr io.Writer) int {
	var opts proctreeOptions
	flags := flag.NewFlagSet("proctree", flag.ContinueOnError)
	flags.SetOutput(stderr)
	flags.StringVar(&opts.out, "out", defaultEnv("DRILL_OUT", "."), "report dir")
	flags.StringVar(&opts.report, "report", "", "report file")
	flags.StringVar(&opts.shell, "shell", "", "shell executable")
	flags.DurationVar(&opts.settle, "settle", 1500*time.Millisecond, "stability window")
	flags.DurationVar(&opts.appear, "appear", 60*time.Second, "max settle wait")
	flags.DurationVar(&opts.grace, "grace", 30*time.Second, "quit grace")
	flags.DurationVar(&opts.residue, "residue", 5*time.Second, "drain wait")
	flags.Usage = func() { fmt.Fprint(stderr, proctreeUsage); flags.PrintDefaults() }
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}
	command := flags.Args()
	if len(command) == 0 {
		sh, err := defaultShell(opts.shell)
		if err != nil {
			fmt.Fprintf(stderr, "proctree: %v\n", err)
			return 2
		}
		command = []string{sh}
	}
	evidence, err := observeTree(command, opts, stderr)
	if err != nil {
		fmt.Fprintf(stderr, "proctree: %v\n", err)
		return 2
	}
	rep := evidence.report()
	path := opts.report
	if path == "" {
		path = filepath.Join(opts.out, fmt.Sprintf("proctree-%d.json", os.Getpid()))
	}
	if err := writeJSON(path, rep); err != nil {
		fmt.Fprintf(stderr, "proctree: writing %s: %v\n", path, err)
		return 2
	}
	verdict := map[bool]string{true: "PASS", false: "FAIL"}[rep.OK]
	fmt.Fprintf(stderr, "proctree: %s shellPid=%d exitedOnRequest=%v forced=%v tracked=%d residual=%d report=%s\n",
		verdict, rep.ShellPID, rep.Exited, rep.Forced, rep.Tracked, len(rep.Residual), path)
	if rep.Reason != "" {
		fmt.Fprintf(stderr, "proctree: %s\n", rep.Reason)
		return 1
	}
	return 0
}

func observeTree(command []string, opts proctreeOptions, stderr io.Writer) (proctreeEvidence, error) {
	ev := proctreeEvidence{command: command, startedAt: time.Now()}
	before, err := listProcesses()
	if err != nil {
		return ev, fmt.Errorf("reading the process table before the shell starts: %w", err)
	}
	wantExe := strings.ToLower(filepath.Base(command[0]))
	var matched []process
	for _, p := range before {
		if strings.ToLower(p.exe) == wantExe {
			matched = append(matched, p)
		}
	}
	ev.before = snapshot{at: time.Now(), total: len(before), processes: matched}

	cmd := exec.Command(command[0], command[1:]...)
	cmd.Stdout, cmd.Stderr, cmd.WaitDelay = stderr, stderr, 3*time.Second
	if err := cmd.Start(); err != nil {
		return ev, fmt.Errorf("starting %s: %w", strings.Join(command, " "), err)
	}
	ev.shellPID = cmd.Process.Pid
	waited := make(chan error, 1)
	go func() { waited <- cmd.Wait() }()

	if ev.running, ev.tracked, ev.settled, err = settleTree(listProcesses, ev.shellPID, opts.settle, opts.appear); err != nil {
		_ = killProcess(ev.shellPID)
		<-waited
		return ev, fmt.Errorf("reading the shell's tree: %w", err)
	}
	if quit, err := requestQuit(ev.shellPID); err == nil {
		ev.quit = quit
	}
	select {
	case waitErr := <-waited:
		ev.exited, ev.exitCode = true, exitCode(waitErr)
	case <-time.After(opts.grace):
		ev.forced = true
		_ = killProcess(ev.shellPID)
		select {
		case waitErr := <-waited:
			ev.exitCode = exitCode(waitErr)
		case <-time.After(reapWait):
		}
	}
	ev.after, _ = settleResidue(listProcesses, ev.tracked, residueQuiet, opts.residue)
	return ev, nil
}

func makePhase(reading snapshot, records []procRecord) proctreePhase {
	return proctreePhase{reading.at.UTC().Format(time.RFC3339Nano), reading.total, records}
}

func (e proctreeEvidence) report() proctreeReport {
	if e.tracked == nil {
		e.tracked = newTracker(e.shellPID)
	}
	residual := e.tracked.residue(e.after)
	out := proctreeReport{
		Mode: "proctree", StartedAt: e.startedAt.UTC().Format(time.RFC3339Nano),
		FinishedAt: time.Now().UTC().Format(time.RFC3339Nano), Command: e.command,
		ShellPID: e.shellPID, Quit: e.quit, Settled: e.settled, Exited: e.exited, Forced: e.forced,
		ExitCode: e.exitCode, Tracked: e.tracked.count(), Residual: residual,
		Before:  makePhase(e.before, recordsOf(e.before.processes, false)),
		Running: makePhase(e.running, recordsOf(e.running.processes, true)),
		After:   makePhase(e.after, residual),
	}
	switch {
	case !out.Exited:
		out.Reason = "the shell did not exit when it was asked to"
	case out.Forced:
		out.Reason = "the shell ignored the quit request and was killed, so its own shutdown never ran"
	case !out.Settled:
		out.Reason = "the shell's tree never settled, so there was nothing to measure"
	case out.Tracked <= 1:
		out.Reason = "the shell started no process tree, so nothing proves the tree is reclaimed"
	case len(out.Residual) > 0:
		out.Reason = "processes of the shell's tree outlived it"
	}
	out.OK = out.Reason == ""
	return out
}

func defaultShell(given string) (string, error) {
	if given != "" {
		return given, nil
	}
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	name := "mygo"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	path := filepath.Join(filepath.Dir(self), name)
	if _, err := os.Stat(path); err != nil {
		return "", fmt.Errorf("no shell at %s: pass --shell", path)
	}
	return path, nil
}

func exitCode(waited error) *int {
	var exit *exec.ExitError
	if errors.As(waited, &exit) {
		c := exit.ExitCode()
		return &c
	}
	if waited == nil || errors.Is(waited, exec.ErrWaitDelay) {
		c := 0
		return &c
	}
	return nil
}

func writeJSON(path string, value any) error {
	blob, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, append(blob, '\n'), 0o644)
}

func findProcessesByCommandLine(pattern string) ([]int, error) {
	processes, err := listProcesses()
	if err != nil {
		return nil, err
	}
	var pids []int
	for _, p := range processes {
		if strings.Contains(p.cmd, pattern) {
			pids = append(pids, p.pid)
		}
	}
	slices.Sort(pids)
	return pids, nil
}

func defaultEnv(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

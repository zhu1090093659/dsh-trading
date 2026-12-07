// Command mygo-drill drives acceptance runs of the mygo shell and writes JSON evidence.
package main

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"github.com/dshtrading/desktop-mygo/internal/recovery"
	"github.com/dshtrading/desktop-mygo/internal/shell"
)

//go:embed selfcheck.js
var selfcheckJS string

const (
	drillName    = "DSH Mygo Drill"
	watchdog     = 8 * time.Minute
	phaseWait    = 120 * time.Second
	exitWait     = 20 * time.Second
	subscribeJS  = `(function(){if(window.__drill)return 'already';window.__drill={status:null,error:null};window.desktop.onStatus(function(t){window.__drill.status=String(t)});window.desktop.onError(function(p){window.__drill.error=String(p&&p.message)});return 'subscribed'})()`
	receiptsJS   = `(function(){var s=window.__drill||{};return{status:s.status==null?'':String(s.status),error:s.error==null?'':String(s.error)}})()`
	errorStateJS = `(function(){var m=document.getElementById('message'),l=document.getElementById('log'),v=document.getElementById('vcredist');return{page:String(window.__dshShellPage||''),message:m?m.textContent:'',logLength:l?l.textContent.length:-1,vcredistVisible:v?v.style.display!=='none':false,readyState:String(document.readyState)}})()`
	clickRetryJS = `(function(){if(window.__dshShellPage!=='error')return 'not-the-error-page:'+String(window.__dshShellPage||'none');var b=document.getElementById('retry');if(!b)return 'no-retry-button';b.click();return 'clicked'})()`
	usage        = "mygo-drill [proctree [flags]] (GUI phases use DRILL_OUT and DRILL_MODE=cookies|bridge|recovery|policy)\n"
)

var desktopMembers = []string{"onStatus", "onError", "retry", "revealLog", "openVCRedistDownload", "quit", "relaunch"}

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "proctree":
			os.Exit(runProctree(os.Args[2:], os.Stderr))
		case "help", "-h", "-help", "--help":
			fmt.Fprint(os.Stderr, usage)
			return
		}
	}
	out, mode := os.Getenv("DRILL_OUT"), defaultEnv("DRILL_MODE", "cookies")
	if out == "" || !slices.Contains([]string{"cookies", "bridge", "recovery", "policy"}, mode) {
		fmt.Fprintf(os.Stderr, "drill: DRILL_OUT required and valid DRILL_MODE (got out=%q mode=%q)\n", out, mode)
		os.Exit(2)
	}
	run := &drill{out: out, mode: mode, phase: mode, started: time.Now(), methods: map[string]*method{}, checks: map[string]bool{}}
	for _, name := range desktopMembers {
		run.methods[name] = &method{}
	}
	mygo.App.OnQuit(run.writeReport)
	time.AfterFunc(watchdog, func() { run.abort("the drill timed out") })
	if err := shell.New(shell.Options{Name: drillName, OnLoaded: run.onLoaded}).Run(); err != nil {
		run.abort("the shell exited with an error: " + err.Error())
	}
}

type (
	pageState struct {
		Origin         string   `json:"origin"`
		Href           string   `json:"href"`
		Title          string   `json:"title"`
		ReadyState     string   `json:"readyState"`
		TextLen        int      `json:"textLen"`
		PluginStyles   int      `json:"pluginStyles"`
		Present        []string `json:"present"`
		Missing        []string `json:"missing"`
		DesktopPresent bool     `json:"desktopPresent"`
	}
	method struct {
		Present  bool   `json:"present"`
		Invoked  bool   `json:"invoked"`
		Observed string `json:"observed"`
	}
	errorState struct {
		Page            string `json:"page"`
		Message         string `json:"message"`
		LogLength       int    `json:"logLength"`
		VCRedistVisible bool   `json:"vcredistVisible"`
		ReadyState      string `json:"readyState"`
	}
	step struct {
		Name     string `json:"step"`
		OK       bool   `json:"ok"`
		Observed string `json:"observed"`
	}
	logEvidence struct {
		Path          string   `json:"path"`
		RestartLines  []string `json:"restartLines,omitempty"`
		BudgetLines   []string `json:"budgetSpentLines,omitempty"`
		RendererLines []string `json:"rendererLines,omitempty"`
		BlockedLines  []string `json:"blockedLines,omitempty"`
	}
	report struct {
		Mode       string             `json:"mode"`
		Phase      string             `json:"phase"`
		PID        int                `json:"pid"`
		StartedAt  string             `json:"startedAt"`
		FinishedAt string             `json:"finishedAt"`
		OK         bool               `json:"ok"`
		Error      string             `json:"error,omitempty"`
		Checks     map[string]bool    `json:"checks"`
		Metrics    shell.Metrics      `json:"metrics"`
		Page       pageState          `json:"page"`
		Methods    map[string]*method `json:"desktopMethods"`
		Steps      []step             `json:"steps,omitempty"`
		Log        logEvidence        `json:"log,omitempty"`
	}
	drill struct {
		out, mode, phase string
		mu               sync.Mutex
		sh               *shell.Shell
		runOnce          sync.Once
		lastPage         pageState
		methods          map[string]*method
		checks           map[string]bool
		failure          string
		started          time.Time
		written          bool
		steps            []step
		logOffset        int64
	}
)

func poll[T any](limit, interval time.Duration, fn func() (T, bool)) (T, bool) {
	for deadline := time.Now().Add(limit); ; time.Sleep(interval) {
		if val, ok := fn(); ok || time.Now().After(deadline) {
			return val, ok
		}
	}
}

func evalAs[T any](d *drill, code string) (T, error) {
	if p := d.page(); p != nil {
		return mygo.EvalAs[T](p, code)
	}
	var zero T
	return zero, errors.New("the shell has no page")
}

func (d *drill) onLoaded(s *shell.Shell) {
	d.mu.Lock()
	d.sh = s
	d.mu.Unlock()
	d.runOnce.Do(func() { go d.run() })
}

func (d *drill) run() {
	if d.mode == "bridge" {
		d.phase = "bridge-1"
		if _, err := os.Stat(filepath.Join(d.out, "bridge-phase-1.done")); err == nil {
			d.phase = "bridge-2"
		}
	}
	if s := d.shellInstance(); s != nil && s.LogPath() != "" {
		if info, err := os.Stat(s.LogPath()); err == nil {
			d.mu.Lock()
			d.logOffset = info.Size()
			d.mu.Unlock()
		}
	}
	d.logf("drill: phase %s", d.phase)
	runners := map[string]func() error{
		"cookies": d.runCookies, "bridge-1": d.runBridgeFirst, "bridge-2": d.runBridgeSecond,
		"recovery": d.runRecovery, "policy": d.runPolicy,
	}
	if err := runners[d.phase](); err != nil {
		d.abort(err.Error())
	}
}

func (d *drill) startPhase(presenceNote string) (pageState, error) {
	state, ok := poll(30*time.Second, 100*time.Millisecond, func() (pageState, bool) {
		st, err := evalAs[pageState](d, selfcheckJS)
		return st, err == nil && st.ReadyState == "complete" && st.TextLen > 0
	})
	if !ok {
		return state, errors.New("the GUI page did not render within 30s")
	}
	d.mu.Lock()
	d.lastPage, d.checks["guiRendered"] = state, true
	if presenceNote != "" {
		for _, name := range desktopMembers {
			d.methods[name].Present, d.methods[name].Observed = slices.Contains(state.Present, name), presenceNote
		}
	}
	d.mu.Unlock()
	return state, nil
}

func (d *drill) quitAndWait(action string) error {
	if action == "quit" {
		mygo.App.Quit()
	}
	<-time.After(exitWait)
	return errors.New("the app did not " + action + " within " + exitWait.String())
}

func (d *drill) scheduleBridgeAndDone(state pageState, methodName, doneFile, waitAction string) error {
	if _, err := evalAs[string](d, `(function(){setTimeout(function(){window.desktop.`+methodName+`()},0);return 'scheduled'})()`); err != nil {
		return err
	}
	d.record(methodName, slices.Contains(state.Present, methodName), "scheduled")
	if methodName == "relaunch" {
		d.mu.Lock()
		_ = writeJSON(filepath.Join(d.out, "bridge-methods.json"), d.methods)
		d.mu.Unlock()
	}
	_ = os.WriteFile(filepath.Join(d.out, doneFile), []byte(time.Now().UTC().Format(time.RFC3339Nano)+"\n"), 0o644)
	return d.quitAndWait(waitAction)
}

func (d *drill) runCookies() error {
	state, err := d.startPhase("present but not driven in cookies mode")
	if err != nil {
		return err
	}
	m := d.metrics()
	d.check("desktopBridgePresent", len(state.Missing) == 0)
	d.check("tokenFromHostLine", m.TokenWaitMs > 0)
	d.check("authCookiesAfterLoad", m.CookiesAfter >= 1)
	return d.quitAndWait("quit")
}

func (d *drill) runBridgeFirst() error {
	state, err := d.startPhase("")
	if err != nil {
		return err
	}
	d.check("tokenFromHostLine", d.metrics().TokenWaitMs > 0)
	if _, err := evalAs[string](d, subscribeJS); err != nil {
		return err
	}
	d.shellInstance().SetStatus("drill: status bridge")
	receipt, ok := poll(phaseWait, 200*time.Millisecond, func() (string, bool) {
		r, err := evalAs[struct{ Status, Error string }](d, receiptsJS)
		return r.Status, err == nil && r.Status != ""
	})
	if !ok {
		return errors.New("the GUI page's onStatus callback never fired")
	}
	d.record("onStatus", slices.Contains(state.Present, "onStatus"), "received "+strconv.Quote(receipt))
	d.shellInstance().ShowError("drill: startup problem page", false)
	rendered, err := d.waitErrorPage()
	if err != nil {
		return err
	}
	d.record("onError", slices.Contains(state.Present, "onError"), "rendered "+strconv.Quote(rendered.Message))
	if err := d.clickRetry(d.metrics().Boots); err != nil {
		return err
	}
	m := d.metrics()
	d.record("retry", slices.Contains(state.Present, "retry"), fmt.Sprintf("boot #%d in %dms", m.Boots, m.TokenWaitMs))
	for _, name := range []string{"revealLog", "openVCRedistDownload"} {
		reply, err := evalAs[string](d, "window.desktop."+name+"()")
		if err != nil {
			return err
		}
		d.record(name, slices.Contains(state.Present, name), "reply "+strconv.Quote(reply))
	}
	return d.scheduleBridgeAndDone(state, "relaunch", "bridge-phase-1.done", "relaunch")
}

func (d *drill) runBridgeSecond() error {
	if blob, err := os.ReadFile(filepath.Join(d.out, "bridge-methods.json")); err == nil {
		var saved map[string]*method
		if json.Unmarshal(blob, &saved) == nil {
			d.mu.Lock()
			for name, entry := range saved {
				if entry != nil {
					d.methods[name] = entry
				}
			}
			d.mu.Unlock()
		}
	}
	state, err := d.startPhase("")
	if err != nil {
		return err
	}
	d.check("tokenFromHostLine", d.metrics().TokenWaitMs > 0)
	d.record("relaunch", slices.Contains(state.Present, "relaunch"), "phase two")
	return d.scheduleBridgeAndDone(state, "quit", "bridge-phase-2.done", "app quit")
}

func (d *drill) runRecovery() error {
	if _, err := d.startPhase("present but not driven in recovery mode"); err != nil {
		return err
	}
	d.check("tokenFromHostLine", d.metrics().TokenWaitMs > 0)
	for attempt := 1; attempt <= recovery.Max; attempt++ {
		pid, err := d.killAndWaitBoot()
		if err != nil {
			return fmt.Errorf("attempt %d: %w", attempt, err)
		}
		m := d.metrics()
		ok := m.RestartAttempt == attempt && m.Recoveries == attempt && !m.RestartBudgetSpent
		d.step(fmt.Sprintf("restart attempt %d/%d", attempt, recovery.Max), ok, fmt.Sprintf("pid=%d boot=%d attempt=%d", pid, m.Boots, m.RestartAttempt))
		if !ok {
			return fmt.Errorf("attempt %d: attempt=%d recoveries=%d spent=%v", attempt, m.RestartAttempt, m.Recoveries, m.RestartBudgetSpent)
		}
	}
	boots := d.metrics().Boots
	if _, err := d.killHost(); err != nil {
		return err
	}
	rendered, err := d.waitErrorPage()
	if err != nil {
		return err
	}
	_, settled := poll(4*time.Second, 100*time.Millisecond, func() (struct{}, bool) { return struct{}{}, d.metrics().Boots == boots })
	m := d.metrics()
	if !settled || !m.RestartBudgetSpent || m.RestartAttempt != recovery.Max+1 {
		return d.failStep("budget spent", rendered.Message, "the shell did not stop on the restart budget")
	}
	d.step("budget spent", true, rendered.Message)
	if err := d.clickRetry(m.Boots); err != nil {
		return err
	}
	if _, err := d.killAndWaitBoot(); err != nil {
		return err
	}
	after := d.metrics()
	if after.RestartAttempt != 1 || after.RestartBudgetSpent {
		return d.failStep("retry handed the budget back", fmt.Sprintf("boot=%d attempt=%d", after.Boots, after.RestartAttempt), "Retry did not hand the restart budget back")
	}
	d.step("retry handed the budget back", true, fmt.Sprintf("boot=%d attempt=%d", after.Boots, after.RestartAttempt))
	d.check("restartBudget", true)
	return d.quitAndWait("quit")
}

func (d *drill) killAndWaitBoot() (int, error) {
	boots := d.metrics().Boots
	pid, err := d.killHost()
	if err != nil {
		return 0, err
	}
	return pid, d.waitGui(boots + 1)
}

func (d *drill) runPolicy() error {
	state, err := d.startPhase("present but not driven in policy mode")
	if err != nil {
		return err
	}
	d.check("desktopBridgePresent", len(state.Missing) == 0)
	if _, err := evalAs[string](d, `(function(){window.__drillPolicy='alive';return 'marked'})()`); err != nil {
		return err
	}
	origin := d.shellInstance().Origin()
	before, err := evalAs[string](d, "String(location.href)")
	if err != nil {
		return err
	}
	probes := []struct {
		name, js, forbid string
		wants            []string
		sameHref         bool
	}{
		{"renderer log", `console.error('drill: renderer log probe');'ok'`, "", []string{"[renderer] error"}, false},
		{"navigation off the origin", `location.href='https://example.com/drill-navigation-probe';'ok'`, "", []string{"blocked a navigation to https://example.com/drill-navigation-probe", "opening https://example.com/drill-navigation-probe in the system browser"}, true},
		{"window.open off the origin", `window.open('https://example.com/drill-window-open-probe');'ok'`, "", []string{"denied a window.open() for https://example.com/drill-window-open-probe", "opening https://example.com/drill-window-open-probe in the system browser"}, false},
		{"window.open on the origin", `window.open('` + origin + `/drill-window-open-probe');'ok'`, "opening " + origin + "/drill-window-open-probe in the system browser", []string{"denied a window.open() for " + origin + "/drill-window-open-probe"}, false},
	}
	for _, p := range probes {
		if _, err := evalAs[string](d, p.js); err != nil {
			return err
		}
		var seen []string
		for _, want := range p.wants {
			line, ok := poll(20*time.Second, 100*time.Millisecond, func() (string, bool) {
				if lines := d.logLines(want); len(lines) > 0 {
					return lines[0], true
				}
				return "", false
			})
			if !ok {
				return d.failStep(p.name, "the host log never carried "+strconv.Quote(want), "the host log never carried "+strconv.Quote(want))
			}
			seen = append(seen, line)
		}
		if p.sameHref {
			time.Sleep(500 * time.Millisecond)
			if after, err := evalAs[string](d, "String(location.href)"); err != nil || after != before {
				return d.failStep(p.name, after, "navigation changed page href")
			}
		}
		if p.forbid != "" {
			if _, leaked := poll(2*time.Second, 100*time.Millisecond, func() (struct{}, bool) { return struct{}{}, len(d.logLines(p.forbid)) > 0 }); leaked {
				return d.failStep(p.name, "leaked to system browser", "loopback window.open left for system browser")
			}
		}
		d.step(p.name, true, strings.Join(seen, " / "))
	}
	if alive, err := evalAs[string](d, "String(window.__drillPolicy || '')"); err != nil || alive != "alive" {
		return d.failStep("the page survived", alive, "the shell's page did not survive the policy probes")
	}
	d.step("the page survived", true, "alive")
	d.check("pagePolicy", true)
	return d.quitAndWait("quit")
}

func (d *drill) clickRetry(boots int) error {
	if clicked, err := evalAs[string](d, clickRetryJS); err != nil {
		return err
	} else if clicked != "clicked" {
		return errors.New("Retry button did not answer: " + clicked)
	}
	return d.waitGui(boots + 1)
}

func (d *drill) killHost() (int, error) {
	pattern := fmt.Sprintf("bin.js --profile trading-web --no-open --host 127.0.0.1 --port %d", d.metrics().Port)
	pids, err := findProcessesByCommandLine(pattern)
	if err != nil || len(pids) == 0 {
		return 0, fmt.Errorf("finding host %q: pids=%v err=%v", pattern, pids, err)
	}
	return pids[0], killProcess(pids[0])
}

func (d *drill) waitErrorPage() (errorState, error) {
	st, ok := poll(phaseWait, 200*time.Millisecond, func() (errorState, bool) {
		s, err := evalAs[errorState](d, errorStateJS)
		return s, err == nil && s.Page == "error" && s.Message != ""
	})
	if !ok {
		return errorState{}, errors.New("the error page never rendered a desktop:error payload")
	}
	return st, nil
}

func (d *drill) waitGui(want int) error {
	origin := d.shellInstance().Origin()
	_, ok := poll(phaseWait, 200*time.Millisecond, func() (struct{}, bool) {
		if d.metrics().Boots >= want {
			if st, err := evalAs[pageState](d, selfcheckJS); err == nil && st.Origin == origin && st.ReadyState == "complete" && len(st.Missing) == 0 {
				d.mu.Lock()
				d.lastPage = st
				d.mu.Unlock()
				return struct{}{}, true
			}
		}
		return struct{}{}, false
	})
	if !ok {
		return errors.New("the GUI did not come back within " + phaseWait.String())
	}
	return nil
}

func (d *drill) failStep(name, obs, msg string) error {
	d.step(name, false, obs)
	return errors.New(msg)
}
func (d *drill) check(name string, ok bool)      { d.mu.Lock(); d.checks[name] = ok; d.mu.Unlock() }
func (d *drill) shellInstance() *shell.Shell     { d.mu.Lock(); defer d.mu.Unlock(); return d.sh }
func (d *drill) logf(format string, args ...any) { fmt.Fprintf(os.Stderr, format+"\n", args...) }
func (d *drill) record(name string, present bool, observed string) {
	d.mu.Lock()
	d.methods[name] = &method{Present: present, Invoked: true, Observed: observed}
	d.mu.Unlock()
}
func (d *drill) step(name string, ok bool, observed string) {
	d.mu.Lock()
	d.steps = append(d.steps, step{name, ok, observed})
	d.mu.Unlock()
	d.logf("drill: step %q ok=%v: %s", name, ok, observed)
}
func (d *drill) metrics() shell.Metrics {
	if s := d.shellInstance(); s != nil {
		return s.Metrics()
	}
	return shell.Metrics{}
}
func (d *drill) page() *mygo.Page {
	if s := d.shellInstance(); s != nil && s.Window() != nil {
		return s.Window().Page()
	}
	return nil
}
func (d *drill) abort(reason string) {
	d.mu.Lock()
	if d.failure == "" {
		d.failure = reason
	}
	d.mu.Unlock()
	d.logf("drill: FAILED: %s", reason)
	mygo.App.Quit()
}

func (d *drill) logLines(want string) []string {
	s := d.shellInstance()
	if s == nil || s.LogPath() == "" {
		return nil
	}
	blob, err := os.ReadFile(s.LogPath())
	if err != nil {
		return nil
	}
	d.mu.Lock()
	offset := int(d.logOffset)
	d.mu.Unlock()
	if offset > 0 && offset <= len(blob) {
		blob = blob[offset:]
	}
	var found []string
	for _, line := range strings.Split(string(blob), "\n") {
		if strings.Contains(line, want) {
			found = append(found, line)
		}
	}
	return found
}

func (d *drill) writeReport() {
	d.mu.Lock()
	if d.written {
		d.mu.Unlock()
		return
	}
	d.written = true
	methods, checks := make(map[string]*method, len(d.methods)), maps.Clone(d.checks)
	for k, v := range d.methods {
		c := *v
		methods[k] = &c
	}
	page, failure, phase, started, steps := d.lastPage, d.failure, d.phase, d.started, slices.Clone(d.steps)
	d.mu.Unlock()

	metrics := d.metrics()
	for name, entry := range methods {
		if metrics.BridgeCalls[name] > 0 {
			entry.Invoked = true
		}
	}
	allPresent := func(skip string) bool {
		return !slices.ContainsFunc(desktopMembers, func(n string) bool {
			return n != skip && (methods[n] == nil || !methods[n].Present || !methods[n].Invoked)
		})
	}
	if phase == "bridge-1" {
		checks["bridgeSixOfSeven"] = allPresent("quit")
	} else if phase == "bridge-2" {
		checks["bridgeCallOK"] = allPresent("")
	}
	ok := failure == ""
	for _, passed := range checks {
		ok = ok && passed
	}
	res := report{
		Mode: d.mode, Phase: phase, PID: os.Getpid(),
		StartedAt: started.UTC().Format(time.RFC3339Nano), FinishedAt: time.Now().UTC().Format(time.RFC3339Nano),
		OK: ok, Error: failure, Checks: checks, Metrics: metrics, Page: page, Methods: methods, Steps: steps,
	}
	if d.mode == "recovery" || d.mode == "policy" {
		clip := func(s []string, n int) []string { return s[:min(len(s), n)] }
		if s := d.shellInstance(); s != nil {
			res.Log.Path = s.LogPath()
		}
		res.Log.RestartLines = clip(d.logLines("restarting the host (attempt "), 8)
		res.Log.BudgetLines = clip(d.logLines("host restart budget spent"), 4)
		res.Log.RendererLines = clip(d.logLines("[renderer] "), 8)
		res.Log.BlockedLines = clip(append(d.logLines("blocked a navigation to "), d.logLines("denied a window.open() for ")...), 8)
	}
	path := filepath.Join(d.out, fmt.Sprintf("report-%s-%d.json", phase, os.Getpid()))
	if err := writeJSON(path, res); err != nil {
		d.logf("drill: writing %s failed: %v", path, err)
		return
	}
	d.logf("drill: wrote %s", path)
}

// Package shell is the mygo desktop shell for the dsh trading GUI.
package shell

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"github.com/dshtrading/desktop-mygo/internal/cohort"
	"github.com/dshtrading/desktop-mygo/internal/cookies"
	"github.com/dshtrading/desktop-mygo/internal/hostwait"
	"github.com/dshtrading/desktop-mygo/internal/launch"
	"github.com/dshtrading/desktop-mygo/internal/overlay"
	"github.com/dshtrading/desktop-mygo/internal/policy"
	"github.com/dshtrading/desktop-mygo/internal/profile"
	"github.com/dshtrading/desktop-mygo/internal/proxy"
	"github.com/dshtrading/desktop-mygo/internal/recovery"
	"github.com/dshtrading/desktop-mygo/internal/renderer"
)

const (
	readyTimeout     = 180 * time.Second
	guiLoadTimeout   = 60 * time.Second
	stopGrace        = 5 * time.Second
	killWait         = 4 * time.Second
	logTailLines     = 200
	windowTitle      = "dsh-trading"
	localPageTimeout = 5 * time.Second
	splashMarker     = "splash"
	errorMarker      = "error"
)

type (
	Options struct {
		Name     string
		StateKey string
		OnLoaded func(*Shell)
	}
	Metrics struct {
		Home                 string         `json:"home"`
		Port                 int            `json:"port"`
		HostCmd              string         `json:"hostCmd"`
		Boots                int            `json:"boots"`
		TokenWaitMs          int64          `json:"tokenWaitMs"`
		CookiesBefore        int            `json:"authCookiesBefore"`
		CookiesPruned        int            `json:"authCookiesPruned"`
		CookiesAfter         int            `json:"authCookiesAfter"`
		KillMs               int64          `json:"killMs"`
		ProcessGroupGone     bool           `json:"processGroupGone"`
		HostExit             string         `json:"hostExit"`
		BridgeCalls          map[string]int `json:"bridgeCalls"`
		UnexpectedExits      int            `json:"unexpectedExits"`
		Recoveries           int            `json:"recoveries"`
		RenderProcessCrashes int            `json:"renderProcessCrashes,omitempty"`
		RenderRecoveries     int            `json:"renderRecoveries,omitempty"`
		ProfileAction        string         `json:"profileAction"`
		PrimaryRuntime       string         `json:"primaryRuntime"`
		RestartAttempt       int            `json:"restartAttempt"`
		RestartBudgetSpent   bool           `json:"restartBudgetSpent"`
		Error                string         `json:"error,omitempty"`
	}
	Shell struct {
		opts                Options
		mu                  sync.Mutex
		metrics             Metrics
		logTail             []string
		logFile             *os.File
		logName             string
		win                 *mygo.Window
		host                *hostProcess
		booting             bool
		pendingOverlayTrial bool
		port                int
		origin              string
		targetURL           string
		tearingDown         bool
		keepRunning         func()
		offSecondInstance   func()
		tokens              *hostwait.URLWaiter
		budget              *recovery.Budget
		renderBudget        *recovery.Budget
		reloadPage          func()
		teardownOnce        sync.Once
	}
)

func New(opts Options) *Shell {
	s := &Shell{opts: opts, metrics: Metrics{BridgeCalls: map[string]int{}}, tokens: &hostwait.URLWaiter{}, budget: recovery.NewBudget(), renderBudget: recovery.NewBudget()}
	mygo.BindAs("Desktop", desktopService{shell: s})
	return s
}

func (s *Shell) setMetrics(fn func(*Metrics)) { s.mu.Lock(); fn(&s.metrics); s.mu.Unlock() }
func (s *Shell) Origin() string               { s.mu.Lock(); defer s.mu.Unlock(); return s.origin }
func (s *Shell) takeHost() *hostProcess {
	s.mu.Lock()
	defer s.mu.Unlock()
	h := s.host
	s.host = nil
	return h
}
func (s *Shell) rendererLog(e renderer.Entry) {
	if line := renderer.Line(e); line != "" {
		s.logf("%s", line)
	}
}

func (s *Shell) onConsoleMessage(m mygo.ConsoleMessage) {
	s.rendererLog(renderer.Entry{Level: string(m.Level), Message: m.Text, Source: m.URL, Line: m.Line})
}

func (s *Shell) Run() error {
	if s.opts.Name != "" {
		mygo.App.SetName(s.opts.Name)
	}
	if !mygo.App.RequestSingleInstanceLock() {
		return nil
	}
	offSecond := mygo.App.OnSecondInstance(func([]string, string) { s.focusWindow() })
	s.mu.Lock()
	s.offSecondInstance = offSecond
	s.mu.Unlock()
	mygo.App.OnBeforeQuit(func(*mygo.QuitEvent) { s.teardown() })
	mygo.App.WhenReady(func() { s.onReady(func() { go s.boot() }) })
	err := mygo.App.Run()
	s.teardown()
	return err
}

// onReady always boots the shell's own bundled trading-web host on a free
// loopback port. It never probes http://127.0.0.1:3080/ or hands off to the
// system browser (duplicate dsh-trading launches are handled by
// RequestSingleInstanceLock and OnSecondInstance).
func (s *Shell) onReady(startBoot func()) {
	release := mygo.Power.KeepRunning("Running dsh trading host")
	s.mu.Lock()
	s.keepRunning = release
	s.mu.Unlock()
	s.openLog()
	port, err := launch.FindFreePort()
	if err != nil {
		s.ShowError(fmt.Sprintf("no free loopback port: %v", err), false)
		return
	}
	s.mu.Lock()
	s.port, s.origin = port, fmt.Sprintf("http://127.0.0.1:%d", port)
	s.mu.Unlock()
	startBoot()
}

func (s *Shell) Metrics() Metrics {
	s.mu.Lock()
	defer s.mu.Unlock()
	m := s.metrics
	m.BridgeCalls = maps.Clone(s.metrics.BridgeCalls)
	return m
}

func (s *Shell) Window() *mygo.Window {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.win == nil || s.win.IsDestroyed() {
		return nil
	}
	return s.win
}

func (s *Shell) LogPath() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.logName == "" {
		if dir, err := mygo.App.Path(mygo.PathLogs); err == nil {
			s.logName = filepath.Join(dir, "dsh-host.log")
		}
	}
	return s.logName
}

func (s *Shell) boot() {
	s.mu.Lock()
	if s.booting {
		s.mu.Unlock()
		s.logf("[desktop] a boot is already in progress; ignoring this request")
		return
	}
	s.booting = true
	s.mu.Unlock()
	defer func() { s.mu.Lock(); s.booting = false; s.mu.Unlock() }()
	if err := s.bootOnce(true); err != nil {
		s.logf("[desktop] boot failed: %v", err)
		s.setMetrics(func(m *Metrics) { m.Error = err.Error() })
		s.ShowError(err.Error(), false)
	}
}

func (s *Shell) bootOnce(allowOverlayFallback bool) error {
	resources, err := mygo.App.Path(mygo.PathResources)
	if err != nil {
		return err
	}
	bundled := launch.ResolveRuntimePaths(resources)
	home, _ := os.UserHomeDir()
	sel := launch.SelectDshHome(os.Getenv, home)
	if sel.Ignored != "" {
		s.logf("[desktop] ignored inherited DSH_HOME=%s (not a trading home); using %s", sel.Ignored, sel.Home)
	}
	s.mu.Lock()
	s.metrics.Home = sel.Home
	port, origin := s.port, s.origin
	s.mu.Unlock()
	if port == 0 || origin == "" {
		return errors.New("the shell has no loopback origin")
	}
	s.logf("[desktop] dsh home: %s", sel.Home)
	appVersion := mygo.App.Version()
	chosen := overlay.Select(bundled, sel.Home, appVersion, func(line string) { s.logf("%s", line) })
	paths := chosen.Paths
	isPendingOverlay := chosen.Source == overlay.SourceOverlay && chosen.Overlay != nil && chosen.Overlay.Status == overlay.StatusPending
	s.mu.Lock()
	s.pendingOverlayTrial = isPendingOverlay
	s.mu.Unlock()

	err = s.runBoot(paths, sel.Home, appVersion, port, origin)
	s.mu.Lock()
	s.pendingOverlayTrial = false
	s.mu.Unlock()
	if err != nil {
		if isPendingOverlay && allowOverlayFallback && chosen.Overlay != nil {
			if failed := s.takeHost(); failed != nil {
				s.stopHost(failed)
			}
			overlay.RollbackPending(sel.Home, chosen.Overlay.Version, err.Error(), func(line string) { s.logf("%s", line) })
			return s.bootOnce(false)
		}
		return err
	}
	if chosen.Source == overlay.SourceOverlay && chosen.Overlay != nil {
		overlay.MarkVerified(sel.Home, chosen.Overlay.Version, func(line string) { s.logf("%s", line) })
	}
	return nil
}

func (s *Shell) runBoot(paths launch.RuntimePaths, home, appVersion string, port int, origin string) error {
	s.mu.Lock()
	s.targetURL = ""
	s.mu.Unlock()
	if err := paths.Validate(); err != nil {
		return err
	}
	win, err := s.ensureWindow(origin)
	if err != nil {
		return err
	}
	primary, err := s.prepareProfile(paths, home, appVersion)
	if err != nil {
		return err
	}
	if pruned := cookies.Prune(mygoCookieStore{}, origin+"/"); pruned.Err != nil {
		s.setMetrics(func(m *Metrics) { m.CookiesBefore, m.CookiesPruned = pruned.Before, pruned.Pruned })
		s.logf("[desktop] auth cookie prune failed: %v", pruned.Err)
	} else {
		s.setMetrics(func(m *Metrics) { m.CookiesBefore, m.CookiesPruned = pruned.Before, pruned.Pruned })
		if pruned.Pruned > 0 {
			s.logf("[desktop] pruned %d stale dsh auth cookie(s)", pruned.Pruned)
		}
	}
	if previous := s.takeHost(); previous != nil {
		s.stopHost(previous)
	}
	hooks, err := installHostHooks(filepath.Join(s.userDataDir(), "host-hooks"))
	if err != nil {
		return err
	}
	proxyPlan := proxy.Bootstrap(launch.ProfileDir(home), os.Environ())
	proxyLine := fmt.Sprintf("[desktop] proxy bootstrap: mode=%s source=%s", proxyPlan.Mode, proxyPlan.Source)
	if proxyPlan.HTTPSProxy != "" {
		proxyLine += " https=" + proxy.RedactURL(proxyPlan.HTTPSProxy)
	}
	if proxyPlan.HTTPProxy != "" && proxyPlan.HTTPProxy != proxyPlan.HTTPSProxy {
		proxyLine += " http=" + proxy.RedactURL(proxyPlan.HTTPProxy)
	}
	s.logf("%s", proxyLine)
	var installDir string
	if runtime.GOOS == "windows" {
		if exe, err := os.Executable(); err == nil {
			if abs, err := filepath.Abs(exe); err == nil {
				installDir = filepath.Dir(abs)
			} else {
				installDir = filepath.Dir(exe)
			}
		}
	}
	spec := launch.HostSpec{
		Paths: paths, Hooks: hooks, Port: port, Home: home,
		ShellPID: os.Getpid(), ParentEnv: os.Environ(), ExtraEnv: proxyPlan.EnvOverlay, PrimaryRuntime: primary.Path,
		RuntimeOverlayDir: overlay.RootDir(home), InstallationDirectory: installDir, ShellKind: "mygo", ShellVersion: appVersion,
	}
	s.tokens.Reset()
	s.SetStatus("Starting the dsh host…")
	s.logf("[desktop] spawning host on 127.0.0.1:%d", port)
	host, err := startHost(spec, func(line string) { s.tokens.Observe(line); s.logf("%s", line) }, s.onHostExit)
	if err != nil {
		return fmt.Errorf("the dsh host could not be started: %w", err)
	}
	s.mu.Lock()
	s.host, s.metrics.Port, s.metrics.HostCmd = host, port, spec.Paths.NodeBin+" "+strings.Join(spec.Args(), " ")
	s.mu.Unlock()

	start := time.Now()
	target, err := s.tokens.Wait(host.exited, readyTimeout)
	if err != nil {
		return err
	}
	elapsed := time.Since(start)
	s.setMetrics(func(m *Metrics) { m.Boots++; m.TokenWaitMs = elapsed.Milliseconds() })
	s.logf("[desktop] GUI ready after %dms, loading the tokenized URL", elapsed.Milliseconds())
	s.mu.Lock()
	s.targetURL = target
	s.mu.Unlock()
	if err := win.Page().LoadURL(target); err != nil {
		return err
	}
	if err := s.waitGUILoaded(win, origin); err != nil {
		return err
	}
	if count, err := cookies.Count(mygoCookieStore{}, origin+"/"); err == nil {
		s.setMetrics(func(m *Metrics) { m.CookiesAfter = count })
	} else {
		s.logf("[desktop] counting the cookie jar failed: %v", err)
	}
	s.logf("[desktop] GUI loaded on %s", origin)
	if s.opts.OnLoaded != nil {
		go s.opts.OnLoaded(s)
	}
	return nil
}

func (s *Shell) prepareProfile(paths launch.RuntimePaths, home, appVersion string) (launch.PrimaryRuntime, error) {
	stampText := profile.StampText(profile.ReadStamp(paths.StampFile))
	profileDir := launch.ProfileDir(home)
	action := profile.Decide(profileDir, stampText)
	if action != profile.Leave {
		s.SetStatus(map[profile.Action]string{profile.Seed: "Installing the bundled web profile…", profile.Reseed: "Updating the bundled web profile…"}[action])
		s.logf("[desktop] profile action: %s (%s)", action, stampText)
		if err := profile.Apply(paths.ProfileSeed, profileDir, action, stampText, appVersion); err != nil {
			return launch.PrimaryRuntime{}, err
		}
	}
	s.setMetrics(func(m *Metrics) { m.ProfileAction = string(action) })
	if n := cohort.Normalize(profileDir, paths.HostModules, func(line string) { s.logf("%s", line) }); len(n.Relinked) > 0 {
		s.logf("[desktop] normalized %d core package link(s) to the bundled runtime", len(n.Relinked))
	}
	primary := launch.ResolvePrimaryRuntime(paths.Root, home).WithInherited(os.Getenv(launch.PrimaryRuntimeEnv))
	s.logf("[desktop] primary runtime: %s", primary.LogValue())
	s.setMetrics(func(m *Metrics) { m.PrimaryRuntime = primary.Path })
	return primary, nil
}

func (s *Shell) waitGUILoaded(win *mygo.Window, origin string) error {
	deadline, ticker := time.Now().Add(guiLoadTimeout), time.NewTicker(100*time.Millisecond)
	defer ticker.Stop()
	for {
		if href, err := mygo.EvalAs[string](win.Page(), "location.href"); err == nil && strings.HasPrefix(href, origin) {
			if st, err := mygo.EvalAs[string](win.Page(), "document.readyState"); err == nil && st == "complete" {
				return nil
			}
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("the GUI did not finish loading within %s", guiLoadTimeout)
		}
		select {
		case <-ticker.C:
		case <-s.hostExited():
			return errors.New("the dsh host exited before the GUI loaded")
		}
	}
}

func (s *Shell) showLocalPage(win *mygo.Window, html, marker string) {
	win.Page().LoadHTML(html, "")
	for deadline := time.Now().Add(localPageTimeout); ; time.Sleep(50 * time.Millisecond) {
		if loaded, err := mygo.EvalAs[string](win.Page(), "String(window.__dshShellPage || '')"); err == nil && loaded == marker {
			return
		}
		if time.Now().After(deadline) {
			s.logf("[desktop] the %s page did not load within %s", marker, localPageTimeout)
			return
		}
	}
}

func (s *Shell) windowOptions(origin string) mygo.WindowOptions {
	return mygo.WindowOptions{
		Title: windowTitle, StateKey: s.opts.StateKey, Width: 1440, Height: 900, MinWidth: 960, MinHeight: 600, BackgroundColor: "#0b1220",
		Page: mygo.PageOptions{
			PreloadScript:        bridgeShim,
			TrustedOrigins:       []string{origin},
			HighRefreshRate:      true,
			BackgroundThrottling: mygo.ThrottlingOff,
		},
	}
}

func (s *Shell) ensureWindow(origin string) (*mygo.Window, error) {
	if win := s.Window(); win != nil {
		s.showLocalPage(win, splashPage, splashMarker)
		return win, nil
	}
	win := mygo.NewWindow(s.windowOptions(origin))
	if win == nil {
		return nil, errors.New("mygo created no window")
	}
	s.mu.Lock()
	s.win = win
	s.mu.Unlock()
	page := win.Page()
	page.OnPageTitleUpdated(func(e *mygo.TitleEvent) { e.PreventDefault() })
	page.OnWillNavigate(func(e *mygo.NavigateEvent) {
		if d := policy.Navigation(e.URL); !d.Allow {
			e.PreventDefault()
			s.logf("[desktop] blocked a navigation to %s", launch.MaskText(e.URL))
			if d.External != "" {
				s.openExternal(d.External)
			}
		}
	})
	page.SetWindowOpenHandler(func(req mygo.WindowOpenRequest) *mygo.WindowOptions {
		s.logf("[desktop] denied a window.open() for %s", launch.MaskText(req.URL))
		if d := policy.WindowOpen(req.URL); d.External != "" {
			s.openExternal(d.External)
		}
		return nil
	})
	page.SetPermissionHandler(func(req mygo.PermissionRequest) bool {
		names := make([]string, len(req.Permissions))
		for i, p := range req.Permissions {
			names[i] = string(p)
		}
		if policy.PermissionAllowed(names) {
			return true
		}
		s.logf("[desktop] denied a page permission request (%s) from %s", strings.Join(names, ","), launch.MaskText(req.Origin))
		return false
	})
	page.OnConsoleMessage(s.onConsoleMessage)
	page.OnRenderProcessGone(func(reason string) { go s.onRenderProcessGone(reason) })
	s.showLocalPage(win, splashPage, splashMarker)
	return win, nil
}

func (s *Shell) openExternal(rawURL string) {
	s.logf("[desktop] opening %s in the system browser", launch.MaskText(rawURL))
	if err := mygo.Shell.OpenExternal(rawURL); err != nil {
		s.logf("[desktop] opening %s in the system browser failed: %v", launch.MaskText(rawURL), err)
	}
}

func (s *Shell) onRenderProcessGone(reason string) {
	s.logf("%s", renderer.ProcessGoneLine(reason))
	s.mu.Lock()
	if s.tearingDown || s.booting || s.targetURL == "" || s.host == nil || s.host.exitedAlready() {
		s.mu.Unlock()
		return
	}
	if s.renderBudget == nil {
		s.renderBudget = recovery.NewBudget()
	}
	budget := s.renderBudget
	reload := s.reloadPage
	win := s.win
	s.mu.Unlock()

	if reload == nil {
		if win == nil || win.IsDestroyed() {
			return
		}
		reload = win.Page().Reload
	}
	plan := budget.Record(time.Now())
	s.mu.Lock()
	s.metrics.RenderProcessCrashes++
	if plan.Recover {
		s.metrics.RenderRecoveries++
	}
	s.mu.Unlock()
	if !plan.Recover {
		s.logf("[desktop] renderer restart budget spent; showing the startup-problem page (Retry resets it)")
		if s.Window() != nil {
			s.ShowError(fmt.Sprintf("页面渲染进程多次异常退出（%s），已停止自动重载，请点击重试。", reason), false)
		}
		return
	}
	s.logf("[desktop] renderer process gone (%s); reloading page (attempt %d/%d within %s)", reason, plan.Attempt, plan.Max, plan.WindowShort())
	reload()
}

func (s *Shell) teardown() {
	s.teardownOnce.Do(func() {
		s.mu.Lock()
		s.tearingDown = true
		s.targetURL = ""
		s.mu.Unlock()
		if host := s.takeHost(); host != nil {
			s.stopHost(host)
		}
		s.mu.Lock()
		keepRunning, offSecond, file := s.keepRunning, s.offSecondInstance, s.logFile
		s.keepRunning, s.offSecondInstance, s.logFile = nil, nil, nil
		s.mu.Unlock()
		if offSecond != nil {
			offSecond()
		}
		if keepRunning != nil {
			keepRunning()
		}
		if file != nil {
			_ = file.Close()
		}
	})
}

func (s *Shell) stopHost(host *hostProcess) {
	s.mu.Lock()
	s.targetURL = ""
	s.mu.Unlock()
	start := time.Now()
	exit := host.stop(stopGrace, killWait)
	code, signal := host.exitState()
	s.setMetrics(func(m *Metrics) {
		m.KillMs, m.ProcessGroupGone, m.HostExit = time.Since(start).Milliseconds(), host.groupGone(), exit
	})
	diag := launch.ExitDiagnosticFor(code, signal, platformName())
	s.logf("%s", launch.FormatExitLine(code, signal, true, time.Since(host.startedAt), diag.Message))
}

func (s *Shell) onHostExit(code *int, signal string, expected bool) {
	if expected {
		return
	}
	diag := launch.ExitDiagnosticFor(code, signal, platformName())
	s.logf("%s", launch.FormatExitLine(code, signal, false, 0, diag.Message))
	s.mu.Lock()
	if s.pendingOverlayTrial {
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	plan := s.budget.Record(time.Now())
	s.mu.Lock()
	booting := s.booting
	s.metrics.UnexpectedExits++
	s.metrics.RestartAttempt, s.metrics.RestartBudgetSpent = plan.Attempt, !plan.Recover
	if plan.Recover {
		s.metrics.Recoveries++
	}
	s.mu.Unlock()
	if !plan.Recover {
		s.logf("[desktop] host restart budget spent; leaving the startup-problem page up (Retry resets it)")
		if !booting {
			s.ShowError(diag.Message, diag.MissingVCRedist)
		}
		return
	}
	s.logf("[desktop] the shell did not ask for this exit; restarting the host (attempt %d/%d within %s)", plan.Attempt, plan.Max, plan.WindowShort())
	if !booting {
		s.ShowError(fmt.Sprintf("后台服务进程意外停止，正在自动重启（第 %d 次，最多 %d 次）…", plan.Attempt, plan.Max), false)
	}
	go s.boot()
}

func (s *Shell) focusWindow() {
	s.logf("[desktop] a second launch asked for the window")
	if win := s.Window(); win != nil {
		win.Show()
		win.Restore()
		win.Focus()
	}
}

func (s *Shell) ShowError(message string, missingVCRedist bool) {
	s.logf("[desktop] startup problem: %s", message)
	win := s.Window()
	if win == nil {
		mygo.App.Quit()
		return
	}
	s.showLocalPage(win, errorPage, errorMarker)
	s.mu.Lock()
	tail := strings.Join(s.logTail, "\n")
	s.mu.Unlock()
	if err := errorEvent.Emit(win, ErrorPayload{Message: message, Log: tail, LogFile: s.LogPath(), IsMissingVCRedist: missingVCRedist}); err != nil {
		s.logf("[desktop] showing the startup problem failed: %v", err)
	}
}

func (s *Shell) SetStatus(text string) {
	s.logf("[desktop] status: %s", text)
	if win := s.Window(); win != nil {
		if err := statusEvent.Emit(win, text); err != nil {
			s.logf("[desktop] status event failed: %v", err)
		}
	}
}

func (s *Shell) recordBridgeCall(name string) {
	s.setMetrics(func(m *Metrics) { m.BridgeCalls[name]++ })
	s.logf("[desktop] window.desktop.%s called", name)
}

func (s *Shell) hostExited() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.host == nil {
		return nil
	}
	return s.host.exited
}

func (s *Shell) logf(format string, args ...any) {
	line := launch.MaskText(fmt.Sprintf(format, args...))
	s.mu.Lock()
	s.logTail = append(s.logTail, line)
	if len(s.logTail) > logTailLines {
		s.logTail = s.logTail[len(s.logTail)-logTailLines:]
	}
	file := s.logFile
	s.mu.Unlock()
	fmt.Fprintln(os.Stderr, line)
	if file != nil {
		_, _ = fmt.Fprintln(file, line)
	}
}

func (s *Shell) openLog() {
	p := s.LogPath()
	if p == "" {
		return
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		s.logf("[desktop] creating the log directory failed: %v", err)
		return
	}
	file, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		s.logf("[desktop] opening the log file failed: %v", err)
		return
	}
	s.mu.Lock()
	s.logFile = file
	s.mu.Unlock()
}

func (s *Shell) userDataDir() string {
	if dir, err := mygo.App.Path(mygo.PathUserData); err == nil {
		return dir
	}
	return filepath.Join(os.TempDir(), "dsh-mygo")
}

type mygoCookieStore struct{}

func (mygoCookieStore) List(url string) ([]cookies.Cookie, error) {
	jar, err := mygo.Cookies.List(mygo.CookieFilter{URL: url})
	if err != nil {
		return nil, err
	}
	list := make([]cookies.Cookie, len(jar))
	for i, c := range jar {
		list[i] = cookies.Cookie{Name: c.Name, Domain: c.Domain, Path: c.Path}
	}
	return list, nil
}
func (mygoCookieStore) Delete(c cookies.Cookie) error {
	return mygo.Cookies.Delete(mygo.Cookie{Name: c.Name, Domain: c.Domain, Path: c.Path})
}

func platformName() string {
	if runtime.GOOS == "windows" {
		return "win32"
	}
	return runtime.GOOS
}

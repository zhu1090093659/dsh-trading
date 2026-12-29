package shell

import (
	"github.com/egoist/mygo"
)

var (
	statusEvent = mygo.NewEvent[string]("desktop:status")
	errorEvent  = mygo.NewEvent[ErrorPayload]("desktop:error")
)

const vcRedistDownloadURL = "https://aka.ms/vs/17/release/vc_redist.x64.exe"

type ErrorPayload struct {
	Message           string `json:"message"`
	Log               string `json:"log"`
	LogFile           string `json:"logFile"`
	IsMissingVCRedist bool   `json:"isMissingVCRedist"`
}

type desktopService struct{ shell *Shell }

func (d desktopService) Retry() string {
	d.shell.recordBridgeCall("retry")
	d.shell.budget.Reset()
	if d.shell.renderBudget != nil {
		d.shell.renderBudget.Reset()
	}
	go d.shell.boot()
	return "ok"
}
func (d desktopService) RevealLog() string {
	d.shell.recordBridgeCall("revealLog")
	p := d.shell.LogPath()
	if err := mygo.Shell.RevealItem(p); err != nil {
		d.shell.logf("[desktop] revealing log %s failed: %v", p, err)
	}
	return "ok"
}
func (d desktopService) OpenVCRedistDownload() string {
	d.shell.recordBridgeCall("openVCRedistDownload")
	if err := mygo.Shell.OpenExternal(vcRedistDownloadURL); err != nil {
		d.shell.logf("[desktop] opening %s failed: %v", vcRedistDownloadURL, err)
	}
	return "ok"
}
func (d desktopService) Quit() string { d.shell.recordBridgeCall("quit"); mygo.App.Quit(); return "ok" }
func (d desktopService) Relaunch() string {
	d.shell.recordBridgeCall("relaunch")
	mygo.App.Relaunch()
	return "ok"
}

const bridgeShim = `(function(){
  if(!window.mygo||typeof window.mygo.call!=='function')return;
  if(window.desktop)return;
  function call(method){return function(){return window.mygo.call('Desktop.' + method);};}
  function listen(name){return function(cb){if(typeof cb==='function')window.mygo.on(name,function(p){cb(p);});};}
  window.desktop={onStatus: listen('desktop:status'),onError: listen('desktop:error'),retry: call('Retry'),revealLog: call('RevealLog'),openVCRedistDownload: call('OpenVCRedistDownload'),quit: call('Quit'),relaunch: call('Relaunch')};
})();`

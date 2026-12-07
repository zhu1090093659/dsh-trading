package shell

import (
	"github.com/egoist/mygo"

	"github.com/dshtrading/desktop-mygo/internal/renderer"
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
	go d.shell.boot()
	return "ok"
}
func (d desktopService) RevealLog() string {
	d.shell.recordBridgeCall("revealLog")
	mygo.Shell.ShowItemInFolder(d.shell.LogPath())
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
func (d desktopService) RendererLog(level, message, source string, line int) string {
	d.shell.rendererLog(renderer.Entry{Level: level, Message: message, Source: source, Line: line})
	return "ok"
}

const bridgeShim = `(function(){
  var busy=false;
  function report(lv,msg,src,ln){
    if(busy)return;busy=true;
    try{if(!window.mygo||typeof window.mygo.call!=='function')return;var p=window.mygo.call('Desktop.RendererLog',String(lv),String(msg).slice(0,2000),String(src==null?'':src).slice(0,400),Number(ln)||0);if(p&&typeof p.catch==='function')p.catch(function(){});}catch(e){}finally{busy=false;}
  }
  function desc(v){try{return v instanceof Error?String(v.message||v):v===undefined?'undefined':String(v);}catch(e){return 'unprintable value';}}
  function str(v){try{if(typeof v==='string')return v;if(v instanceof Error)return String(v.message||v);if(typeof v==='object'&&v!==null){var j=JSON.stringify(v);return j===undefined?String(v):j;}return String(v);}catch(e){return desc(v);}}
  function fmt(a){var r=[];for(var i=0;i<a.length;i++)r.push(str(a[i]));return r.join(' ');}
  function caller(){try{var fs=String(new Error().stack||'').split('\n');for(var i=1;i<fs.length;i++){var m=/(https?:\/\/[^\s)]+|file:\/\/[^\s)]+):(\d+):(\d+)/.exec(fs[i]);if(m)return{source:m[1],line:Number(m[2])};}}catch(e){}return{source:String(window.location.href),line:0};}
  try{
    if(!window.mygo||typeof window.mygo.call!=='function')return;
    if(!window.desktop){
      function call(method){return function(){return window.mygo.call('Desktop.' + method);};}
      function listen(name){return function(cb){if(typeof cb==='function')window.mygo.on(name,function(p){cb(p);});};}
      window.desktop={onStatus: listen('desktop:status'),onError: listen('desktop:error'),retry: call('Retry'),revealLog: call('RevealLog'),openVCRedistDownload: call('OpenVCRedistDownload'),quit: call('Quit'),relaunch: call('Relaunch')};
    }
    var oe=console.error,ow=console.warn;
    console.error = function(){try{var c=caller();report('error',fmt(arguments),c.source,c.line);}catch(e){}return oe.apply(console,arguments);};
    console.warn = function(){try{var c=caller();report('warning',fmt(arguments),c.source,c.line);}catch(e){}return ow.apply(console,arguments);};
    window.addEventListener('error',function(ev){try{report('error',desc(ev&&ev.error!=null?ev.error:ev&&ev.message),String((ev&&ev.filename)||window.location.href),Number((ev&&ev.lineno)||0));}catch(e){}});
    window.addEventListener('unhandledrejection',function(ev){try{report('error','unhandled rejection: '+desc(ev&&ev.reason),String(window.location.href),0);}catch(e){}});
  }catch(err){report('error','preload error: '+desc(err),'preload',0);}
})();`

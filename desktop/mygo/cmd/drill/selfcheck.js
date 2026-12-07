(function(){
  var ms=['onStatus','onError','retry','revealLog','openVCRedistDownload','quit','relaunch'],p=[],m=[],seen={},ps=0;
  var dp=typeof window.desktop==='object'&&window.desktop!==null;
  for(var i=0;i<ms.length;i++)(dp&&typeof window.desktop[ms[i]]==='function'?p:m).push(ms[i]);
  var nodes=document.querySelectorAll('style[data-plugin]');
  for(var j=0;j<nodes.length;j++){var k=nodes[j].dataset.plugin;if(!seen[k]){seen[k]=1;ps++;}}
  return{origin:String(location.origin),href:String(location.href).replace(/([?&]token=)[^&]*/,'$1***'),title:String(document.title),readyState:String(document.readyState),textLen:document.body?(document.body.innerText||'').length:0,pluginStyles:ps,present:p,missing:m,desktopPresent:dp};
})()

$ErrorActionPreference='Stop'
$dir=Join-Path $env:LOCALAPPDATA 'CodexCapsule'
$script=Join-Path $PSScriptRoot 'start-codex.ps1'
if(Test-Path -LiteralPath $script){. $script;Stop-CapsuleRuntime $dir}
$link=Join-Path ([Environment]::GetFolderPath('Startup')) 'Codex Capsule.lnk'
if(Test-Path -LiteralPath $link){Remove-Item -LiteralPath $link}
$menu=Join-Path ([Environment]::GetFolderPath('Programs')) 'Codex Capsule.lnk'
if(Test-Path -LiteralPath $menu){Remove-Item -LiteralPath $menu}
if(!(Test-Path -LiteralPath $dir)){return}
foreach($f in 'capsule.mjs','cdp.mjs','metrics.mjs','transcript.mjs','content.mjs','tokenizer.cjs','renderer.js','launch.vbs','status.json','watcher.json','desktop.json','start-codex.ps1','follow-codex.ps1','PreparedDesktop.cs','follow.enabled','stop.signal','uninstall.ps1'){
    $file=Join-Path $dir $f
    if(Test-Path -LiteralPath $file){Remove-Item -LiteralPath $file}
}
if(!(Get-ChildItem -LiteralPath $dir -Force)){[IO.Directory]::Delete($dir)}

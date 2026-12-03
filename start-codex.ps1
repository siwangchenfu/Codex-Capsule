# Run with Windows PowerShell for the built-in Appx module.
$ErrorActionPreference='Stop'

function Get-CapsuleDesktopExecutable {
    $pkg=Get-AppxPackage -Name OpenAI.Codex | Where-Object { $_.PublisherId -eq '2p2nqsd0c76g0' } | Select-Object -First 1
    if(!$pkg){throw 'Install the official Codex desktop app for this Windows user first.'}
    [xml]$manifest=Get-Content -Raw -LiteralPath (Join-Path $pkg.InstallLocation 'AppxManifest.xml')
    $app=$manifest.Package.Applications.Application | Where-Object {$_.Id -eq 'App'} | Select-Object -First 1
    $exe=(Get-Item -LiteralPath (Join-Path $pkg.InstallLocation $app.Executable)).FullName
    if(!$exe.StartsWith($pkg.InstallLocation+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Invalid Codex package entry.'}
    return $exe
}

function Open-CapsuleDesktop($exe,[string[]]$arguments){
    # Use the app's registered entry point. Starting the EXE inside WindowsApps
    # directly can fail even when the Start menu opens the same package.
    if(!('Capsule.AppActivation' -as [type])){
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace Capsule {
    [ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IApplicationActivationManager {
        [PreserveSig]
        int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string appId,
            [MarshalAs(UnmanagedType.LPWStr)] string args, uint options, out uint pid);
    }
    public static class AppActivation {
        public static int Open(string args) {
            var cls = Type.GetTypeFromCLSID(new Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C"));
            var manager = (IApplicationActivationManager)Activator.CreateInstance(cls);
            try {
                uint pid;
                Marshal.ThrowExceptionForHR(manager.ActivateApplication(
                    "OpenAI.Codex_2p2nqsd0c76g0!App", args, 2, out pid));
                return checked((int)pid);
            } finally { Marshal.ReleaseComObject(manager); }
        }
    }
}
'@
    }
    $appProcess=Get-Process -Id ([Capsule.AppActivation]::Open(($arguments -join ' '))) -ErrorAction Stop
    if($appProcess.Path -ine $exe){throw 'Windows did not return the expected Codex desktop process.'}
    return $appProcess
}

function New-CapsuleDesktopLaunch($exe,$profileDir){
    if(!('Capsule.PreparedDesktop' -as [type])){
        Add-Type -Path (Join-Path $PSScriptRoot 'PreparedDesktop.cs')
    }
    $arguments=@('--remote-debugging-address=127.0.0.1','--remote-debugging-port=0')
    if($profileDir){$arguments+=('--user-data-dir="'+$profileDir+'"')}
    $aliasEntry=Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\OpenAI.Codex_2p2nqsd0c76g0\chatgpt-desktop.exe'
    $entry=if(Test-Path -LiteralPath $aliasEntry){$aliasEntry}else{$exe}
    return [Capsule.PreparedDesktop]::Create($entry,$exe,($arguments -join ' '))
}

function Get-CapsuleBrowserPath([int]$port){
    $ver=Invoke-RestMethod "http://127.0.0.1:$port/json/version" -TimeoutSec 1 -MaximumRedirection 0 -ErrorAction Stop
    if($ver.webSocketDebuggerUrl -cmatch ('^ws://127\.0\.0\.1:'+ $port +'(/devtools/browser/[a-f0-9-]+)$')){return $Matches[1]}
}

function Save-CapsuleDesktopRecord($stateDir,$state){
    [void][IO.Directory]::CreateDirectory($stateDir)
    $dest=Join-Path $stateDir 'desktop.json'
    $tmp=$dest+'.'+[guid]::NewGuid().ToString('N')+'.tmp'
    try{
        [IO.File]::WriteAllText($tmp,($state|ConvertTo-Json -Compress))
        if([IO.File]::Exists($dest)){[IO.File]::Replace($tmp,$dest,[NullString]::Value)}else{[IO.File]::Move($tmp,$dest)}
    }finally{if([IO.File]::Exists($tmp)){[IO.File]::Delete($tmp)}}
}

function Get-CapsuleRunningDesktop($exe,$stateDir,$marker,$legacy,
    $expectedSession=[Diagnostics.Process]::GetCurrentProcess().SessionId,
    $expectedSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value){
    $own=Join-Path $stateDir 'desktop.json'
    foreach($source in @($marker,$own,$legacy)){
        if(!$source -or ![IO.File]::Exists($source)){continue}
        $proc=$null
        try{
            if($source -eq $marker){
                $lines=[IO.File]::ReadAllLines($source)
                if($lines.Length -ne 2){continue}
                $candidate=@{port=$lines[0];browserPath=$lines[1]}
            }else{$candidate=[IO.File]::ReadAllText($source) | ConvertFrom-Json}
            $port=[int]$candidate.port
            if($port -lt 1 -or $port -gt 65535){continue}
            if($source -ne $legacy -and $candidate.browserPath -cnotmatch '^/devtools/browser/[a-f0-9-]+$'){continue}
            $listener=@(Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
            if($listener.Count -ne 1 -or ($source -eq $own -and $candidate.pid -ne $listener[0].OwningProcess)){continue}
            $proc=Get-Process -Id $listener[0].OwningProcess -ErrorAction Stop
            $null=$proc.Handle
            if($proc.SessionId -ne $expectedSession -or $proc.Path -ine $exe){continue}
            $record=Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.Id)"
            if(!$record -or $record.ExecutablePath -ine $exe -or !$record.CommandLine -or $record.CommandLine -match '(?i)\s"?--type[=\s]'){continue}
            $owner=Invoke-CimMethod -InputObject $record -MethodName GetOwnerSid
            if($owner.ReturnValue -ne 0 -or $owner.Sid -ne $expectedSid){continue}
            $browser=Get-CapsuleBrowserPath $port
            if(!$browser -or ($source -ne $legacy -and $browser -cne $candidate.browserPath) -or $proc.HasExited){continue}
            if($source -ne $own){
                $saved=$null
                try{$saved=[IO.File]::ReadAllText($own) | ConvertFrom-Json}catch{}
                if(!$saved -or $saved.pid -ne $proc.Id -or $saved.port -ne $port -or $saved.browserPath -cne $browser){
                    Save-CapsuleDesktopRecord $stateDir @{pid=$proc.Id;port=$port;browserPath=$browser}
                }
            }
            $result=$proc; $proc=$null
            return $result
        }catch{Write-Verbose $_.Exception.Message}
        finally{if($proc){$proc.Dispose()}}
    }
}

function Stop-CapsuleRuntime($dir){
    $signal=Join-Path $dir 'stop.signal'
    $rows=@(@{file='watcher.json';script='follow-codex.ps1';exe='powershell.exe'},@{file='status.json';script='capsule.mjs';exe='node.exe'})
    # Signal the watcher first so it cannot launch a replacement while stopping.
    foreach($row in $rows){
        $file=Join-Path $dir $row.file
        if(![IO.File]::Exists($file)){continue}
        $state=[IO.File]::ReadAllText($file) | ConvertFrom-Json
        $owner=Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$state.pid)" -ErrorAction SilentlyContinue
        if(!$owner -or $owner.Name -ine $row.exe -or !$owner.CommandLine -or
            $owner.CommandLine.IndexOf((Join-Path $dir $row.script),[StringComparison]::OrdinalIgnoreCase) -lt 0){continue}
        [IO.File]::WriteAllText($signal,'stop')
        Wait-Process -Id $owner.ProcessId -Timeout 45 -ErrorAction SilentlyContinue
        if(Get-Process -Id $owner.ProcessId -ErrorAction SilentlyContinue){throw 'Previous Capsule component did not stop.'}
    }
}

function Start-CapsuleDesktop($exe,$stateDir,$profileDir,$prepared=$null){
    if(!$prepared){$prepared=New-CapsuleDesktopLaunch $exe $profileDir}
    try{
        $child=Get-Process -Id $prepared.Id -ErrorAction Stop
        $prepared.Resume()
    }finally{$prepared.Dispose()}
    for($i=0;$i -lt 40;$i++){
        if($child.HasExited){throw 'Codex returned to an existing instance. Fully quit Codex, then use Codex Capsule again.'}
        $ports=Get-NetTCPConnection -OwningProcess $child.Id -State Listen -ErrorAction SilentlyContinue
        foreach($p in $ports){
            if($p.LocalAddress -ne '127.0.0.1'){continue}
            try{$browser=Get-CapsuleBrowserPath $p.LocalPort}catch{continue}
            if(!$browser){continue}
            $state=@{port=$p.LocalPort;browserPath=$browser;pid=$child.Id}
            Save-CapsuleDesktopRecord $stateDir $state
            return $state
        }
        Start-Sleep -Milliseconds 350
    }
    throw 'Codex opened but did not provide a local renderer connection.'
}
if($MyInvocation.InvocationName -ne '.'){
    try{
        $exe=Get-CapsuleDesktopExecutable
        $running=Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($exe)) -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $exe}
        $dir=Join-Path $env:LOCALAPPDATA 'CodexCapsule'
        $launcher=Join-Path $dir 'launch.vbs'
        if(Test-Path -LiteralPath $launcher){Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\wscript.exe') -ArgumentList ('"'+$launcher+'"') -WindowStyle Hidden}
        if($running){
            $bound=Get-CapsuleRunningDesktop $exe $dir (Join-Path $env:APPDATA 'Codex\web\Codex\DevToolsActivePort') (Join-Path $env:LOCALAPPDATA 'Woodfish\codex-state.json')
            if($bound){$bound.Dispose();[void](Open-CapsuleDesktop $exe @());return}
            throw 'Please fully quit Codex (including its tray icon), then open Codex Capsule from Start.'
        }
        [void](Start-CapsuleDesktop $exe $dir $null)
    }catch{
        Add-Type -AssemblyName System.Windows.Forms
        [void][Windows.Forms.MessageBox]::Show($_.Exception.Message,'Codex Capsule')
        exit 1
    }
}

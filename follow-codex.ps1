param([string]$NodePath)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'start-codex.ps1')

function Test-CapsuleWoodfishDaemon($base){
    try{
        $state=Get-Content -Raw -LiteralPath (Join-Path $base 'Woodfish\codex-daemon.json') | ConvertFrom-Json
        $daemon=Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$state.pid)"
        return ($daemon -and [IO.Path]::GetFileName($daemon.ExecutablePath) -ieq 'woodfish.exe' -and
            $daemon.CommandLine -match '(?i)\s+codex\s+daemon(?:\s|$)' -and $daemon.SessionId -eq $session)
    }catch{return $false}
}

function Test-CapsulePlainLaunch($command,$exe){
    if(!$command){return $false}
    $plain=$command.Trim()
    return ($plain -ieq $exe -or $plain -ieq ('"'+$exe+'"'))
}

function Invoke-CapsuleFreshStart($process,$exe,$stateDir){
    # Pin the process handle before checking its identity. A PID can be reused.
    $null=$process.Handle
    $born=$process.StartTime.ToUniversalTime()
    if($process.SessionId -ne $session -or $process.Path -ine $exe -or $born -lt $startedAfter){return}
    $record=Get-CimInstance Win32_Process -Filter "ProcessId=$($process.Id)"
    if(!$record -or $record.ExecutablePath -ine $exe -or !(Test-CapsulePlainLaunch $record.CommandLine $exe)){return}
    $owner=Invoke-CimMethod -InputObject $record -MethodName GetOwnerSid
    if($owner.ReturnValue -ne 0 -or $owner.Sid -ne $userSid){return}
    if(Test-CapsuleWoodfishDaemon $env:LOCALAPPDATA){return}
    # A second click on the taskbar may start a short-lived forwarding process.
    # Leave it to Electron if the application already has an older instance.
    foreach($other in [Diagnostics.Process]::GetProcessesByName($process.ProcessName)){
        try{if($other.Id -ne $process.Id -and $other.SessionId -eq $session -and
            $other.Path -ieq $exe -and $other.StartTime.ToUniversalTime() -lt $born){return}}
        finally{$other.Dispose()}
    }
    # Resolve access and pin a real replacement before touching the new launch.
    $prepared=New-CapsuleDesktopLaunch $exe $null
    $replacementId=$prepared.Id
    try{
        $process.Refresh()
        if([IO.File]::Exists((Join-Path $stateDir 'stop.signal')) -or $process.HasExited -or ([DateTime]::UtcNow-$born).TotalSeconds -gt 8){return}
        if($process.MainWindowHandle -ne [IntPtr]::Zero){
            if(!$process.CloseMainWindow() -or !$process.WaitForExit(2500)){return}
        }else{
            $process.Kill()
            if(!$process.WaitForExit(5000)){return}
        }
        try{[void](Start-CapsuleDesktop $exe $stateDir $null $prepared)}
        catch{
            $prepared.Dispose()
            $replacement=Get-Process -Id $replacementId -ErrorAction SilentlyContinue
            if(!$replacement -or $replacement.Path -ine $exe){
                $plain=Open-CapsuleDesktop $exe @()
                # Do not intercept our own ordinary recovery launch.
                $seen["$($plain.Id)/$($plain.StartTime.ToUniversalTime().Ticks)"]=[DateTime]::UtcNow
            }
            throw
        }
        return $true
    }finally{
        $prepared.Dispose()
    }
}

function Invoke-CapsuleBoundWorker($target,$node,$main,$dir){
    if($target.HasExited){return}
    $info=[Diagnostics.ProcessStartInfo]::new()
    $info.FileName=$node
    $info.Arguments='--disable-warning=ExperimentalWarning "'+$main+'" '+$target.Id
    $info.WorkingDirectory=$dir
    $info.UseShellExecute=$false
    $info.CreateNoWindow=$true
    $info.RedirectStandardInput=$true
    $worker=[Diagnostics.Process]::Start($info)
    try{
        $stopFile=Join-Path $dir 'stop.signal'
        while(!$worker.HasExited -and ![IO.File]::Exists($stopFile)){
            if($target.WaitForExit(1000)){break}
        }
    }finally{
        try{$worker.StandardInput.Close()}catch{}
        # This handle belongs solely to the worker we created.
        if(!$worker.WaitForExit(12000)){$worker.Kill();$worker.WaitForExit()}
        $worker.Dispose()
    }
}

function Watch-CapsuleDesktop($stateDir,$nodePath){
    $marker=Join-Path $env:APPDATA 'Codex\web\Codex\DevToolsActivePort'
    $legacy=Join-Path $env:LOCALAPPDATA 'Woodfish\codex-state.json'
    $own=Join-Path $stateDir 'desktop.json'
    $stopFile=Join-Path $stateDir 'stop.signal'
    $startedAfter=[DateTime]::UtcNow.AddSeconds(-8)
    $follow=[IO.File]::Exists((Join-Path $stateDir 'follow.enabled'))
    $desktop=$null
    $seen=@{}
    $lastStamp=$null
    $retryAt=[DateTime]::MinValue
    $delay=1
    while(![IO.File]::Exists($stopFile)){
        $now=[DateTime]::UtcNow
        foreach($key in @($seen.Keys)){if(($now-$seen[$key]).TotalSeconds -gt 15){$seen.Remove($key)}}
        # GPT rewrites its own marker on startup. This resets the retry delay.
        $stamp=([IO.File]::GetLastWriteTimeUtc($marker).Ticks,[IO.File]::GetLastWriteTimeUtc($own).Ticks,[IO.File]::GetLastWriteTimeUtc($legacy).Ticks) -join '/'
        if($stamp -ne $lastStamp){$lastStamp=$stamp;$retryAt=[DateTime]::MinValue;$delay=1}
        $canResolve=$now -ge $retryAt -and ([IO.File]::Exists($marker) -or [IO.File]::Exists($own) -or [IO.File]::Exists($legacy))
        $desktopPresent=$false
        foreach($name in 'ChatGPT','Codex'){
            if(!$follow -and !$canResolve){break}
            foreach($p in [Diagnostics.Process]::GetProcessesByName($name)){
                try{
                    $born=$p.StartTime.ToUniversalTime()
                    if($p.SessionId -ne $session){continue}
                    $key="$($p.Id)/$($born.Ticks)"
                    $fresh=$follow -and $born -ge $startedAfter -and ($now-$born).TotalSeconds -le 8 -and !$seen.ContainsKey($key)
                    if(!$fresh -and (!$canResolve -or $desktopPresent)){continue}
                    # Most Codex-named processes are CLI tools. Resolve the
                    # registered desktop package only for plausible app starts.
                    if($p.Path -notmatch '[\\/]OpenAI\.Codex_[^\\/]+_2p2nqsd0c76g0[\\/]'){continue}
                    $desktopPresent=$true
                    if(!$fresh){continue}
                    $seen[$key]=$born
                    if($null -eq $desktop -or $desktop -ine $p.Path){$desktop=Get-CapsuleDesktopExecutable}
                    if(Invoke-CapsuleFreshStart $p $desktop $stateDir){$canResolve=$true}
                }catch{Write-Verbose $_.Exception.Message}
                finally{$p.Dispose()}
            }
        }
        if($canResolve -and $desktopPresent){
            try{
                # Re-read the package registration on recovery; updates change the executable path.
                $desktop=Get-CapsuleDesktopExecutable
                $target=Get-CapsuleRunningDesktop $desktop $stateDir $marker $legacy $session $userSid
                if($target){
                    try{
                        Invoke-CapsuleBoundWorker $target $NodePath (Join-Path $stateDir 'capsule.mjs') $stateDir
                        if($target.HasExited){$delay=1}
                    }
                    finally{$target.Dispose()}
                }
            }catch{Write-Verbose $_.Exception.Message}
            $retryAt=[DateTime]::UtcNow.AddSeconds($delay)
            $delay=[Math]::Min(120,$delay*2)
        }
        Start-Sleep -Milliseconds 950
    }
}

if($MyInvocation.InvocationName -ne '.'){
    if(!$NodePath){$NodePath=(Get-Command node.exe -ErrorAction Stop).Source}
    $session=[Diagnostics.Process]::GetCurrentProcess().SessionId
    $userSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $stateDir=Join-Path $env:LOCALAPPDATA 'CodexCapsule'
    $watchFile=Join-Path $stateDir 'watcher.json'
    $mutex=[Threading.Mutex]::new($false,('Local\CodexCapsule.Follower.'+$userSid))
    try{$locked=$mutex.WaitOne(0)}catch [Threading.AbandonedMutexException]{$locked=$true}
    if(!$locked){$mutex.Dispose();return}
    try{
        [IO.File]::WriteAllText($watchFile,(@{pid=$PID}|ConvertTo-Json -Compress))
        Watch-CapsuleDesktop $stateDir $NodePath
    }finally{
        if([IO.File]::Exists($watchFile)){[IO.File]::Delete($watchFile)}
        $mutex.ReleaseMutex()
        $mutex.Dispose()
    }
}

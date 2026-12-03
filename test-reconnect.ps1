$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'follow-codex.ps1')
$dir=Join-Path ([IO.Path]::GetTempPath()) ('capsule-reconnect-'+[guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($dir)
try {
    & {
        $exe='C:\fixture\ChatGPT.exe'
        $session=1
        $userSid='fixture-user'
        $marker=Join-Path $dir 'DevToolsActivePort'
        $dest=Join-Path $dir 'desktop.json'
        $browser='/devtools/browser/ab12-cdef'
        [IO.File]::WriteAllLines($marker,@('53452',$browser))
        [IO.File]::WriteAllText($dest,'{"pid":99,"port":1234,"browserPath":"/devtools/browser/aaaa"}')
        $fixtureProcess=[pscustomobject]@{Id=123;Handle=1;SessionId=1;Path=$exe;HasExited=$false}
        $fixtureProcess | Add-Member ScriptMethod Dispose {}
        function Get-NetTCPConnection { param($LocalAddress,$LocalPort,$State,$ErrorAction)
            if($LocalPort -eq 53452){[pscustomobject]@{OwningProcess=123}}
        }
        function Get-Process { param($Id,$ErrorAction) $fixtureProcess }
        function Get-CimInstance { param($ClassName,$Filter) [pscustomobject]@{CommandLine='ChatGPT.exe';ExecutablePath=$exe} }
        function Invoke-CimMethod { param($InputObject,$MethodName) @{ReturnValue=0;Sid=$observedSid} }
        function Get-CapsuleBrowserPath { param($port) $observedBrowser }
        function Resolve-TestTarget { Get-CapsuleRunningDesktop $exe $dir $marker (Join-Path $dir 'absent-legacy.json') $session $userSid }
        $observedSid='other-user'; $observedBrowser=$browser
        if(Resolve-TestTarget){throw 'Attached to a different user.'}
        $observedSid=$userSid; $observedBrowser='/devtools/browser/ffff'
        if(Resolve-TestTarget){throw 'Accepted a recycled port with a different browser.'}
        $observedBrowser=$browser; $fixtureProcess.SessionId=8
        if(Resolve-TestTarget){throw 'Attached to another Windows session.'}
        $fixtureProcess.SessionId=1; $fixtureProcess.Path='C:\other\ChatGPT.exe'
        if(Resolve-TestTarget){throw 'Attached to another executable with the same name.'}
        $fixtureProcess.Path=$exe
        if((Resolve-TestTarget).Id -ne 123){throw 'Did not adopt the running GPT with a stale Capsule record.'}
        $record=Get-Content -Raw -LiteralPath $dest | ConvertFrom-Json
        if($record.pid -ne 123 -or $record.port -ne 53452 -or $record.browserPath -ne $browser){throw 'Failed to replace stale record.'}
        'PASS: adopted the official current desktop without a skin and rejected mismatched identity, session, user and browser.'
    }
    & {
        $node=(Get-Command node.exe -ErrorAction Stop).Source
        $main=Join-Path $dir 'worker.cjs'
        [IO.File]::WriteAllText($main,"require('node:fs').appendFileSync('runs.txt',process.argv[2]+' '+process.pid+'\n');process.stdin.resume();")
        foreach($n in 1..2){
            $target=Start-Process -FilePath $node -ArgumentList '-e "setTimeout(()=>{},1500)"' -WindowStyle Hidden -PassThru
            try{Invoke-CapsuleBoundWorker $target $node $main $dir}
            finally{if(!$target.HasExited){$target.Kill()};$target.Dispose()}
        }
        $runs=@([IO.File]::ReadAllLines((Join-Path $dir 'runs.txt')))
        if($runs.Count -ne 2){throw 'Expected one worker per desktop lifetime.'}
        $first=$runs[0].Split(' '); $second=$runs[1].Split(' ')
        if($first[0] -eq $second[0] -or $first[1] -eq $second[1]){throw 'Worker was reused across desktop lifetimes.'}
        foreach($line in $runs){if(Get-Process -Id ([int]$line.Split(' ')[1]) -ErrorAction SilentlyContinue){throw 'Worker survived its desktop.'}}
        'PASS: two consecutive desktop lifetimes started two distinct workers, each exited with its desktop.'
    }
} finally {
    foreach($name in 'DevToolsActivePort','desktop.json','worker.cjs','runs.txt'){
        $file=Join-Path $dir $name
        if([IO.File]::Exists($file)){[IO.File]::Delete($file)}
    }
    [IO.Directory]::Delete($dir)
}

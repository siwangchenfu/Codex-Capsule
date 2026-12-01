param([string]$ScriptDirectory=$PSScriptRoot,[switch]$CheckInstalledDesktop)
$ErrorActionPreference='Stop'
. (Join-Path $ScriptDirectory 'follow-codex.ps1')

if($CheckInstalledDesktop){
    $desktop=Get-CapsuleDesktopExecutable
    $prepared=New-CapsuleDesktopLaunch $desktop $null
    try{
        # A suspended copy lets us inspect what Windows actually passed
        # without opening a window, acquiring the app lock or replacing GPT.
        $record=Get-CimInstance Win32_Process -Filter "ProcessId=$($prepared.Id)"
        # PreparedDesktop has already verified the full image path. WMI can
        # leave ExecutablePath empty until the suspended process is resumed.
        if(!$record -or !$record.CommandLine){throw 'Windows did not expose the suspended process command line.'}
        $expectedPrefix='"'+$desktop+'" '
        if(!$record.CommandLine.StartsWith($expectedPrefix,[StringComparison]::OrdinalIgnoreCase)){
            throw 'The Windows launch alias was passed as argv[0]; GPT would use a separate instance identity.'
        }
    }finally{$prepared.Dispose()}
    'PASS: the Windows launcher resolves GPT and passes its real executable as argv[0].'
}

# Stand-ins for a fresh package process and Windows refusing the second launch.
# No real desktop process is accessed or closed by this regression test.
$session=1
$userSid='test-user'
$startedAfter=[DateTime]::UtcNow.AddSeconds(-2)
$end=@{IsCompleted=$false}
$exe='C:\fixture\ChatGPT.exe'
$record=[pscustomobject]@{ExecutablePath=$exe;CommandLine=$exe}
function Get-CimInstance { param($ClassName,$Filter) return $record }
function Invoke-CimMethod { param($InputObject,$MethodName) return @{ReturnValue=0;Sid=$userSid} }
function Test-CapsuleWoodfishDaemon { return $false }
function New-CapsuleDesktopLaunch { throw 'fixture access denied' }
function Start-CapsuleDesktop { throw 'fixture access denied' }
foreach($window in @([IntPtr]::Zero,[IntPtr]1)){
    $original=[pscustomobject]@{
        Handle=1;Id=123;ProcessName='CapsuleFixtureOnly';Path=$exe;SessionId=$session
        StartTime=[DateTime]::Now;HasExited=$false;MainWindowHandle=$window
    }
    $original | Add-Member ScriptMethod Refresh {}
    $original | Add-Member ScriptMethod Kill { $this.HasExited=$true }
    $original | Add-Member ScriptMethod CloseMainWindow { $this.HasExited=$true; return $true }
    $original | Add-Member ScriptMethod WaitForExit { return $this.HasExited }
    try{Invoke-CapsuleFreshStart $original $exe 'unused'; throw 'Expected a launch error.'}
    catch{if($_.Exception.Message -ne 'fixture access denied'){throw}}
    if($original.HasExited){throw "Original GPT lost when replacement was denied (window=$window)."}
}
'PASS: access denial leaves the original process alone, with or without a visible window.'

#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][int]$ClientPid,
    [Parameter(Mandatory=$true)][ValidateRange(1,65535)][int]$Port,
    [int]$TimeoutSeconds = 110
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

# UI Automation invokes the native dialog without moving the mouse or typing.
# This helper lives only while this watcher's own browser connection is pending.
$deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$treeScope = [System.Windows.Automation.TreeScope]::Descendants
$windowScope = [System.Windows.Automation.TreeScope]::Children
$all = [System.Windows.Automation.Condition]::TrueCondition
$buttonType = [System.Windows.Automation.ControlType]::Button
$textType = [System.Windows.Automation.ControlType]::Text
$chineseAllow = -join ([char[]]@(0x5141,0x8bb8))
$chineseTitle = -join ([char[]]@(0x662f,0x5426,0x5141,0x8bb8,0x8fdc,0x7a0b,0x8c03,0x8bd5))
$dialogQuery = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ClassNameProperty, 'DialogClientView'
)

try {
    $listeners = @(Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort $Port -ErrorAction SilentlyContinue)
    if ($listeners.Count -ne 1) { exit 2 }
    $browserPid = $listeners[0].OwningProcess
    $browser = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $browserPid)
    if (!$browser -or $browser.Name -ne 'msedge.exe' -or $browser.CommandLine -match '--type=|--user-data-dir') { exit 2 }
    if ((Invoke-CimMethod -InputObject $browser -MethodName GetOwnerSid).Sid -ne $currentSid) { exit 2 }
    $browserCondition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$browserPid
    )

    while ([DateTime]::UtcNow -lt $deadline) {
        if (!(Get-Process -Id $ClientPid -ErrorAction SilentlyContinue)) { exit 2 }
        $windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll($windowScope, $browserCondition)
        $approvalButtons = @()
        foreach ($window in $windows) {
            foreach ($dialog in $window.FindAll($treeScope, $dialogQuery)) {
                $frame = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($dialog)
                if (!$frame -or $frame.Current.ClassName -ne 'BubbleFrameView') { continue }
                $elements = @($frame.FindAll($treeScope, $all))
                $titles = @($elements | Where-Object {
                    $_.Current.ControlType -eq $textType -and
                    ($_.Current.Name.TrimEnd([char[]]@('?',0xff1f)) -eq $chineseTitle -or
                     $_.Current.Name.TrimEnd('?') -eq 'Allow remote debugging')
                })
                $buttons = @($elements | Where-Object {
                    $_.Current.ControlType -eq $buttonType -and
                    $_.Current.ClassName -eq 'MdTextButton' -and
                    $_.Current.Name -in @($chineseAllow,'Allow') -and
                    $_.Current.IsEnabled -and ! $_.Current.IsOffscreen
                })
                if ($titles.Count -eq 1 -and $buttons.Count -eq 1) { $approvalButtons += $buttons[0] }
            }
        }
        if ($approvalButtons.Count -eq 1) {
            $connections = @(Get-NetTCPConnection -RemoteAddress '127.0.0.1' -RemotePort $Port -State Established -OwningProcess $ClientPid -ErrorAction SilentlyContinue)
            if ($connections.Count -eq 0) { exit 2 }
            $approvalButtons[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
            Write-Output 'EDGE_APPROVED=1'
            exit 0
        }
        if ($approvalButtons.Count -gt 1) { Write-Output 'EDGE_APPROVAL_AMBIGUOUS=1'; exit 2 }
        Start-Sleep -Milliseconds 400
    }
    Write-Output 'EDGE_APPROVAL_TIMEOUT=1'
    exit 2
} catch {
    Write-Output 'EDGE_APPROVAL_UNAVAILABLE=1'
    exit 2
}

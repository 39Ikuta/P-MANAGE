param([int]$AppProcessId,[string]$FilePath,[ValidateSet('Save','Open')][string]$Mode)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$processCondition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty,$AppProcessId)
$dialog=$null
for($attempt=0;$attempt -lt 60;$attempt++) {
    $windows=[System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Descendants,$processCondition)
    foreach($window in $windows) { if($window.Current.ClassName -eq '#32770' -and $window.Current.ControlType -eq [System.Windows.Automation.ControlType]::Window -and $window.Current.Name -match 'Save|Open') {$dialog=$window;break} }
    if($dialog) {break}
    Start-Sleep -Milliseconds 200
}
if(!$dialog){$summary=($windows | ForEach-Object { $_.Current.Name+' / '+$_.Current.ClassName }) -join '; ';throw "No file dialog for process $AppProcessId. Windows: $summary"}
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class PManageDialogNative {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageW")]
    public static extern IntPtr SetText(IntPtr hWnd, uint msg, IntPtr wParam, string text);
    [DllImport("user32.dll", EntryPoint="SendMessageW")]
    public static extern IntPtr Click(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
}
"@
$hostCondition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty,'FileNameControlHost')
$fileHost=$dialog.FindFirst([System.Windows.Automation.TreeScope]::Descendants,$hostCondition)
$editCondition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty,'1001')
$edit=$null
if($fileHost){$edit=$fileHost.FindFirst([System.Windows.Automation.TreeScope]::Descendants,$editCondition)}
if(!$edit){$edit=$dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants,$editCondition) | Where-Object {$_.Current.ClassName -eq 'Edit'} | Select-Object -First 1}
if(!$edit){$edit=$dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition) | Where-Object {$_.Current.ClassName -eq 'Edit' -and $_.Current.NativeWindowHandle} | Select-Object -First 1}
if(!$edit -or !$edit.Current.NativeWindowHandle){throw 'Native file-name HWND not found'}
$editHandle=[IntPtr]$edit.Current.NativeWindowHandle
[PManageDialogNative]::Click($editHandle,0x00B1,[IntPtr]::Zero,[IntPtr](-1)) | Out-Null
foreach($character in $FilePath.ToCharArray()) {[PManageDialogNative]::Click($editHandle,0x0102,[IntPtr]([int]$character),[IntPtr](1)) | Out-Null}
Start-Sleep -Milliseconds 200
$buttonCondition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty,'1')
$buttons=$dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants,$buttonCondition)
$button=$buttons | Where-Object {$_.Current.Name -match $Mode -and $_.Current.NativeWindowHandle} | Select-Object -First 1
if(!$button){throw 'Native Open/Save button HWND not found'}
[PManageDialogNative]::Click([IntPtr]$button.Current.NativeWindowHandle,0x00F5,[IntPtr]::Zero,[IntPtr]::Zero) | Out-Null
Write-Output "Selected $Mode file through native dialog"

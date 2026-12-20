# Only handle the synthetic Operations project in the test process.
param([int]$AppProcessId, [ValidateSet('Delete project','Cancel')][string]$Choice)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$match=[System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ProcessIdProperty,$AppProcessId)
$scope=[System.Windows.Automation.TreeScope]::Descendants
$root=[System.Windows.Automation.AutomationElement]::RootElement
for($i=0;$i -lt 50;$i++){
    $dialog=$root.FindAll($scope,$match) | Where-Object {
        $_.Current.ClassName -eq '#32770' -and $_.Current.Name -eq 'Delete project space'
    } | Select-Object -First 1
    if($dialog){
        $items=$dialog.FindAll($scope,[System.Windows.Automation.Condition]::TrueCondition)
        $labels=($items | ForEach-Object { $_.Current.Name }) -join ' '
        if($labels -notmatch 'Operations' -or $labels -notmatch 'backup'){throw "Wrong project or warning $labels"}
        $button=$items | Where-Object { $_.Current.Name.Replace('&','').Trim() -eq $Choice } | Select-Object -First 1
        if(!$button){$details=($items | ForEach-Object {"[$($_.Current.ClassName)][$($_.Current.Name)]"}) -join ' ';throw "Missing $Choice in $details"}
        # rfd 0.18 uses task dialog IDs 1000 and 1001 for OkCancelCustom.
        Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class ProjectDialog {
    [DllImport("user32.dll",EntryPoint="SendMessageW")]
    public static extern IntPtr SendMessage(IntPtr hwnd, uint message, IntPtr w, IntPtr l);
}
"@
        $id=if($Choice -eq 'Cancel'){1001}else{1000}
        [ProjectDialog]::SendMessage([IntPtr]$dialog.Current.NativeWindowHandle,1126,[IntPtr]$id,[IntPtr]::Zero) | Out-Null
        exit 0
    }
    Start-Sleep -Milliseconds 200
}
throw 'Expected a native Delete project space warning'
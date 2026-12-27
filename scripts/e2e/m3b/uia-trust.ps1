# M3-B B9 (design 7): the request to answer the editor's trust dialogs was delegated to the AIs (2026-11-28).
# The queue cannot answer them, so this answers them from outside, through Windows UI Automation.
# Usage: powershell -File scripts/e2e/m3b/uia-trust.ps1 -UserDataDir <profile>-ud -Actions trust,cancel [-TimeoutSec 900]
# Answers Cursor's dialogs in the isolated profile through Windows UI Automation, one action per dialog, in order:
#   trust | cancel     "Do you trust the publisher?"
#   trust-workspace    "Do you trust the authors of the files in this folder?" in a container window that is not trusted
#                      (security.workspace.trust.enabled on), when extensions are installed into it
# Needs Cursor started with --force-renderer-accessibility.
# Prints one line per dialog: index, action, result. Never focuses or types into any window.
param(
  [Parameter(Mandatory = $true)][string]$UserDataDir,
  [Parameter(Mandatory = $true)][string[]]$Actions,
  [int]$TimeoutSec = 900
)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$AE = [System.Windows.Automation.AutomationElement]
# The button that shows an action's dialog is open, by its exact name.
$BUTTONS = @{ 'trust' = 'Trust Publisher & Install'; 'cancel' = 'Trust Publisher & Install'; 'trust-workspace' = 'Trust Workspace & Install' }
# With -File, PowerShell passes "trust,cancel" as one string: split it, and refuse an action it does not know.
$Actions = @($Actions | ForEach-Object { $_ -split ',' } | Where-Object { $_ -ne '' })
foreach ($a in $Actions) { if (-not $BUTTONS.ContainsKey($a)) { Write-Output "unknown action $a"; exit 2 } }
$deadline = (Get-Date).AddSeconds($TimeoutSec)

function Find-TrustButton($name) {
  $pids = Get-CimInstance Win32_Process -Filter "Name='Cursor.exe'" | Where-Object { $_.CommandLine -like "*$UserDataDir*" } | ForEach-Object { $_.ProcessId }
  foreach ($p in $pids) {
    $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
    if (-not $proc -or $proc.MainWindowHandle -eq 0) { continue }
    try {
      $root = $AE::FromHandle($proc.MainWindowHandle)
      $cond = New-Object System.Windows.Automation.PropertyCondition($AE::NameProperty, $name)
      $btn = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
      if ($btn) { return $btn }
    } catch { }
  }
  return $null
}

function Invoke-Element($el) {
  $pattern = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
  $pattern.Invoke()
}

for ($i = 0; $i -lt $Actions.Count; $i++) {
  $action = $Actions[$i]
  $btn = $null
  while (-not $btn -and (Get-Date) -lt $deadline) {
    $btn = Find-TrustButton $BUTTONS[$action]
    if (-not $btn) { Start-Sleep -Milliseconds 1000 }
  }
  if (-not $btn) { Write-Output "dialog $i $action timeout"; exit 1 }
  if ($action -ne 'cancel') {
    Invoke-Element $btn
  } else {
    # The Cancel button is a sibling inside the same dialog.
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $parent = $walker.GetParent($btn)
    $cond = New-Object System.Windows.Automation.PropertyCondition($AE::NameProperty, 'Cancel')
    $cancel = $null
    for ($up = 0; $up -lt 4 -and -not $cancel -and $parent; $up++) {
      $cancel = $parent.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
      if (-not $cancel) { $parent = $walker.GetParent($parent) }
    }
    if (-not $cancel) { Write-Output "dialog $i cancel button-not-found"; exit 1 }
    Invoke-Element $cancel
  }
  Write-Output "dialog $i $action done $(Get-Date -Format o)"
  # Wait for that dialog to close before looking for the next one.
  $gone = (Get-Date).AddSeconds(30)
  while ((Find-TrustButton $BUTTONS[$action]) -and (Get-Date) -lt $gone) { Start-Sleep -Milliseconds 500 }
}
exit 0

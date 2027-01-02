# The windows of an isolated profile's editor, for m3b.mjs (m3b-window.mjs decides and records).
# Usage: powershell -File scripts/e2e/m3b/window-watch.ps1 -UserDataDir <profile>-ud
# One request a line on the standard input, one JSON line back. It ends when the input does.
#   look          {"processes":<n>,"windows":[{"h":"<handle>","minimized":<bool>}]}
#   behind <h>    {"ok":<bool>}    puts the window behind every other window
#   restore <h>   {"ok":<bool>}    restores a minimized window, then puts it behind
#   minimize <h>  {"ok":<bool>}    minimizes the window without taking the focus (m3b.mjs minimize-window)
# It acts only on windows its last look gave. It never reads a title: a container window's
# title carries the open file's plaintext name.
param([Parameter(Mandatory = $true)][string]$UserDataDir)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class SbuildWindow {
  delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr p);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint which);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int how);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  // Visible (a minimized window is) and owned by no other window (GW_OWNER 4).
  public static long[] Of(int[] pids) {
    var found = new List<long>();
    EnumWindows((h, p) => {
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (Array.IndexOf(pids, (int)pid) >= 0 && IsWindowVisible(h) && GetWindow(h, 4) == IntPtr.Zero) found.Add(h.ToInt64());
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }
  public static bool Minimized(long h) { return IsIconic(new IntPtr(h)); }
  // All three are only posted to the window's own thread, so an editor that hangs cannot hold this script.
  // SW_SHOWNOACTIVATE 4: its last size and place. VS Code takes the focus all the same (README.md "창 감시").
  public static bool Restore(long h) { return ShowWindowAsync(new IntPtr(h), 4); }
  // SW_SHOWMINNOACTIVE 7: the window the user works in stays active.
  public static bool Minimize(long h) { return ShowWindowAsync(new IntPtr(h), 7); }
  // HWND_BOTTOM 1; SWP_NOSIZE 1, SWP_NOMOVE 2, SWP_NOACTIVATE 0x10, SWP_ASYNCWINDOWPOS 0x4000.
  public static bool Behind(long h) { return SetWindowPos(new IntPtr(h), new IntPtr(1), 0, 0, 0, 0, 0x4013); }
}
'@

# The profile's editors by process ID, with their start times: Windows gives a dead process's ID to a new one.
$editors = @{}
function Update-Editors {
  foreach ($id in @($editors.Keys)) {
    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
    if (-not $p -or $p.StartTime -ne $editors[$id]) { $editors.Remove($id) }
  }
  # Reading every command line is slow, so only while no editor of the profile is known.
  if ($editors.Count -gt 0) { return }
  foreach ($c in @(Get-CimInstance Win32_Process -Filter "Name='Cursor.exe' OR Name='Code.exe'")) {
    # The editor's own helper processes (--type=...) carry the profile folder too, but own no window.
    if (-not $c.CommandLine -or $c.CommandLine.IndexOf($UserDataDir, [StringComparison]::OrdinalIgnoreCase) -lt 0 -or $c.CommandLine.Contains(' --type=')) { continue }
    $p = Get-Process -Id $c.ProcessId -ErrorAction SilentlyContinue
    if ($p) { $editors[[int]$c.ProcessId] = $p.StartTime }
  }
}

$known = @()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $verb, $handle = $line -split ' ', 2
  if ($verb -eq 'look') {
    Update-Editors
    $known = @([SbuildWindow]::Of([int[]]@($editors.Keys)) | ForEach-Object { "$_" })
    # One window stays a list: ConvertTo-Json unrolls only an array that is piped to it, not one inside the table.
    $answer = @{ processes = $editors.Count; windows = @($known | ForEach-Object { @{ h = $_; minimized = [SbuildWindow]::Minimized([long]$_) } }) }
  } else {
    $ok = $false
    if ($known -contains $handle) {
      if ($verb -eq 'minimize') { $ok = [SbuildWindow]::Minimize([long]$handle) }
      if ($verb -eq 'behind') { $ok = [SbuildWindow]::Behind([long]$handle) }
      if ($verb -eq 'restore') { $ok = [SbuildWindow]::Restore([long]$handle) -and [SbuildWindow]::Behind([long]$handle) }
    }
    $answer = @{ ok = $ok }
  }
  [Console]::Out.WriteLine((ConvertTo-Json $answer -Compress -Depth 3))
}
exit 0

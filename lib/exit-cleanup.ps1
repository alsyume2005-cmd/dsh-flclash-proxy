param([int]$Port = 7890)
# flclash-proxy exit hook (Plan A): runs DETACHED after DSH shuts down, so it
# outlives the process that spawned it. The headless mihomo core dies with its
# pipe peer (the DSH process), but the Windows system-proxy registry persists
# machine-wide. If the system proxy is still ON while nothing serves the mixed
# port and the FlClash GUI is not running, turn the proxy OFF so the machine
# falls back to a direct connection instead of a half-open dead proxy.
# Skips when the port is still up (plugin reload / GUI takeover) so it never
# fights a live core, and otherwise leaves FlClash untouched (on-demand design).
Start-Sleep -Seconds 8
$gui = Get-Process FlClash -ErrorAction SilentlyContinue
$portOpen = $false
try {
  $c = New-Object Net.Sockets.TcpClient
  $c.Connect('127.0.0.1', $Port)
  $portOpen = $c.Connected
  $c.Close()
} catch { $portOpen = $false }
if (-not $gui -and -not $portOpen) {
  $k = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
  $pe = (Get-ItemProperty $k -Name ProxyEnable -ErrorAction SilentlyContinue).ProxyEnable
  if ($pe -eq 1) {
    Set-ItemProperty $k -Name ProxyEnable -Value 0
    try {
      Add-Type -Namespace Win32 -Name Msg -MemberDefinition '[DllImport("user32.dll", SetLastError=true)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'
      foreach ($l in @('Internet Settings', 'Environment')) {
        $r = [UIntPtr]::Zero
        [Win32.Msg]::SendMessageTimeout([IntPtr]0xFFFF, 0x1A, [UIntPtr]::Zero, $l, 2, 2000, [ref]$r) | Out-Null
      }
    } catch {}
  }
}

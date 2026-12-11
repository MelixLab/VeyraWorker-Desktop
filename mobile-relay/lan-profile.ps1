param([int]$SelectedIndex = 0)
$ErrorActionPreference='Stop'
$adapters=@(Get-NetAdapter -Physical | Where-Object { $_.Status -eq 'Up' -and (!$SelectedIndex -or $_.ifIndex -eq $SelectedIndex) })
$candidates=@(if ($adapters.Count) {
  # Enumerate without a per-interface filter: an empty match is data, a cmdlet error is not.
  $addresses=@(Get-NetIPAddress)
  foreach ($adapter in $adapters) {
    foreach ($a in $addresses) {
      if ($a.InterfaceIndex -eq $adapter.ifIndex -and $a.AddressFamily -eq 'IPv4' -and $a.AddressState -eq 'Preferred' -and $a.PrefixLength -ge 8 -and $a.IPAddress -match '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)') {
        @{ip=$a.IPAddress;prefix=[int]$a.PrefixLength;index=[int]$adapter.ifIndex;guid=[string]$adapter.InterfaceGuid}
      }
    }
  }
})
if ($candidates.Count -eq 1) { $candidates[0] | ConvertTo-Json -Compress }
elseif ($SelectedIndex) { '{"changed":true}' }
else { throw 'Need exactly one RFC1918 IPv4 address on an active physical LAN; no LAN listener started.' }

# Hyper-V discovery for a host whose PowerShell is older than 5.1. hyperv_discover_compat.yml copies this file to the host and runs it (ansible.builtin.script),
# which uses none of the Ansible Windows modules, so the host needs only PowerShell 3.0 or newer and the Hyper-V PowerShell module.
# The collection is the same as the inline script of hyperv_discover.yml: change one, change the other.
# Prints  HYPERV_B64:<base64 of a JSON document>  or, when something went wrong,  AGENT_ERROR: <the exception message>.
param([int]$ListVms = 1)   # 0 = only prove the Hyper-V module and the right to list VMs (the "Test" button)
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
try {
  if (-not (Get-Command Get-VM -ErrorAction SilentlyContinue)) { throw 'the Hyper-V PowerShell module is not installed on this host' }
  $all = @(Get-VM)
  $out = [ordered]@{ host = $env:COMPUTERNAME; vms = @() }
  if ($ListVms -eq 1) {
    # What the host says about itself (hardware model, uptime, CPU load, memory, local disks): best effort, a host that does not answer just has none.
    try {
      $cs = Get-CimInstance -ClassName Win32_ComputerSystem
      $os = Get-CimInstance -ClassName Win32_OperatingSystem
      $load = @(Get-CimInstance -ClassName Win32_Processor | ForEach-Object { $_.LoadPercentage } | Where-Object { $_ -ne $null })
      $ld = @(Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType=3')
      $dtot = ($ld | Measure-Object -Property Size -Sum).Sum
      $dfree = ($ld | Measure-Object -Property FreeSpace -Sum).Sum
      $out.hw = [ordered]@{
        manufacturer = [string]$cs.Manufacturer; model = [string]$cs.Model
        uptime_s = [int][math]::Max(0, ((Get-Date) - $os.LastBootUpTime).TotalSeconds)
        cpu_pct = $(if ($load.Count) { [math]::Round(($load | Measure-Object -Average).Average, 1) } else { $null })
        mem_total_mb = [int]($os.TotalVisibleMemorySize / 1024); mem_used_mb = [int](($os.TotalVisibleMemorySize - $os.FreePhysicalMemory) / 1024)
        disk_total_gb = $(if ($dtot) { [math]::Round($dtot / 1GB, 1) } else { $null }); disk_used_gb = $(if ($dtot) { [math]::Round(($dtot - $dfree) / 1GB, 1) } else { $null })
      }
    } catch { }
    # Guest OS name and host name, as the guest reports them through the Hyper-V integration services (best effort: a VM without them just has none).
    $kvp = @{}
    try {
      foreach ($cs in @(Get-CimInstance -Namespace root\virtualization\v2 -ClassName Msvm_ComputerSystem -Filter "Caption='Virtual Machine'")) {
        try {
          $items = @{}
          foreach ($comp in @(Get-CimAssociatedInstance -InputObject $cs -ResultClassName Msvm_KvpExchangeComponent -ErrorAction SilentlyContinue)) {
            foreach ($x in @($comp.GuestIntrinsicExchangeItems)) {
              if (-not $x) { continue }
              $xml = [xml]$x
              $n = $xml.SelectSingleNode("/INSTANCE/PROPERTY[@NAME='Name']/VALUE")
              $v = $xml.SelectSingleNode("/INSTANCE/PROPERTY[@NAME='Data']/VALUE")
              if ($n -and $v) { $items[$n.InnerText] = $v.InnerText }
            }
          }
          $kvp[[string]$cs.Name] = $items
        } catch { }
      }
    } catch { }
    $out.vms = @($all | ForEach-Object {
      $vm = $_
      $g = $kvp[[string]$vm.Id]
      $disk = 0
      try { foreach ($h in @(Get-VMHardDiskDrive -VM $vm)) { $d = Get-VHD -Path $h.Path -ErrorAction SilentlyContinue; if ($d) { $disk += $d.Size } } } catch { }
      $ips = @(); $macs = @()
      foreach ($n in @($vm.NetworkAdapters)) {
        if ($n.MacAddress) { $macs += (($n.MacAddress -replace '(..)(?=.)', '$1:')).ToUpper() }
        foreach ($a in @($n.IPAddresses)) { if ($a -match '^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$' -and $a -notlike '169.254.*') { $ips += $a } }
      }
      $snaps = @(Get-VMSnapshot -VM $vm -ErrorAction SilentlyContinue | ForEach-Object { [ordered]@{ name = $_.Name; created = $_.CreationTime.ToString('o') } })
      [ordered]@{
        guid = [string]$vm.Id; name = $vm.Name; state = [string]$vm.State; generation = $vm.Generation
        cpu = $vm.ProcessorCount; memory_mb = [int]($vm.MemoryAssigned / 1MB); memory_startup_mb = [int]($vm.MemoryStartup / 1MB)
        disk_gb = [math]::Round($disk / 1GB, 1); ips = $ips; macs = $macs; snapshots = $snaps
        os = $(if ($g) { $g['OSName'] } else { $null }); fqdn = $(if ($g) { $g['FullyQualifiedDomainName'] } else { $null })
      }
    })
  }
  $json = $out | ConvertTo-Json -Depth 6 -Compress
  'HYPERV_B64:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
} catch {
  Write-Output ('AGENT_ERROR: ' + (($_.Exception.Message) -replace '[\r\n]+', ' '))
}

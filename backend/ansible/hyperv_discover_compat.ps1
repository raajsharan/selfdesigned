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
  if (($ListVms -eq 1)) {
    # What the host says about itself (hardware model, uptime, CPU load, memory, local disks): best effort, a host that does not answer just has none.
    try {
      $cs = Get-CimInstance -ClassName Win32_ComputerSystem
      $os = Get-CimInstance -ClassName Win32_OperatingSystem
      $load = @(Get-CimInstance -ClassName Win32_Processor | ForEach-Object { $_.LoadPercentage } | Where-Object { $_ -ne $null })
      # Win32_Processor shows only the management OS of a Hyper-V host, so the real CPU load is the hypervisor's own logical-processor counter ("% Total Run Time" of the
      # _Total instance, 0 to 100), read through WMI so that it does not depend on the language of Windows. A formatted WMI class may answer 0 on its first read and covers only a tiny
      # interval when read back to back: it is read once to start it and again a moment later (a second time only when that gave nothing usable; about 2 s, at most about 3 s). A 0 is a real 0 (an idle host).
      # No such class (not a Hyper-V host, no rights) or no sensible value (nothing, or over 100): Win32_Processor is used, and null when it has nothing either.
      $hvcpu = $null
      try {
        $null = Get-CimInstance -ClassName Win32_PerfFormattedData_HvStats_HyperVHypervisorLogicalProcessor -Filter "Name='_Total'"
        for ($i = 0; $i -lt 2 -and $null -eq $hvcpu; $i++) {
          Start-Sleep -Milliseconds 800
          $lp = @(Get-CimInstance -ClassName Win32_PerfFormattedData_HvStats_HyperVHypervisorLogicalProcessor -Filter "Name='_Total'") | Select-Object -First 1
          if ($lp -and $null -ne $lp.PercentTotalRunTime -and $lp.PercentTotalRunTime -le 100) { $hvcpu = [double]$lp.PercentTotalRunTime }
        }
      } catch { }
      $ld = @(Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType=3')
      $dtot = ($ld | Measure-Object -Property Size -Sum).Sum
      $dfree = ($ld | Measure-Object -Property FreeSpace -Sum).Sum
      $out.hw = [ordered]@{
        manufacturer = [string]$cs.Manufacturer; model = [string]$cs.Model
        uptime_s = [int][math]::Max(0, ((Get-Date) - $os.LastBootUpTime).TotalSeconds)
        cpu_pct = $(if ($null -ne $hvcpu) { [math]::Round($hvcpu, 1) } elseif ($load.Count) { [math]::Round(($load | Measure-Object -Average).Average, 1) } else { $null })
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
    # Asking each running guest itself (WMI, by the VM's name; the way a VM list is usually collected). It can wait for the RPC/DCOM timeout when a guest cannot be reached, and a powered-off VM would hang,
    # so only running VMs are asked, a guest that did not answer the first question is not asked the second, and all the questions together get 120 seconds: after that the guests answer
    # only through the integration services (the $kvp above), so a host with many unreachable guests can no longer run the discovery into its time limit.
    $guestUntil = (Get-Date).AddSeconds(120)
    $out.vms = @($all | ForEach-Object {
      $vm = $_
      $ErrorActionPreference = 'SilentlyContinue'   # (this VM only) a VM whose adapters, disks or snapshots cannot be read just has less data; it never stops the list
      $g = $kvp[[string]$vm.VMId]
      $adapters = @(Get-VMNetworkAdapter -VM $vm)
      $ips  = @($adapters | ForEach-Object { $_.IPAddresses } | Where-Object { $_ -match '^\d' -and $_ -notlike '169.254.*' })   # (an address that starts with 169.254 is no address: the adapter found no DHCP)
      $macs = @($adapters | ForEach-Object { $_.MacAddress } | Where-Object { $_ } | ForEach-Object { ($_ -replace '(..)(?=.)', '$1:').ToUpper() })
      $snaps  = @(Get-VMSnapshot -VM $vm)
      $oldest = if ($snaps.Count -gt 0) { ($snaps | Sort-Object CreationTime | Select-Object -First 1).CreationTime.ToString('o') } else { $null }
      $disks  = @(Get-VMHardDiskDrive -VM $vm)
      $diskGB = 0
      foreach ($d in $disks) { try { $diskGB += (Get-VHD -Path $d.Path).FileSize / 1GB } catch {} }
      $osName = ''
      $hostName = ''
      if ($vm.State.ToString() -eq 'Running' -and (Get-Date) -lt $guestUntil) {
        try { $info = Get-WmiObject -Class Win32_OperatingSystem -ComputerName $vm.VMName -ErrorAction Stop; $osName = $info.Caption } catch {}
        if ($osName) { try { $sys = Get-WmiObject -Class Win32_ComputerSystem -ComputerName $vm.VMName -ErrorAction Stop; $hostName = $sys.Name } catch {} }
      }
      if (-not $osName -and $g) { $osName = [string]$g['OSName'] }   # what the guest told the integration services when it did not answer WMI
      [ordered]@{
        guid = [string]$vm.VMId; name = $vm.VMName; host_name = $hostName; state = $vm.State.ToString(); generation = $vm.Generation
        cpu = $vm.ProcessorCount; memory_mb = [int][math]::Round($vm.MemoryStartup / 1MB); memory_startup_mb = [int][math]::Round($vm.MemoryStartup / 1MB)
        memory_type = $(if ($vm.DynamicMemoryEnabled) { 'Dynamic' } else { 'Static' })
        disk_gb = [math]::Round($diskGB, 2); ips = $ips; macs = $macs
        snapshots = @($snaps | ForEach-Object { [ordered]@{ name = $_.Name; created = $_.CreationTime.ToString('o') } }); snapshot_count = $snaps.Count; snapshot_oldest = $oldest
        os = $osName; os_type = $(if ($osName -match 'Windows') { 'Windows' } elseif ($osName -match 'Linux') { 'Linux' } else { 'Unknown' })
        uptime_s = [int][math]::Round($vm.Uptime.TotalSeconds)
        fqdn = $(if ($g) { $g['FullyQualifiedDomainName'] } else { $null })
      }
    })
    $ErrorActionPreference = 'Stop'   # (ForEach-Object runs in this scope: the setting made inside it would otherwise stay on for the rest of the script)
  }
  $json = $out | ConvertTo-Json -Depth 6 -Compress
  'HYPERV_B64:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
} catch {
  Write-Output ('AGENT_ERROR: ' + (($_.Exception.Message) -replace '[\r\n]+', ' '))
}

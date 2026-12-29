#Requires -Version 7.0
# On demand only. Run on a quiet desktop or repeat the same sequence twice.
# Never read a command line, chat, environment block or file name.
[CmdletBinding()]
param(
    [ValidateRange(2, 600)] [int] $Seconds = 30,
    [int] $CodegId
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false)
$env:PYTHONIOENCODING = 'utf-8'
if (-not $IsWindows) { throw 'This probe requires Windows.' }

function Read-CodegSample {
    $processes = Get-CimInstance -ClassName Win32_Process -Filter "Name='codeg.exe' OR Name='msedgewebview2.exe'" -Property Name, ProcessId, ParentProcessId, CreationDate, UserModeTime, KernelModeTime, WorkingSetSize, PrivatePageCount, ReadTransferCount, WriteTransferCount
    $roots = @($processes | Where-Object { $_.Name -eq 'codeg.exe' -and (!$CodegId -or $_.ProcessId -eq $CodegId) })
    if ($roots.Count -ne 1) { throw 'Specify the running Codeg process with -CodegId.' }
    $seen = @{ $roots[0].ProcessId = $roots[0] }
    do {
        $size = $seen.Count
        foreach ($item in $processes) {
            $parent = $seen[$item.ParentProcessId]
            if ($item.Name -eq 'msedgewebview2.exe' -and $parent -and $item.CreationDate -ge $parent.CreationDate) {
                $seen[$item.ProcessId] = $item
            }
        }
    } while ($seen.Count -ne $size)
    $disk = Get-CimInstance -ClassName Win32_PerfRawData_PerfDisk_PhysicalDisk -Filter "Name='_Total'" -Property DiskReadBytesPersec, DiskWriteBytesPersec -ErrorAction SilentlyContinue
    return [pscustomobject]@{
        Root = $roots[0]
        Processes = $seen
        Disk = $disk
        Tick = [Diagnostics.Stopwatch]::GetTimestamp()
    }
}

function Measure-CodegDelta($Before, $After) {
    if ($Before.Root.ProcessId -ne $After.Root.ProcessId -or $Before.Root.CreationDate -ne $After.Root.CreationDate) {
        throw 'Codeg changed during the measurement.'
    }
    $cpu = $reads = $writes = $matched = 0L
    foreach ($item in $After.Processes.Values) {
        $old = $Before.Processes[$item.ProcessId]
        if (!$old -or $old.CreationDate -ne $item.CreationDate) { continue }
        $matched++
        $cpu += ($item.UserModeTime - $old.UserModeTime) + ($item.KernelModeTime - $old.KernelModeTime)
        $reads += $item.ReadTransferCount - $old.ReadTransferCount
        $writes += $item.WriteTransferCount - $old.WriteTransferCount
    }
    $elapsed = ($After.Tick - $Before.Tick) / [Diagnostics.Stopwatch]::Frequency
    [pscustomobject]@{
        Seconds = [math]::Round($elapsed, 2)
        ProcessCountsBeforeMatchedAfter = @($Before.Processes.Count, $matched, $After.Processes.Count)
        CpuOneCorePercent = [math]::Round(100 * $cpu / 1e7 / $elapsed, 2)
        WorkingSetMiBBeforeAfter = @(foreach ($snap in $Before,$After) {
            [math]::Round(($snap.Processes.Values | Measure-Object -Property WorkingSetSize -Sum).Sum / 1MB, 2)
        })
        PrivateCommitMiBBeforeAfter = @(foreach ($snap in $Before,$After) {
            [math]::Round(($snap.Processes.Values | Measure-Object -Property PrivatePageCount -Sum).Sum / 1MB, 2)
        })
        ProcessReadBytesIncludingPipes = $reads
        ProcessWriteBytesIncludingPipes = $writes
        MachineDiskReadBytes = if ($Before.Disk -and $After.Disk) { $After.Disk.DiskReadBytesPersec - $Before.Disk.DiskReadBytesPersec }
        MachineDiskWriteBytes = if ($Before.Disk -and $After.Disk) { $After.Disk.DiskWriteBytesPersec - $Before.Disk.DiskWriteBytesPersec }
    }
}

$first = Read-CodegSample
Start-Sleep -Seconds $Seconds
Measure-CodegDelta $first (Read-CodegSample) | ConvertTo-Json -Compress

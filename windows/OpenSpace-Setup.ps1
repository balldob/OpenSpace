<#
.SYNOPSIS
    OpenSpace Setup for Windows: install OpenSpace next to Windows (dual boot),
    started from Windows. No USB stick, no BIOS fiddling.

.DESCRIPTION
    1. Shrinks C: and makes two partitions in the freed space:
         * OSPACE-BOOT  a small FAT32 staging partition holding the OpenSpace live system
         * (raw)        the partition OpenSpace gets installed into
    2. Puts a tiny bootloader on the EFI partition and adds a one-time
       "OpenSpace Setup" firmware boot entry (Windows stays the default).
    3. You restart. OpenSpace boots from the staging partition, asks you for a
       password, installs itself into the prepared partition, sets up a boot menu
       that lists both OpenSpace and Windows, and reboots into OpenSpace.

    Remove everything again with -Uninstall (or the Uninstall button).

.EXAMPLE
    .\OpenSpace-Setup.cmd                      # GUI (self-elevates)
.EXAMPLE
    .\OpenSpace-Setup.ps1 -NoGui -Iso D:\openspace.iso -SizeGB 60 -User astro
.EXAMPLE
    .\OpenSpace-Setup.ps1 -DryRun -NoGui -Iso D:\openspace.iso -User astro   # show every step, change nothing
.EXAMPLE
    .\OpenSpace-Setup.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [string]$Iso,
    [int]$SizeGB = 40,
    [string]$User,
    [string]$FullName,
    [string]$Hostname = 'openspace',
    [switch]$KeepWindowsDefault,
    [switch]$SuspendBitLocker,
    [switch]$NoGui,
    [switch]$DryRun,
    [switch]$Uninstall,
    [switch]$Yes,
    [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'

# =========================================================================== #
# core: pure logic + install/uninstall steps. Kept in one scriptblock so the
# GUI can run it in a background runspace while the window stays responsive.
# =========================================================================== #
$Core = {
    $Script:Version      = '1.0.0'
    $Script:StagingLabel = 'OSPACE-BOOT'          # FAT32 label, max 11 chars
    $Script:SetupDesc    = 'OpenSpace Setup'      # one-time firmware boot entry
    $Script:RegKey       = 'HKLM:\SOFTWARE\OpenSpace'
    $Script:EspGuid      = '{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}'
    $Script:MinRootGB    = 12                     # Linux installer needs 10 GiB+
    $Script:WinHeadroomGB = 20                    # keep this much free for Windows itself
    $Script:GB           = [int64]1073741824

    function Write-Log([string]$Message) {
        if ($Script:Sync) { $Script:Sync.Log.Enqueue($Message) } else { Write-Host $Message }
    }
    function Set-Progress([int]$Percent, [string]$Message) {
        if ($Script:Sync) { $Script:Sync.Percent = $Percent; $Script:Sync.Status = $Message }
        Write-Log ''
        Write-Log "== $Message"
    }
    # Every change to the machine goes through here, so -DryRun shows the full plan.
    function Invoke-Change([string]$What, [scriptblock]$Action) {
        Write-Log "  > $What"
        if ($Script:DryRunMode) { return $null }
        return & $Action
    }

    # ----- pure helpers (covered by -SelfTest) --------------------------------
    function Get-BcdGuid([string]$Text) {
        $m = [regex]::Match($Text, '\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}')
        if ($m.Success) { return $m.Value } else { return $null }
    }

    # GUIDs of firmware boot entries whose description contains $Pattern.
    # Works whatever language Windows is in (doesn't rely on field names).
    function Find-FirmwareEntries([string]$EnumText, [string]$Pattern) {
        $found = @()
        foreach ($block in ($EnumText -split "(\r?\n){2,}")) {
            if ($block -match [regex]::Escape($Pattern)) {
                $g = Get-BcdGuid $block
                if ($g -and $g -ne '{fwbootmgr}') { $found += $g }
            }
        }
        return $found
    }

    function Test-Username([string]$Name) {
        return ($Name -cmatch '^[a-z_][a-z0-9_-]{0,31}$') -and ($Name -notin @('root', 'space'))
    }
    function Test-Hostname([string]$Name) { return $Name -match '^[a-zA-Z0-9-]{1,63}$' }

    # How big each partition is, and whether C: can give that much.
    function Get-InstallPlan([int64]$LiveBytes, [int]$RootGB, [int64]$CSize, [int64]$CMinSize) {
        $GB = $Script:GB
        $staging = [int64]([math]::Ceiling(($LiveBytes + 512MB) / $GB)) * $GB
        if ($staging -lt 3 * $GB) { $staging = 3 * $GB }
        $root = [int64]$RootGB * $GB
        $total = $staging + $root
        $maxRootGB = [math]::Floor(($CSize - $CMinSize - $Script:WinHeadroomGB * $GB - $staging) / $GB)
        $ok = ($RootGB -ge $Script:MinRootGB) -and ($RootGB -le $maxRootGB)
        return [pscustomobject]@{
            StagingBytes = $staging; RootBytes = $root; TotalBytes = $total
            NewCSize = $CSize - $total; MaxRootGB = [int]$maxRootGB; Ok = $ok
        }
    }

    function New-GrubConfig([string]$Kernel, [string]$Initrd) {
        $live = 'boot=live components quiet splash username=space hostname=openspace'
        return @"
# Written by OpenSpace Setup for Windows $Script:Version
set timeout=5
set default=0
insmod all_video
set color_normal=light-magenta/black
set color_highlight=black/light-cyan
set menu_color_normal=light-magenta/black
set menu_color_highlight=black/light-cyan

menuentry "Finish installing OpenSpace" {
    linux /live/$Kernel $live openspace.autoinstall
    initrd /live/$Initrd
}
menuentry "Try OpenSpace without installing (live)" {
    linux /live/$Kernel $live
    initrd /live/$Initrd
}
menuentry "Back to Windows" {
    search --no-floppy --file --set=win /EFI/Microsoft/Boot/bootmgfw.efi
    chainloader (`$win)/EFI/Microsoft/Boot/bootmgfw.efi
}
"@ -replace "`r`n", "`n"
    }

    function New-InstallConfig([string]$PartGuid, [string]$UserName, [string]$Full, [string]$HostName, [bool]$OpenSpaceDefault) {
        return ([ordered]@{
            partuuid          = $PartGuid
            user              = $UserName
            fullname          = $(if ($Full) { $Full } else { $UserName })
            hostname          = $HostName
            openspace_default = $OpenSpaceDefault
            created_by        = "OpenSpace-Setup $Script:Version"
        } | ConvertTo-Json)
    }

    # ----- probing Windows ------------------------------------------------------
    function Get-SystemReport {
        $r = [ordered]@{
            IsAdmin = $false; Uefi = $false; SecureBoot = $null; BitLocker = $false
            DiskNumber = $null; PartitionStyle = ''; CSize = [int64]0; CMin = [int64]0
            CanGiveGB = 0; Existing = $null; Problems = @()
        }
        $id = [Security.Principal.WindowsIdentity]::GetCurrent()
        $r.IsAdmin = (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        $r.Uefi = ($env:firmware_type -eq 'UEFI')
        try { $r.SecureBoot = [bool](Confirm-SecureBootUEFI) } catch { $r.SecureBoot = $null }
        try {
            $bl = Get-BitLockerVolume -MountPoint $env:SystemDrive -ErrorAction Stop
            $r.BitLocker = ($bl.ProtectionStatus -eq 'On')
        } catch { }
        try {
            $letter = $env:SystemDrive.TrimEnd(':')
            $cpart = Get-Partition -DriveLetter $letter
            $disk = $cpart | Get-Disk
            $r.DiskNumber = $disk.Number
            $r.PartitionStyle = [string]$disk.PartitionStyle
            $sup = Get-PartitionSupportedSize -DriveLetter $letter
            $r.CSize = [int64]$cpart.Size
            $r.CMin = [int64]$sup.SizeMin
            $r.CanGiveGB = [int][math]::Floor(($r.CSize - $r.CMin) / $Script:GB) - $Script:WinHeadroomGB
        } catch { $r.Problems += "Couldn't read the system disk: $($_.Exception.Message)" }
        if (Test-Path $Script:RegKey) { $r.Existing = Get-ItemProperty $Script:RegKey }

        if (-not $r.IsAdmin)               { $r.Problems += 'Not running as administrator.' }
        if (-not $r.Uefi)                  { $r.Problems += 'This PC boots in legacy BIOS mode. OpenSpace Setup needs UEFI (use the USB route instead).' }
        if ($r.SecureBoot -eq $true)       { $r.Problems += 'Secure Boot is ON. Turn it off in your UEFI/BIOS settings, then run this again.' }
        if ($r.PartitionStyle -and $r.PartitionStyle -ne 'GPT') { $r.Problems += "System disk is $($r.PartitionStyle), not GPT." }
        if ($r.CanGiveGB -lt ($Script:MinRootGB + 3)) { $r.Problems += "Not enough room: C: can only spare about $([math]::Max(0,$r.CanGiveGB)) GB (need $($Script:MinRootGB + 3)+). Free up space or defragment, then retry." }
        if ($r.Existing)                   { $r.Problems += 'OpenSpace Setup already ran on this PC. Uninstall first to start over.' }
        return [pscustomobject]$r
    }

    function Get-IsoInfo([string]$Path) {
        if (-not (Test-Path -LiteralPath $Path)) { throw "ISO not found: $Path" }
        $full = (Resolve-Path -LiteralPath $Path).Path
        $img = Get-DiskImage -ImagePath $full
        if (-not $img.Attached) { $img = Mount-DiskImage -ImagePath $full -PassThru }
        $vol = $null
        for ($i = 0; $i -lt 40 -and -not ($vol -and $vol.DriveLetter); $i++) {
            $vol = Get-DiskImage -ImagePath $full | Get-Volume
            if (-not ($vol -and $vol.DriveLetter)) { Start-Sleep -Milliseconds 250 }
        }
        if (-not $vol.DriveLetter) { throw 'The ISO mounted but got no drive letter.' }
        $root = "$($vol.DriveLetter):\"
        $live = Join-Path $root 'live'
        $sq = Join-Path $live 'filesystem.squashfs'
        $efi = Join-Path $root 'openspace\grubx64.efi'
        $kernel = Get-ChildItem $live -Filter 'vmlinuz*' -ErrorAction SilentlyContinue | Select-Object -First 1
        $initrd = Get-ChildItem $live -Filter 'initrd*' -ErrorAction SilentlyContinue | Select-Object -First 1
        $problems = @()
        if (-not (Test-Path $sq)) { $problems += 'No live\filesystem.squashfs: not an OpenSpace ISO.' }
        elseif ((Get-Item $sq).Length -ge 4GB) { $problems += 'filesystem.squashfs is 4 GB or larger and cannot be stored on FAT32.' }
        if (-not (Test-Path $efi)) { $problems += 'No openspace\grubx64.efi: this ISO is too old for Windows setup (rebuild it).' }
        if (-not $kernel -or -not $initrd) { $problems += 'Kernel or initrd missing in live\.' }
        $bytes = [int64](Get-ChildItem $live -Recurse -File | Measure-Object Length -Sum).Sum
        return [pscustomobject]@{
            Path = $Path; Root = $root; Live = $live; Efi = $efi; LiveBytes = $bytes
            Kernel = $(if ($kernel) { $kernel.Name }); Initrd = $(if ($initrd) { $initrd.Name })
            Problems = $problems
        }
    }

    function Get-FreeDriveLetter {
        $used = (Get-PSDrive -PSProvider FileSystem).Name
        foreach ($c in [char[]]'ZYXWVUTSRQPONMLKJIHGFED') { if ($used -notcontains [string]$c) { return [string]$c } }
        throw 'No free drive letter.'
    }

    function Copy-WithProgress([string]$From, [string]$To, [int]$PctFrom, [int]$PctTo) {
        $files = Get-ChildItem $From -Recurse -File
        $total = [int64]($files | Measure-Object Length -Sum).Sum
        $done = [int64]0
        $buf = New-Object byte[] (4MB)
        foreach ($f in $files) {
            $rel = $f.FullName.Substring($From.TrimEnd('\').Length).TrimStart('\')
            $dst = Join-Path $To $rel
            New-Item -ItemType Directory -Force -Path (Split-Path $dst) | Out-Null
            $in = [IO.File]::OpenRead($f.FullName)
            $out = [IO.File]::Create($dst)
            try {
                while (($n = $in.Read($buf, 0, $buf.Length)) -gt 0) {
                    $out.Write($buf, 0, $n)
                    $done += $n
                    if ($Script:Sync -and $total) {
                        $Script:Sync.Percent = $PctFrom + [int](($PctTo - $PctFrom) * $done / $total)
                    }
                }
            } finally { $in.Close(); $out.Close() }
            Write-Log ("    copied {0} ({1:N0} MB)" -f $rel, ($f.Length / 1MB))
        }
    }

    function Invoke-Bcd([string[]]$BcdArgs) {
        $o = & bcdedit.exe @BcdArgs 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) { throw "bcdedit $($BcdArgs -join ' ') failed: $o" }
        return $o
    }

    function Invoke-WithEsp([scriptblock]$Action) {
        $l = Get-FreeDriveLetter
        & mountvol.exe "$($l):" /s | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not mount the EFI system partition.' }
        try { & $Action "$($l):\" } finally { & mountvol.exe "$($l):" /d | Out-Null }
    }

    # ----- install --------------------------------------------------------------
    function Install-OpenSpace($Opts) {
        $undo = New-Object System.Collections.Generic.List[scriptblock]
        $isoMounted = $false
        try {
            Set-Progress 2 'Checking this PC'
            $rep = Get-SystemReport
            $blocking = @($rep.Problems | Where-Object { $Script:DryRunMode -eq $false -or $_ -notmatch 'administrator|already ran' })
            if ($blocking.Count) { throw ($blocking -join "`n") }

            Set-Progress 5 'Reading the OpenSpace ISO'
            $iso = Get-IsoInfo $Opts.Iso
            $isoMounted = $true
            if ($iso.Problems.Count) { throw ($iso.Problems -join "`n") }
            $plan = Get-InstallPlan $iso.LiveBytes $Opts.SizeGB $rep.CSize $rep.CMin
            if (-not $plan.Ok) { throw "OpenSpace size must be between $Script:MinRootGB and $($plan.MaxRootGB) GB." }
            Write-Log ("  staging {0} GB + OpenSpace {1} GB taken from C:" -f ($plan.StagingBytes / $Script:GB), ($plan.RootBytes / $Script:GB))
            $disk = $rep.DiskNumber
            $c = $env:SystemDrive.TrimEnd(':')

            if ($rep.BitLocker -and $Opts.SuspendBitLocker) {
                Set-Progress 8 'Pausing BitLocker for the next restarts'
                Invoke-Change "Suspend-BitLocker $($env:SystemDrive) for 3 restarts" { Suspend-BitLocker -MountPoint $env:SystemDrive -RebootCount 3 | Out-Null }
            }

            Set-Progress 10 "Shrinking $($env:SystemDrive) (can take a few minutes)"
            $oldC = $rep.CSize
            Invoke-Change ("Resize-Partition {0}: to {1:N1} GB" -f $c, ($plan.NewCSize / $Script:GB)) { Resize-Partition -DriveLetter $c -Size $plan.NewCSize }
            $undo.Add({ Resize-Partition -DriveLetter $c -Size (Get-PartitionSupportedSize -DriveLetter $c).SizeMax })

            Set-Progress 20 'Creating the OpenSpace partition'
            $root = Invoke-Change ("New-Partition on disk {0}, {1} GB, no drive letter, left unformatted" -f $disk, ($plan.RootBytes / $Script:GB)) {
                New-Partition -DiskNumber $disk -Size $plan.RootBytes
            }
            $rootGuid = $(if ($root) { $root.Guid } else { '{00000000-0000-0000-0000-00000000d0d0}' })
            if ($root) { $undo.Insert(0, { Remove-Partition -DiskNumber $disk -PartitionNumber $root.PartitionNumber -Confirm:$false }) }

            Set-Progress 25 "Creating the $Script:StagingLabel staging partition"
            $stage = Invoke-Change ("New-Partition on disk {0}, {1} GB, FAT32 '{2}'" -f $disk, ($plan.StagingBytes / $Script:GB), $Script:StagingLabel) {
                $p = New-Partition -DiskNumber $disk -Size $plan.StagingBytes -AssignDriveLetter
                Format-Volume -Partition $p -FileSystem FAT32 -NewFileSystemLabel $Script:StagingLabel -Confirm:$false -Force | Out-Null
                Get-Partition -DiskNumber $disk -PartitionNumber $p.PartitionNumber
            }
            if ($stage) { $undo.Insert(0, { Remove-Partition -DiskNumber $disk -PartitionNumber $stage.PartitionNumber -Confirm:$false }) }
            $stageRoot = $(if ($stage) { "$($stage.DriveLetter):\" } else { 'S:\' })

            Set-Progress 30 'Copying the OpenSpace live system'
            Invoke-Change "copy $($iso.Live) -> $($stageRoot)live" { Copy-WithProgress $iso.Live (Join-Path $stageRoot 'live') 30 80 }

            Set-Progress 82 'Writing the setup boot menu'
            $grub = New-GrubConfig $iso.Kernel $iso.Initrd
            $json = New-InstallConfig ($rootGuid.Trim('{}').ToLower()) $Opts.User $Opts.FullName $Opts.Hostname (-not $Opts.KeepWindowsDefault)
            Invoke-Change "write $($stageRoot)openspace\grub.cfg + install.json" {
                New-Item -ItemType Directory -Force -Path (Join-Path $stageRoot 'openspace') | Out-Null
                [IO.File]::WriteAllText((Join-Path $stageRoot 'openspace\grub.cfg'), $grub)
                [IO.File]::WriteAllText((Join-Path $stageRoot 'openspace\install.json'), $json)
            }
            if ($Script:DryRunMode) { $grub -split "`n" | ForEach-Object { Write-Log "    | $_" }; $json -split "`n" | ForEach-Object { Write-Log "    | $_" } }

            Set-Progress 86 'Adding the bootloader to the EFI partition'
            Invoke-Change 'copy openspace\grubx64.efi -> ESP:\EFI\OpenSpaceSetup\grubx64.efi' {
                Invoke-WithEsp { param($esp)
                    New-Item -ItemType Directory -Force -Path (Join-Path $esp 'EFI\OpenSpaceSetup') | Out-Null
                    Copy-Item $iso.Efi (Join-Path $esp 'EFI\OpenSpaceSetup\grubx64.efi') -Force
                }
            }
            $undo.Insert(0, { Invoke-WithEsp { param($esp) Remove-Item (Join-Path $esp 'EFI\OpenSpaceSetup') -Recurse -Force -ErrorAction SilentlyContinue } })

            Set-Progress 90 'Adding a one-time "OpenSpace Setup" boot entry'
            $bcdGuid = Invoke-Change "bcdedit /copy {bootmgr} /d `"$Script:SetupDesc`"" { Get-BcdGuid (Invoke-Bcd @('/copy', '{bootmgr}', '/d', $Script:SetupDesc)) }
            if (-not $Script:DryRunMode -and -not $bcdGuid) { throw 'bcdedit did not return a GUID for the new entry.' }
            if ($bcdGuid) { $undo.Insert(0, { Invoke-Bcd @('/delete', $bcdGuid) | Out-Null }) }
            Invoke-Change "bcdedit /set $bcdGuid path \EFI\OpenSpaceSetup\grubx64.efi" { Invoke-Bcd @('/set', $bcdGuid, 'path', '\EFI\OpenSpaceSetup\grubx64.efi') | Out-Null }
            Invoke-Change "bcdedit /set {fwbootmgr} displayorder $bcdGuid /addlast" { Invoke-Bcd @('/set', '{fwbootmgr}', 'displayorder', $bcdGuid, '/addlast') | Out-Null }
            Invoke-Change "bcdedit /set {fwbootmgr} bootsequence $bcdGuid   (next restart only)" { Invoke-Bcd @('/set', '{fwbootmgr}', 'bootsequence', $bcdGuid) | Out-Null }

            Set-Progress 95 'Tidying up'
            if ($stage) {
                Invoke-Change "hide the staging partition's drive letter" {
                    Remove-PartitionAccessPath -DiskNumber $disk -PartitionNumber $stage.PartitionNumber -AccessPath $stageRoot
                }
            }
            Invoke-Change "remember the install in $Script:RegKey (used by Uninstall)" {
                New-Item -Path $Script:RegKey -Force | Out-Null
                $props = @{
                    Version = $Script:Version; DiskNumber = $disk; RootGuid = $rootGuid
                    StagingGuid = $(if ($stage) { $stage.Guid } else { '' }); SetupBcdGuid = $bcdGuid
                    OldCSize = [string]$oldC; Installed = (Get-Date).ToString('s')
                }
                foreach ($k in $props.Keys) { Set-ItemProperty -Path $Script:RegKey -Name $k -Value $props[$k] }
            }
            $undo.Clear()
            Set-Progress 100 'Ready! Restart to finish installing OpenSpace.'
            return $true
        } catch {
            Write-Log ''
            Write-Log "!! $($_.Exception.Message)"
            if ($undo.Count -and -not $Script:DryRunMode) {
                Write-Log 'Rolling back the changes made so far...'
                foreach ($u in $undo) { try { & $u } catch { Write-Log "   (rollback step failed: $($_.Exception.Message))" } }
                Write-Log 'Rolled back.'
            }
            throw
        } finally {
            if ($isoMounted -and -not $Script:DryRunMode) { try { Dismount-DiskImage -ImagePath (Resolve-Path -LiteralPath $Opts.Iso).Path | Out-Null } catch { } }
        }
    }

    # ----- uninstall ----------------------------------------------------------
    function Uninstall-OpenSpace {
        Set-Progress 5 'Looking for OpenSpace'
        $state = $null
        if (Test-Path $Script:RegKey) { $state = Get-ItemProperty $Script:RegKey }

        Set-Progress 15 'Removing OpenSpace boot entries'
        $enum = Invoke-Bcd @('/enum', 'firmware', '/v')
        foreach ($g in (Find-FirmwareEntries $enum 'OpenSpace')) {
            Invoke-Change "bcdedit /delete $g" { Invoke-Bcd @('/delete', $g) | Out-Null }
        }
        Invoke-Change 'remove ESP:\EFI\OpenSpace and ESP:\EFI\OpenSpaceSetup' {
            Invoke-WithEsp { param($esp)
                foreach ($d in 'EFI\OpenSpace', 'EFI\OpenSpaceSetup') { Remove-Item (Join-Path $esp $d) -Recurse -Force -ErrorAction SilentlyContinue }
            }
        }

        Set-Progress 40 'Deleting the OpenSpace partitions'
        $parts = @()
        if ($state) {
            $all = Get-Partition -DiskNumber $state.DiskNumber
            $parts = @($all | Where-Object { $_.Guid -eq $state.RootGuid -or $_.Guid -eq $state.StagingGuid })
        } else {
            # no record: only the staging partition can be identified safely
            $parts = @(Get-Volume -FileSystemLabel $Script:StagingLabel -ErrorAction SilentlyContinue | Get-Partition)
            Write-Log '  No install record found: only the OSPACE-BOOT partition will be removed.'
            Write-Log '  Delete the OpenSpace (Linux) partition yourself in Disk Management if it is still there.'
        }
        foreach ($p in $parts) {
            Invoke-Change ("Remove-Partition disk {0} partition {1} ({2:N1} GB)" -f $p.DiskNumber, $p.PartitionNumber, ($p.Size / $Script:GB)) {
                Remove-Partition -DiskNumber $p.DiskNumber -PartitionNumber $p.PartitionNumber -Confirm:$false
            }
        }

        Set-Progress 70 "Giving the space back to $($env:SystemDrive)"
        $c = $env:SystemDrive.TrimEnd(':')
        Invoke-Change "Resize-Partition $($c): to its maximum size" {
            $max = (Get-PartitionSupportedSize -DriveLetter $c).SizeMax
            if ($max -gt (Get-Partition -DriveLetter $c).Size) { Resize-Partition -DriveLetter $c -Size $max }
        }
        Invoke-Change "delete $Script:RegKey" { Remove-Item $Script:RegKey -Recurse -Force -ErrorAction SilentlyContinue }
        Set-Progress 100 'OpenSpace has been removed.'
    }
}

# load the core into this session
. $Core

# =========================================================================== #
# self-test (any OS, no admin): exercises the pure logic
# =========================================================================== #
if ($SelfTest) {
    $fail = 0
    function Check($name, $cond) {
        if ($cond) { Write-Host "  ok   $name" -ForegroundColor Green } else { Write-Host "  FAIL $name" -ForegroundColor Red; $script:fail++ }
    }
    Write-Host 'OpenSpace-Setup self-test'
    Check 'bcd guid (english)'  ((Get-BcdGuid 'The entry was successfully copied to {6e2b5a3c-1d4f-11ee-9c5a-0a0027000004}.') -eq '{6e2b5a3c-1d4f-11ee-9c5a-0a0027000004}')
    Check 'bcd guid (german)'   ((Get-BcdGuid 'Der Eintrag wurde erfolgreich in {12345678-aaaa-bbbb-cccc-1234567890ab} kopiert.') -eq '{12345678-aaaa-bbbb-cccc-1234567890ab}')
    Check 'bcd guid (none)'     ($null -eq (Get-BcdGuid 'Error: access denied'))
    $enum = @"
Firmware Boot Manager
---------------------
identifier              {a5a30fa2-3d06-4e9f-b5f4-a01df9d1fcba}
displayorder            {9dea862c-5cdd-4e70-acc1-f32b344d4795}
                        {11111111-2222-3333-4444-555555555555}

Windows Boot Manager
--------------------
identifier              {9dea862c-5cdd-4e70-acc1-f32b344d4795}
device                  partition=\Device\HarddiskVolume1
description             Windows Boot Manager

Firmware Application (101fffff)
-------------------------------
identifier              {11111111-2222-3333-4444-555555555555}
device                  partition=\Device\HarddiskVolume1
path                    \EFI\OpenSpaceSetup\grubx64.efi
description             OpenSpace Setup

Firmware-Anwendung (101fffff)
-----------------------------
Bezeichner              {66666666-7777-8888-9999-000000000000}
Beschreibung            OpenSpace
"@
    $fw = @(Find-FirmwareEntries $enum 'OpenSpace')
    Check 'finds both OpenSpace firmware entries' ($fw.Count -eq 2 -and $fw -contains '{11111111-2222-3333-4444-555555555555}' -and $fw -contains '{66666666-7777-8888-9999-000000000000}')
    Check 'never matches Windows Boot Manager' ($fw -notcontains '{9dea862c-5cdd-4e70-acc1-f32b344d4795}')
    Check 'username ok'        (Test-Username 'astro')
    Check 'username bad caps'  (-not (Test-Username 'Astro'))
    Check 'username reserved'  (-not (Test-Username 'root'))
    Check 'hostname ok'        (Test-Hostname 'star-base1')
    Check 'hostname bad'       (-not (Test-Hostname 'star base'))
    $p = Get-InstallPlan (2.3GB) 40 (500GB) (120GB)
    Check 'plan staging rounds up to 3 GB' ($p.StagingBytes -eq 3GB)
    Check 'plan total'          ($p.TotalBytes -eq 43GB)
    Check 'plan ok'             $p.Ok
    Check 'plan max root'       ($p.MaxRootGB -eq 357)
    $small = Get-InstallPlan (2.3GB) 40 (100GB) (70GB)
    Check 'plan refuses when C: too full' (-not $small.Ok)
    $big = Get-InstallPlan (3.6GB) 20 (500GB) (120GB)
    Check 'plan staging grows with ISO' ($big.StagingBytes -eq 5GB)
    $g = New-GrubConfig 'vmlinuz' 'initrd.img'
    Check 'grub autoinstall entry' ($g -match 'linux /live/vmlinuz boot=live .* openspace\.autoinstall')
    Check 'grub live entry'        ($g -match 'Try OpenSpace')
    Check 'grub windows entry'     ($g -match 'chainloader \(\$win\)/EFI/Microsoft/Boot/bootmgfw\.efi')
    Check 'grub has unix newlines' ($g -notmatch "`r")
    $j = New-InstallConfig 'b4a9edd2-67fe-40f0-a032-ccdb94fe2dee' 'astro' '' 'starbase' $true | ConvertFrom-Json
    Check 'install.json fields' ($j.partuuid -eq 'b4a9edd2-67fe-40f0-a032-ccdb94fe2dee' -and $j.user -eq 'astro' -and $j.fullname -eq 'astro' -and $j.openspace_default -eq $true)
    if ($env:OPENSPACE_SELFTEST_OUT) {
        [IO.File]::WriteAllText((Join-Path $env:OPENSPACE_SELFTEST_OUT 'grub.cfg'), $g)
        [IO.File]::WriteAllText((Join-Path $env:OPENSPACE_SELFTEST_OUT 'install.json'), (New-InstallConfig 'b4a9edd2-67fe-40f0-a032-ccdb94fe2dee' 'astro' 'Astro Naut' 'starbase' $true))
    }
    if ($fail) { Write-Host "$fail failed" -ForegroundColor Red; exit 1 } else { Write-Host 'all passed' -ForegroundColor Green; exit 0 }
}

if ($env:OS -ne 'Windows_NT') { Write-Error 'OpenSpace-Setup runs on Windows. (Use -SelfTest elsewhere.)'; exit 1 }
$Script:DryRunMode = [bool]$DryRun

# =========================================================================== #
# text mode
# =========================================================================== #
function Start-Cli {
    Write-Host "`n  OPENSPACE SETUP $Script:Version$(if ($DryRun) { '  [DRY RUN]' })`n" -ForegroundColor Magenta
    if ($Uninstall) {
        if (-not $Yes -and -not $DryRun -and (Read-Host 'Remove OpenSpace from this PC? Type REMOVE') -ne 'REMOVE') { return }
        Uninstall-OpenSpace; return
    }
    $rep = Get-SystemReport
    Write-Host ("  Firmware: {0}   Secure Boot: {1}   BitLocker: {2}   C: can spare ~{3} GB" -f `
        $(if ($rep.Uefi) { 'UEFI' } else { 'BIOS' }), $(if ($rep.SecureBoot) { 'ON' } elseif ($rep.SecureBoot -eq $false) { 'off' } else { '?' }),
        $(if ($rep.BitLocker) { 'on' } else { 'off' }), $rep.CanGiveGB)
    $blocking = @($rep.Problems | Where-Object { -not $DryRun -or $_ -notmatch 'administrator|already ran' })
    if ($blocking.Count) { $blocking | ForEach-Object { Write-Host "  x $_" -ForegroundColor Red }; exit 1 }
    if (-not $Iso) { $Iso = Read-Host 'Path to the OpenSpace ISO' }
    if (-not $User) { $User = Read-Host 'Username (lowercase)' }
    if (-not (Test-Username $User)) { throw "Invalid username '$User' (lowercase letters, digits, - and _)." }
    if (-not (Test-Hostname $Hostname)) { throw "Invalid computer name '$Hostname'." }
    $sb = [bool]$SuspendBitLocker
    if ($rep.BitLocker -and -not $sb -and -not $Yes) { $sb = (Read-Host 'BitLocker is on. Pause it for the next restarts so you are not asked for the recovery key? [Y/n]') -ne 'n' }
    Write-Host "`n  This will shrink $($env:SystemDrive) by about $($SizeGB + 3) GB and add a one-time boot entry."
    Write-Host '  Back up your files first: resizing partitions is never zero-risk.' -ForegroundColor Yellow
    if (-not $Yes -and -not $DryRun -and (Read-Host 'Type SHRINK to continue') -ne 'SHRINK') { return }
    $ok = Install-OpenSpace ([pscustomobject]@{ Iso = $Iso; SizeGB = $SizeGB; User = $User; FullName = $FullName; Hostname = $Hostname
                                                 KeepWindowsDefault = [bool]$KeepWindowsDefault; SuspendBitLocker = $sb })
    if ($ok -and -not $DryRun) {
        Write-Host "`n  Done. Restart to finish installing OpenSpace (it happens automatically)." -ForegroundColor Green
        if ((Read-Host 'Restart now? [y/N]') -eq 'y') { Restart-Computer }
    }
}

# =========================================================================== #
# GUI (WPF, retro)
# =========================================================================== #
function Start-Gui {
    Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase
    [xml]$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="OpenSpace Setup" Width="900" Height="660" MinWidth="820" MinHeight="600"
        Background="#0B0221" Foreground="#F3E9FF" FontFamily="Consolas" FontSize="16" WindowStartupLocation="CenterScreen">
  <Window.Resources>
    <Style TargetType="Button">
      <Setter Property="Background" Value="#FF3EC8"/><Setter Property="Foreground" Value="#000"/>
      <Setter Property="FontFamily" Value="Consolas"/><Setter Property="FontSize" Value="16"/><Setter Property="FontWeight" Value="Bold"/>
      <Setter Property="Padding" Value="18,8"/><Setter Property="Cursor" Value="Hand"/><Setter Property="BorderBrush" Value="#000"/><Setter Property="BorderThickness" Value="3"/>
      <Setter Property="Template"><Setter.Value>
        <ControlTemplate TargetType="Button">
          <Border x:Name="b" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" Padding="{TemplateBinding Padding}">
            <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
          </Border>
          <ControlTemplate.Triggers>
            <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="b" Property="Background" Value="#00F0FF"/></Trigger>
            <Trigger Property="IsEnabled" Value="False"><Setter TargetName="b" Property="Opacity" Value="0.35"/></Trigger>
          </ControlTemplate.Triggers>
        </ControlTemplate></Setter.Value></Setter>
    </Style>
    <Style x:Key="Ghost" TargetType="Button" BasedOn="{StaticResource {x:Type Button}}">
      <Setter Property="Background" Value="#160733"/><Setter Property="Foreground" Value="#F3E9FF"/>
    </Style>
    <Style TargetType="TextBox">
      <Setter Property="Background" Value="#160733"/><Setter Property="Foreground" Value="#F3E9FF"/><Setter Property="CaretBrush" Value="#FF3EC8"/>
      <Setter Property="BorderBrush" Value="#3A1F66"/><Setter Property="BorderThickness" Value="2"/><Setter Property="Padding" Value="6,4"/>
    </Style>
    <Style TargetType="PasswordBox"><Setter Property="Background" Value="#160733"/></Style>
    <Style TargetType="RadioButton"><Setter Property="Foreground" Value="#F3E9FF"/><Setter Property="Margin" Value="0,6"/></Style>
    <Style TargetType="CheckBox"><Setter Property="Foreground" Value="#F3E9FF"/><Setter Property="Margin" Value="0,6"/></Style>
    <Style x:Key="H" TargetType="TextBlock"><Setter Property="Foreground" Value="#00F0FF"/><Setter Property="FontSize" Value="30"/><Setter Property="FontWeight" Value="Bold"/><Setter Property="Margin" Value="0,4,0,14"/></Style>
    <Style x:Key="Dim" TargetType="TextBlock"><Setter Property="Foreground" Value="#8A7BB0"/><Setter Property="TextWrapping" Value="Wrap"/><Setter Property="FontSize" Value="14"/></Style>
  </Window.Resources>
  <DockPanel Margin="26,18,26,18">
    <StackPanel DockPanel.Dock="Top">
      <StackPanel Orientation="Horizontal">
        <TextBlock Text="&#x25CE; OPENSPACE" Foreground="#FF3EC8" FontSize="34" FontWeight="Bold"/>
        <TextBlock x:Name="Sub" Text="SETUP FOR WINDOWS" Foreground="#00F0FF" FontSize="18" Margin="16,14,0,0"/>
      </StackPanel>
      <StackPanel Margin="0,8,0,14">
        <Rectangle Height="2" Fill="#FF3EC8" Margin="0,0,0,2"/><Rectangle Height="2" Fill="#FF6C11" Margin="0,0,0,2"/>
        <Rectangle Height="2" Fill="#FFD319" Margin="0,0,0,2"/><Rectangle Height="2" Fill="#00F0FF"/>
      </StackPanel>
    </StackPanel>
    <DockPanel DockPanel.Dock="Bottom" Margin="0,14,0,0">
      <Button x:Name="BackBtn" Content="&#x25C0; BACK" Style="{StaticResource Ghost}" DockPanel.Dock="Left"/>
      <Button x:Name="NextBtn" Content="NEXT &#x25B6;" DockPanel.Dock="Right"/>
      <TextBlock x:Name="Err" Foreground="#FF5C7A" VerticalAlignment="Center" Margin="16,0" TextWrapping="Wrap"/>
    </DockPanel>
    <Grid>
      <!-- 0: welcome -->
      <StackPanel x:Name="P0">
        <TextBlock Style="{StaticResource H}" Text="WELCOME, ASTRONAUT."/>
        <TextBlock TextWrapping="Wrap">This puts OpenSpace next to Windows on this PC. Windows and your files stay where they are. When you restart, OpenSpace finishes installing itself. After that you choose Windows or OpenSpace every time you start the PC.</TextBlock>
        <Border BorderBrush="#FF3EC8" BorderThickness="2" Background="#160733" Margin="0,16" Padding="14,10">
          <TextBlock x:Name="Checks" FontSize="15" LineHeight="24"/>
        </Border>
        <TextBlock Foreground="#FFD319" TextWrapping="Wrap" FontSize="14">&#x26A0; Back up anything important first. Resizing partitions is never zero-risk.</TextBlock>
        <Button x:Name="UninstallBtn" Content="UNINSTALL OPENSPACE" Style="{StaticResource Ghost}" HorizontalAlignment="Left" Margin="0,16,0,0" Visibility="Collapsed"/>
      </StackPanel>
      <!-- 1: iso -->
      <StackPanel x:Name="P1" Visibility="Collapsed">
        <TextBlock Style="{StaticResource H}" Text="PICK THE OPENSPACE ISO"/>
        <TextBlock Style="{StaticResource Dim}" Text="The .iso file you built with ./build.sh (or downloaded). Nothing gets burned to a USB stick."/>
        <DockPanel Margin="0,14,0,0">
          <Button x:Name="BrowseBtn" Content="BROWSE" Style="{StaticResource Ghost}" DockPanel.Dock="Right" Margin="10,0,0,0"/>
          <TextBox x:Name="IsoBox"/>
        </DockPanel>
        <TextBlock x:Name="IsoInfo" Margin="0,14,0,0" TextWrapping="Wrap" FontSize="15"/>
      </StackPanel>
      <!-- 2: options -->
      <StackPanel x:Name="P2" Visibility="Collapsed">
        <TextBlock Style="{StaticResource H}" Text="SET UP YOUR SPACE"/>
        <TextBlock x:Name="SizeLbl" Text="Space for OpenSpace: 40 GB"/>
        <Slider x:Name="SizeSlider" Minimum="12" Maximum="200" Value="40" TickFrequency="1" IsSnapToTickEnabled="True" Margin="0,6,0,14"/>
        <Grid>
          <Grid.ColumnDefinitions><ColumnDefinition Width="170"/><ColumnDefinition/></Grid.ColumnDefinitions>
          <Grid.RowDefinitions><RowDefinition/><RowDefinition/><RowDefinition/></Grid.RowDefinitions>
          <TextBlock Text="Your name" VerticalAlignment="Center"/><TextBox x:Name="FullBox" Grid.Column="1" Margin="0,4"/>
          <TextBlock Grid.Row="1" Text="Username" VerticalAlignment="Center"/><TextBox x:Name="UserBox" Grid.Row="1" Grid.Column="1" Margin="0,4"/>
          <TextBlock Grid.Row="2" Text="Computer name" VerticalAlignment="Center"/><TextBox x:Name="HostBox" Grid.Row="2" Grid.Column="1" Margin="0,4" Text="openspace"/>
        </Grid>
        <TextBlock Style="{StaticResource Dim}" Margin="0,6,0,10" Text="You'll choose your password on the OpenSpace screen after restarting, so it's never stored on disk."/>
        <RadioButton x:Name="DefOS" GroupName="d" IsChecked="True" Content="Show the OpenSpace boot menu at startup (lists Windows too)  [recommended]"/>
        <RadioButton x:Name="DefWin" GroupName="d" Content="Keep starting Windows by default (pick OpenSpace with the boot-menu key, e.g. F12)"/>
        <CheckBox x:Name="BlBox" IsChecked="True" Visibility="Collapsed" Content="BitLocker is on: pause it for the next restarts (avoids a recovery-key prompt)"/>
      </StackPanel>
      <!-- 3: summary -->
      <StackPanel x:Name="P3" Visibility="Collapsed">
        <TextBlock Style="{StaticResource H}" Text="READY FOR LAUNCH"/>
        <TextBlock x:Name="Summary" TextWrapping="Wrap" LineHeight="26"/>
        <CheckBox x:Name="BackupBox" Margin="0,18,0,0" Content="I've backed up my important files"/>
      </StackPanel>
      <!-- 4: progress -->
      <DockPanel x:Name="P4" Visibility="Collapsed">
        <TextBlock x:Name="Status" DockPanel.Dock="Top" Style="{StaticResource H}" Text="LAUNCHING..." FontSize="22"/>
        <ProgressBar x:Name="Bar" DockPanel.Dock="Top" Height="22" Foreground="#FF3EC8" Background="#160733" BorderBrush="#000" BorderThickness="2" Margin="0,0,0,12"/>
        <TextBox x:Name="LogBox" IsReadOnly="True" Background="#05010F" Foreground="#7DFF9A" FontSize="13" VerticalScrollBarVisibility="Auto" TextWrapping="Wrap"/>
      </DockPanel>
      <!-- 5: done -->
      <StackPanel x:Name="P5" Visibility="Collapsed">
        <TextBlock x:Name="DoneTitle" Style="{StaticResource H}" Text="ALL SET &#x2605;" Foreground="#FF3EC8"/>
        <TextBlock x:Name="DoneText" TextWrapping="Wrap" LineHeight="24"/>
        <StackPanel Orientation="Horizontal" Margin="0,22,0,0">
          <Button x:Name="RestartBtn" Content="RESTART NOW"/>
          <Button x:Name="CloseBtn" Content="LATER" Style="{StaticResource Ghost}" Margin="12,0,0,0"/>
        </StackPanel>
      </StackPanel>
    </Grid>
  </DockPanel>
</Window>
'@
    $win = [Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader $xaml))
    $ui = @{}
    $xaml.SelectNodes('//*[@*[local-name()="Name"]]') | ForEach-Object { $n = $_.Attributes['x:Name'].Value; $ui[$n] = $win.FindName($n) }
    if ($DryRun) { $ui.Sub.Text = 'SETUP FOR WINDOWS  [DRY RUN]' }

    $state = @{ Page = 0; Report = $null; IsoInfo = $null; Mode = 'install' }
    $pages = 'P0', 'P1', 'P2', 'P3', 'P4', 'P5'

    $show = {
        param([int]$i)
        $state.Page = $i
        for ($k = 0; $k -lt $pages.Count; $k++) { $ui[$pages[$k]].Visibility = $(if ($k -eq $i) { 'Visible' } else { 'Collapsed' }) }
        $ui.Err.Text = ''
        $ui.BackBtn.IsEnabled = ($i -gt 0 -and $i -lt 4)
        $ui.NextBtn.Visibility = $(if ($i -ge 4) { 'Collapsed' } else { 'Visible' })
        $ui.NextBtn.Content = $(if ($i -eq 3) { 'SHRINK + INSTALL ' + [char]0x25B6 } else { 'NEXT ' + [char]0x25B6 })
    }

    # page 0: system checks
    $rep = Get-SystemReport
    $state.Report = $rep
    $yes = [char]0x2713; $no = [char]0x2717
    $lines = @(
        ("Firmware     {0}" -f $(if ($rep.Uefi) { "UEFI $yes" } else { "legacy BIOS $no" })),
        ("Secure Boot  {0}" -f $(if ($rep.SecureBoot -eq $true) { "ON $no  (turn it off in UEFI settings)" } elseif ($rep.SecureBoot -eq $false) { "off $yes" } else { 'unknown' })),
        ("BitLocker    {0}" -f $(if ($rep.BitLocker) { 'on (will be paused for the install restarts)' } else { "off $yes" })),
        ("Disk         {0}" -f $(if ($rep.PartitionStyle) { "$($rep.PartitionStyle) " + $(if ($rep.PartitionStyle -eq 'GPT') { $yes } else { $no }) } else { '?' })),
        ("Free to use  about {0} GB from {1}" -f [math]::Max(0, $rep.CanGiveGB), $env:SystemDrive)
    )
    $ui.Checks.Text = ($lines -join "`n")
    if ($rep.Existing) { $ui.UninstallBtn.Visibility = 'Visible' }
    if ($rep.BitLocker) { $ui.BlBox.Visibility = 'Visible' }
    $ui.SizeSlider.Maximum = [math]::Max(12, [math]::Min(500, $rep.CanGiveGB - 3))
    $ui.SizeSlider.Value = [math]::Min(40, $ui.SizeSlider.Maximum)
    $ui.SizeLbl.Text = "Space for OpenSpace: $([int]$ui.SizeSlider.Value) GB"
    $ui.SizeSlider.Add_ValueChanged({ $ui.SizeLbl.Text = "Space for OpenSpace: $([int]$ui.SizeSlider.Value) GB" })

    $ui.BrowseBtn.Add_Click({
        $d = New-Object Microsoft.Win32.OpenFileDialog
        $d.Filter = 'ISO images (*.iso)|*.iso|All files|*.*'
        if ($d.ShowDialog()) { $ui.IsoBox.Text = $d.FileName }
    })
    $ui.FullBox.Add_LostFocus({
        if (-not $ui.UserBox.Text -and $ui.FullBox.Text) { $ui.UserBox.Text = (($ui.FullBox.Text -split ' ')[0].ToLower() -replace '[^a-z0-9]', '') }
    })

    $validate = {
        switch ($state.Page) {
            0 {
                $b = @($state.Report.Problems | Where-Object { -not $DryRun -or $_ -notmatch 'administrator|already ran' })
                if ($b.Count) { return $b[0] }
            }
            1 {
                if (-not $ui.IsoBox.Text -or -not (Test-Path -LiteralPath $ui.IsoBox.Text)) { return 'Choose the OpenSpace .iso file.' }
                try {
                    $win.Cursor = 'Wait'
                    $info = Get-IsoInfo $ui.IsoBox.Text
                    Dismount-DiskImage -ImagePath (Resolve-Path -LiteralPath $ui.IsoBox.Text).Path | Out-Null
                } catch { return $_.Exception.Message } finally { $win.Cursor = $null }
                if ($info.Problems.Count) { $ui.IsoInfo.Text = ''; return $info.Problems[0] }
                $state.IsoInfo = $info
                $ui.IsoInfo.Text = ("OpenSpace live system found: {0:N1} GB  ({1}, {2})" -f ($info.LiveBytes / 1GB), $info.Kernel, $info.Initrd)
            }
            2 {
                if (-not (Test-Username $ui.UserBox.Text)) { return 'Username: lowercase letters, digits, - and _ (not root/space).' }
                if (-not (Test-Hostname $ui.HostBox.Text)) { return 'Computer name: letters, digits and - only.' }
                $plan = Get-InstallPlan $state.IsoInfo.LiveBytes ([int]$ui.SizeSlider.Value) $state.Report.CSize $state.Report.CMin
                if (-not $plan.Ok -and -not $DryRun) { return "Pick a size between $Script:MinRootGB and $($plan.MaxRootGB) GB." }
                $state.Plan = $plan
                $ui.Summary.Text = (@(
                    ("- Shrink {0} by {1:N0} GB (your files stay put)" -f $env:SystemDrive, ($plan.TotalBytes / 1GB)),
                    ("- Create a {0:N0} GB partition for OpenSpace and a {1:N0} GB setup partition" -f ($plan.RootBytes / 1GB), ($plan.StagingBytes / 1GB)),
                    ("- Add a one-time 'OpenSpace Setup' boot entry (Windows stays untouched)"),
                    ("- User '{0}' on computer '{1}'" -f $ui.UserBox.Text, $ui.HostBox.Text),
                    $(if ($ui.DefOS.IsChecked) { '- Afterwards: boot menu at startup lists OpenSpace + Windows' } else { '- Afterwards: Windows keeps starting by default' })
                ) -join "`n")
            }
            3 { if (-not $ui.BackupBox.IsChecked) { return 'Tick the backup box to continue.' } }
        }
        return $null
    }

    $sync = [hashtable]::Synchronized(@{ Log = New-Object System.Collections.Concurrent.ConcurrentQueue[string]; Percent = 0; Status = ''; Done = $false; Ok = $false; Error = '' })
    $startWorker = {
        param([string]$Command, $Opts)
        & $show 4
        $rs = [runspacefactory]::CreateRunspace()
        $rs.ApartmentState = 'STA'; $rs.Open()
        $rs.SessionStateProxy.SetVariable('Sync', $sync)
        $rs.SessionStateProxy.SetVariable('Opts', $Opts)
        $rs.SessionStateProxy.SetVariable('DryRunFlag', [bool]$DryRun)
        $ps = [powershell]::Create(); $ps.Runspace = $rs
        $script = $Core.ToString() + @"

`$Script:Sync = `$Sync
`$Script:DryRunMode = `$DryRunFlag
try { $Command; `$Sync.Ok = `$true } catch { `$Sync.Error = `$_.Exception.Message } finally { `$Sync.Done = `$true }
"@
        [void]$ps.AddScript($script)
        [void]$ps.BeginInvoke()
        $timer = New-Object Windows.Threading.DispatcherTimer
        $timer.Interval = [TimeSpan]::FromMilliseconds(120)
        $timer.Add_Tick({
            $m = $null
            while ($sync.Log.TryDequeue([ref]$m)) { $ui.LogBox.AppendText($m + "`n") }
            $ui.LogBox.ScrollToEnd()
            $ui.Bar.Value = $sync.Percent
            if ($sync.Status) { $ui.Status.Text = $sync.Status.ToUpper() }
            if ($sync.Done) {
                $this.Stop()
                if ($sync.Ok) {
                    if ($state.Mode -eq 'uninstall') {
                        $ui.DoneTitle.Text = 'OPENSPACE REMOVED'
                        $ui.DoneText.Text = "The OpenSpace partitions and boot entries are gone and the space went back to $($env:SystemDrive)."
                        $ui.RestartBtn.Visibility = 'Collapsed'; $ui.CloseBtn.Content = 'CLOSE'
                    } elseif ($DryRun) {
                        $ui.DoneTitle.Text = 'DRY RUN COMPLETE'
                        $ui.DoneText.Text = 'Nothing was changed. Scroll back through the log to see every step that would run.'
                        $ui.RestartBtn.Visibility = 'Collapsed'
                    } else {
                        $ui.DoneText.Text = "Restart your PC. OpenSpace starts by itself (just this once) and finishes installing:`n`n" +
                            "  1. Choose a password when asked.`n  2. Wait a few minutes while it installs.`n  3. It restarts into OpenSpace.`n`n" +
                            "From then on you pick OpenSpace or Windows at startup. To remove it later, run this setup again and pick Uninstall."
                    }
                    & $show 5
                } else {
                    $ui.Status.Text = 'SOMETHING WENT WRONG'
                    $ui.Status.Foreground = '#FF5C7A'
                    $ui.LogBox.AppendText("`nERROR: $($sync.Error)`n")
                    $ui.LogBox.ScrollToEnd()
                }
            }
        })
        $timer.Start()
    }

    $ui.NextBtn.Add_Click({
        $e = & $validate
        if ($e) { $ui.Err.Text = $e; return }
        if ($state.Page -eq 3) {
            $state.Mode = 'install'
            $opts = [pscustomobject]@{
                Iso = $ui.IsoBox.Text; SizeGB = [int]$ui.SizeSlider.Value; User = $ui.UserBox.Text; FullName = $ui.FullBox.Text
                Hostname = $ui.HostBox.Text; KeepWindowsDefault = [bool]$ui.DefWin.IsChecked
                SuspendBitLocker = ($state.Report.BitLocker -and [bool]$ui.BlBox.IsChecked)
            }
            & $startWorker 'Install-OpenSpace $Opts | Out-Null' $opts
            return
        }
        & $show ($state.Page + 1)
    })
    $ui.BackBtn.Add_Click({ & $show ($state.Page - 1) })
    $ui.UninstallBtn.Add_Click({
        $r = [Windows.MessageBox]::Show('Remove OpenSpace from this PC? Its partitions (and everything saved in OpenSpace) will be deleted.', 'Uninstall OpenSpace', 'YesNo', 'Warning')
        if ($r -eq 'Yes') { $state.Mode = 'uninstall'; & $startWorker 'Uninstall-OpenSpace' $null }
    })
    $ui.RestartBtn.Add_Click({ Restart-Computer -Force })
    $ui.CloseBtn.Add_Click({ $win.Close() })

    & $show 0
    [void]$win.ShowDialog()
}

if ($NoGui -or $Uninstall) { Start-Cli } else { Start-Gui }

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("Register", "Unregister")]
    [string]$Action,

    [switch]$AllUsers
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$PackageName = "org.getmaestral.maestral.fileactions"

function Remove-CurrentUserPackage {
    $packages = @(Get-AppxPackage -Name $PackageName)
    foreach ($package in $packages) {
        Remove-AppxPackage -Package $package.PackageFullName
    }
}

function Remove-AllUsersPackage {
    $provisionedPackages = @(
        Get-AppxProvisionedPackage -Online |
            Where-Object { $_.DisplayName -eq $PackageName }
    )
    foreach ($package in $provisionedPackages) {
        Remove-AppxProvisionedPackage -Online -PackageName $package.PackageName | Out-Null
    }

    $packages = @(Get-AppxPackage -AllUsers -Name $PackageName)
    foreach ($package in $packages) {
        Remove-AppxPackage -Package $package.PackageFullName -AllUsers
    }
}

if ($AllUsers) {
    Remove-AllUsersPackage
} else {
    Remove-CurrentUserPackage
}

if ($Action -eq "Unregister") {
    exit 0
}

$ExternalLocation = Split-Path -Parent $PSCommandPath
$PackagePath = Join-Path $ExternalLocation "MaestralFileActions.msix"
$RequiredFiles = @(
    "maestral.exe",
    "MaestralExplorerCommand.dll",
    "maestral-file-action.exe",
    "MaestralFileActions.msix",
    "Assets\StoreLogo.png",
    "Assets\Square44x44Logo.png",
    "Assets\Square150x150Logo.png"
)
foreach ($RelativePath in $RequiredFiles) {
    $Path = Join-Path $ExternalLocation $RelativePath
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "The Explorer package file is missing: $Path"
    }
}

if ($AllUsers) {
    Add-AppxPackage -Stage -Path $PackagePath -ExternalLocation $ExternalLocation
    Add-AppxProvisionedPackage -Online -PackagePath $PackagePath | Out-Null
    $Provisioned = @(
        Get-AppxProvisionedPackage -Online |
            Where-Object { $_.DisplayName -eq $PackageName }
    )
    if ($Provisioned.Count -ne 1) {
        throw "The Explorer package was not provisioned."
    }
} else {
    Add-AppxPackage `
        -Path $PackagePath `
        -ExternalLocation $ExternalLocation `
        -ForceApplicationShutdown
    $Registered = @(Get-AppxPackage -Name $PackageName)
    if ($Registered.Count -ne 1 -or $Registered[0].Status -ne "Ok") {
        throw "The Explorer package registration is not healthy."
    }
}

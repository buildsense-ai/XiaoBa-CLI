[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$RegionID,
    [Parameter(Mandatory)][string]$BaseImageID,
    [switch]$BaseImageHardened,
    [ValidateRange(1, 300)][int]$ApiTimeoutSeconds = 90
)

$ErrorActionPreference = "Stop"
# Never forward CLI output or provider messages: they may contain request details.
try {
    $raw = & timeout --signal=TERM --kill-after=15s "${ApiTimeoutSeconds}s" `
        ctyun-cli ims GetImageDetail --regionID $RegionID --imageID $BaseImageID `
        --errorFree false --output json 2>$null
    if ($LASTEXITCODE -ne 0) { throw "CLI failure" }
    $response = ConvertFrom-Json -InputObject ($raw -join "`n") -AsHashtable -NoEnumerate
} catch {
    throw "Base image preflight: ims GetImageDetail failed. Check CLI connectivity and permissions."
}

if ($response -isnot [System.Collections.IDictionary] -or "800" -ne $response['statusCode']) {
    if ($response -is [System.Collections.IDictionary] -and "Image.ImageCheck.NotFound" -ceq $response['errorCode']) {
        throw "Base image preflight: Image.ImageCheck.NotFound. Verify CTYUN_WORKER_BASE_IMAGE_ID in the selected profile's region."
    }
    throw "Base image preflight: ims GetImageDetail rejected the request. Check region and permissions."
}
if ($response['returnObj'] -isnot [System.Collections.IDictionary] -or
    $response['returnObj']['images'] -isnot [array] -or $response['returnObj']['images'].Count -ne 1) {
    throw "Base image preflight: expected exactly one image in the selected region. Check CTYUN_WORKER_BASE_IMAGE_ID."
}
$image = $response['returnObj']['images'][0]
if ($image -isnot [System.Collections.IDictionary] -or $BaseImageID -cne $image['imageID'] -or
    ($image.Contains('regionID') -and $RegionID -cne $image['regionID']) -or "active" -ne $image['imageStatus']) {
    throw "Base image preflight: the configured image must match the requested ID and region and be active."
}
# A previously hardened worker can be private. Its in-guest hardening gates still apply.
if (-not $BaseImageHardened -and (
    "public" -ne $image['imageVisibility'] -or "1" -ne $image['imageVisibilityCode'] -or
    "Ubuntu" -ne $image['osDistro'] -or "24.04" -ne $image['osVersion'] -or
    "x86_64" -ne $image['architecture'] -or "bios" -ne $image['bootMode']
)) {
    throw "Base image preflight: expected a public Ubuntu 24.04 x86_64 BIOS image for a stock bake."
}

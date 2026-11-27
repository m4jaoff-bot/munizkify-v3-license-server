$ErrorActionPreference = 'Stop'
if (-not $env:MK_LICENSE_SECRET -or -not $env:MK_ADMIN_TOKEN) {
    throw 'Defina MK_LICENSE_SECRET e MK_ADMIN_TOKEN no ambiente antes de iniciar o backend.'
}
$env:HOST = if ($env:HOST) { $env:HOST } else { '127.0.0.1' }
$env:PORT = if ($env:PORT) { $env:PORT } else { '3000' }
$env:MK_DATA_FILE = if ($env:MK_DATA_FILE) { $env:MK_DATA_FILE } else { Join-Path $PSScriptRoot 'license-data.json' }
& node "$PSScriptRoot/server.mjs"

# Levanta el tunel publico hacia Jellyfin y publica su URL para Vercel.
#
# Uso normal: doble clic en  start-pyflix-tunnel.bat
# Uso manual: powershell -ExecutionPolicy Bypass -File .\start-pyflix-tunnel.ps1
#
# La URL de trycloudflare.com es temporal: cambia cada vez que se reinicia el
# tunel. Este script la detecta, comprueba que responde, la guarda en
# src/config/tunnel.json, hace commit y push. Vercel despliega solo desde
# GitHub y la app lee esa URL; no hace falta el CLI de Vercel ni iniciar sesion.
#
# Orden seguro: el tunel anterior NO se cierra hasta que el nuevo esta
# funcionando y desplegado. Asi, si algo falla a mitad, la web sigue en pie.

$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$cloudflared = 'C:\Program Files (x86)\cloudflared\cloudflared.exe'
# Un log por arranque: el tunel anterior sigue vivo y mantiene abierto el suyo.
$log = Join-Path $env:TEMP ("pyflix-quicktunnel-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + ".log")
$sitio = 'https://pyflix-three.vercel.app'

function Escribir($texto, $color = 'White') { Write-Host $texto -ForegroundColor $color }

# Ejecuta un comando de consola y devuelve su salida.
# Se usa "cmd /c ... 2>&1" a proposito: git escribe avisos en stderr y, con
# ErrorActionPreference = Stop, PowerShell lo tomaria como error fatal.
function Ejecutar($comando, $descripcion) {
    $salida = cmd /c "$comando 2>&1"
    if ($LASTEXITCODE -ne 0) {
        throw "$descripcion (codigo $LASTEXITCODE).`n$($salida -join "`n")"
    }
    return $salida
}

if (-not (Test-Path $cloudflared)) { throw "No se encontro cloudflared en $cloudflared" }

# 1. Jellyfin local debe estar vivo
try {
    Invoke-RestMethod -Uri 'http://127.0.0.1:8096/System/Info/Public' -TimeoutSec 10 | Out-Null
    Escribir "[1/5] Jellyfin local OK  (http://127.0.0.1:8096)" Green
} catch {
    throw "Jellyfin no responde en http://127.0.0.1:8096. Abre Jellyfin (o arranca el servicio JellyfinServer) y vuelve a intentarlo."
}

# 2. Anotar los tuneles que ya estaban (se cerraran al final, no ahora)
$anteriores = @(
    Get-Process cloudflared -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $cloudflared } |
        Select-Object -ExpandProperty Id
)
Escribir "[2/5] Tuneles anteriores activos: $($anteriores.Count) (se cerraran al final)" Green

# 3. Arrancar el tunel nuevo y leer su URL
#    Limpieza de logs viejos (si alguno esta abierto, se ignora).
Get-ChildItem $env:TEMP -Filter 'pyflix-quicktunnel-*.log*' -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-2) } |
    Remove-Item -Force -ErrorAction SilentlyContinue
Start-Process -FilePath $cloudflared `
    -ArgumentList 'tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:8096' `
    -RedirectStandardError $log -RedirectStandardOutput "$log.out" -WindowStyle Hidden

$url = $null
for ($i = 0; $i -lt 30 -and -not $url; $i++) {
    Start-Sleep -Seconds 2
    $match = Select-String -Path $log, "$log.out" -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($match) { $url = [regex]::Match($match.Line, 'https://[a-z0-9-]+\.trycloudflare\.com').Value }
}
if (-not $url) { throw "No se pudo obtener la URL del tunel. Revisa el log: $log" }
$url | Set-Content (Join-Path $projectDir 'tunnel-url.txt') -NoNewline
Escribir "[3/5] Tunel nuevo: $url" Green

# 4. Comprobar que responde ANTES de publicar nada.
#    El DNS de un tunel recien creado tarda unos segundos: se reintenta hasta 90 s.
$code = ''
for ($j = 0; $j -lt 30 -and $code -ne '200'; $j++) {
    if ($j -gt 0) { Start-Sleep -Seconds 3 }
    $code = (curl.exe -s -o NUL -w "%{http_code}" --max-time 20 "$url/System/Info/Public")
}
if ($code -ne '200') {
    throw "El tunel nuevo no responde (HTTP $code). No se publica nada y el tunel anterior sigue vivo."
}
Escribir "[4/5] El tunel responde HTTP 200" Green

# 5. Guardar la URL en el repositorio y publicarla.
#    Vercel despliega solo al recibir el push; la app lee src/config/tunnel.json.
$hostTunel = ([uri]$url).Host
$jsonPath = Join-Path $projectDir 'src\config\tunnel.json'
$contenido = "{`n  `"url`": `"$url`"`n}`n"
[System.IO.File]::WriteAllText($jsonPath, $contenido, (New-Object System.Text.UTF8Encoding($false)))

Push-Location $projectDir
try {
    Escribir "[5/5] Publicando la URL en GitHub para que Vercel despliegue..." Yellow
    cmd /c "git add src/config/tunnel.json && git diff --cached --quiet" | Out-Null
    $estado = $LASTEXITCODE
    if ($estado -eq 1) {
        Ejecutar "git commit -m `"chore(tunnel): actualizar URL del tunel ($hostTunel)`"" "No se pudo hacer el commit" | Out-Null
        Ejecutar "git push origin main" "No se pudo subir el commit a GitHub" | Out-Null
        Escribir "  Push hecho: Vercel desplegara en ~1 minuto." Green
    } elseif ($estado -eq 0) {
        Escribir "  La URL ya estaba publicada; no hay commit nuevo." Yellow
    } else {
        throw "git fallo al preparar el commit (codigo $estado)"
    }
} finally {
    Pop-Location
}

Escribir "Esperando a que produccion use el tunel nuevo (suele tardar 1-2 minutos)..." Yellow
$respuesta = $null
for ($i = 0; $i -lt 36; $i++) {
    Start-Sleep -Seconds 10
    try {
        $r = Invoke-WebRequest -Uri "$sitio/api/jellyfin/sync" -TimeoutSec 60 -UseBasicParsing
        if ($r.StatusCode -eq 200) {
            $datos = $r.Content | ConvertFrom-Json
            if ($datos.success -and $datos.server -eq $hostTunel) {
                $respuesta = $r.Content
                break
            }
        }
    } catch {
        # 502 mientras Vercel termina de desplegar: se reintenta
    }
}
if (-not $respuesta) {
    throw "El push se hizo, pero produccion no ha cambiado al tunel nuevo en 6 minutos. El tunel anterior sigue vivo: revisa vercel.com"
}

# 6. Ya no hace falta el tunel viejo
foreach ($id in $anteriores) {
    Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
}

Escribir "" White
Escribir "LISTO. PyFlix: $sitio" Green
Escribir "Catalogo: $respuesta" Green
Escribir "Tunel: $url" Green
exit 0

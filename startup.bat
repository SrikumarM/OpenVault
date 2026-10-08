@echo off
rem Starts the whole stack locally without app containers:
rem   PostgreSQL + Redis in Docker, API and web UI as local Node processes.
rem Usage: startup.bat          (first run installs and builds; later runs are quick)
rem        startup.bat stop     (stops the API and web windows; leaves Docker running)
setlocal
cd /d "%~dp0"
set "PNPM=corepack pnpm"

if /i "%~1"=="stop" goto stop

echo [1/5] Starting PostgreSQL and Redis (Docker)...
docker network inspect pm-net >nul 2>&1 || docker network create pm-net >nul
if not exist "deploy\.env" (
  echo ERROR: deploy\.env is missing. Copy deploy\.env.example to deploy\.env and fill in the passwords.
  exit /b 1
)
pushd deploy
docker compose -f docker-compose.db.yml -f docker-compose.db.dev.yml up -d
if errorlevel 1 ( popd & echo ERROR: Docker failed. Is Docker Desktop running? & exit /b 1 )
popd

if not exist "apps\api\.env" (
  echo ERROR: apps\api\.env is missing. Copy apps\api\.env.example to apps\api\.env and set DATABASE_URL, REDIS_URL and AUDIT_HMAC_KEY.
  exit /b 1
)

echo [2/5] Installing dependencies...
call %PNPM% install --frozen-lockfile
if errorlevel 1 exit /b 1

echo [3/5] Building shared packages...
call %PNPM% --filter @pm/shared-types build
call %PNPM% --filter @pm/validation build
call %PNPM% --filter @pm/authorization build
call %PNPM% --filter @pm/crypto build
if errorlevel 1 exit /b 1

echo [4/5] Preparing the database...
pushd apps\api
call %PNPM% exec prisma generate
call %PNPM% exec prisma migrate deploy
if errorlevel 1 ( popd & echo ERROR: database migration failed & exit /b 1 )
popd

echo [5/5] Starting API (http://localhost:4000) and web UI (http://localhost:3000)...
start "pm-api" /D "%~dp0apps\api" cmd /k "corepack pnpm run dev"
start "pm-web" /D "%~dp0apps\web" cmd /k "corepack pnpm exec next dev -p 3000"

echo.
echo Open http://localhost:3000  (first run shows the setup page)
echo Close the "pm-api" and "pm-web" windows, or run "startup.bat stop", to stop them.
exit /b 0

:stop
for %%P in (3000 4000) do (
  for /f "tokens=5" %%I in ('netstat -ano ^| findstr /r /c:":%%P .*LISTENING"') do taskkill /PID %%I /T /F >nul 2>&1
)
echo API and web stopped. PostgreSQL and Redis are still running in Docker.
exit /b 0

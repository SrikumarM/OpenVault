@echo off
rem Starts the whole stack locally without app containers:
rem   PostgreSQL + Redis in Docker, API and web UI as local Node processes.
rem Usage: startup.bat          (first run installs and builds; later runs are quick)
rem        startup.bat stop     (stops the API and web windows; leaves Docker running)
rem
rem Ports can be changed when the defaults are taken by something else. Set them before running, e.g.
rem   set PM_DB_PORT=5433
rem   set PM_WEB_PORT=3001
rem   startup.bat
rem   PM_DB_PORT     PostgreSQL on this machine   (default 5432)
rem   PM_REDIS_PORT  Redis on this machine        (default 6379)
rem   PM_API_PORT    API                          (default 4000)
rem   PM_WEB_PORT    web UI                       (default 3000)
rem The values in apps\api\.env are adjusted for this run only; the file is not changed.
setlocal
cd /d "%~dp0"
set "PNPM=corepack pnpm"
if not defined PM_DB_PORT set "PM_DB_PORT=5432"
if not defined PM_REDIS_PORT set "PM_REDIS_PORT=6379"
if not defined PM_API_PORT set "PM_API_PORT=4000"
if not defined PM_WEB_PORT set "PM_WEB_PORT=3000"

if /i "%~1"=="stop" goto stop

echo [1/5] Starting PostgreSQL (port %PM_DB_PORT%) and Redis (port %PM_REDIS_PORT%) in Docker...
docker network inspect pm-net >nul 2>&1 || docker network create pm-net >nul
if not exist "deploy\.env" (
  echo ERROR: deploy\.env is missing. Copy deploy\.env.example to deploy\.env and fill in the passwords.
  exit /b 1
)
pushd deploy
docker compose -f docker-compose.db.yml -f docker-compose.db.dev.yml up -d
if errorlevel 1 ( popd & echo ERROR: Docker failed. Is Docker Desktop running, and are ports %PM_DB_PORT% and %PM_REDIS_PORT% free? & exit /b 1 )
popd

if not exist "apps\api\.env" (
  echo ERROR: apps\api\.env is missing. Copy apps\api\.env.example to apps\api\.env and set DATABASE_URL, REDIS_URL and AUDIT_HMAC_KEY.
  exit /b 1
)

rem Point the API at the chosen ports. Variables set here win over apps\api\.env (node --env-file does not override them).
for /f "usebackq tokens=1,* delims==" %%A in ("apps\api\.env") do (
  if "%%A"=="DATABASE_URL" set "DB_URL=%%B"
  if "%%A"=="REDIS_URL" set "RD_URL=%%B"
)
if not "%PM_DB_PORT%"=="5432" if defined DB_URL call set "DATABASE_URL=%%DB_URL:localhost:5432=localhost:%PM_DB_PORT%%%"
if not "%PM_REDIS_PORT%"=="6379" if defined RD_URL call set "REDIS_URL=%%RD_URL:localhost:6379=localhost:%PM_REDIS_PORT%%%"
set "PORT=%PM_API_PORT%"
set "WEB_ORIGIN=http://localhost:%PM_WEB_PORT%"
set "API_ORIGIN=http://localhost:%PM_API_PORT%"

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

echo [5/5] Starting API (http://localhost:%PM_API_PORT%) and web UI (http://localhost:%PM_WEB_PORT%)...
start "pm-api" /D "%~dp0apps\api" cmd /k "corepack pnpm run dev"
start "pm-web" /D "%~dp0apps\web" cmd /k "corepack pnpm exec next dev -p %PM_WEB_PORT%"

echo.
echo Open http://localhost:%PM_WEB_PORT%  (first run shows the setup page)
echo Close the "pm-api" and "pm-web" windows, or run "startup.bat stop" (with the same port settings), to stop them.
exit /b 0

:stop
rem Only Node processes are stopped, so another program that happens to use the same port is left alone.
for %%P in (%PM_WEB_PORT% %PM_API_PORT%) do (
  for /f "tokens=5" %%I in ('netstat -ano ^| findstr /r /c:":%%P .*LISTENING"') do (
    tasklist /fi "PID eq %%I" /nh 2>nul | findstr /i "node.exe" >nul && taskkill /PID %%I /T /F >nul 2>&1
  )
)
echo API and web stopped. PostgreSQL and Redis are still running in Docker.
exit /b 0

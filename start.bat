@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0" || exit /b 1
set "PYTHONUTF8=1"
py -3.12 -c "import sys" >nul 2>&1
if not errorlevel 1 (
    py -3.12 start.py %*
    goto done
)
py -3 -c "import sys; sys.exit(sys.version_info < (3, 11))" >nul 2>&1
if not errorlevel 1 (
    py -3 start.py %*
    goto done
)
python -c "import sys; sys.exit(sys.version_info < (3, 11))" >nul 2>&1
if errorlevel 1 (
    echo Please install Python 3.12 from https://www.python.org/downloads/ and enable Add Python to PATH.
    popd
    pause
    exit /b 1
)
python start.py %*
:done
set "result=%errorlevel%"
popd
if not "%result%"=="0" pause
exit /b %result%

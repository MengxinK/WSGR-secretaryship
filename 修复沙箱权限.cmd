@echo off
cd /d "%~dp0"
echo.
echo Fixing permissions of THIS folder for the Electron sandbox ...
echo Folder: %CD%
echo.
echo [1/2] Resetting ACL (removes orphaned/zombie SIDs) ...
icacls "." /reset
echo.
echo [2/2] Restoring Medium integrity level (removes the Low label) ...
icacls "." /setintegritylevel (OI)(CI)M
echo.
echo ================================================================
echo Done. Check the lines above show "Successfully processed 1 files".
echo Then restart the desktop pet and test the tray icon.
echo (If "Access is denied", run this file as administrator.)
echo ================================================================
echo.
pause

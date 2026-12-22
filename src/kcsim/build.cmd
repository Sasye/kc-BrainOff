@echo off
rem ============================================================================================
rem kcsim release build (kcsim-dist). Works on a local machine and on GitHub Actions windows-latest.
rem   Products (the only two files that ship):
rem     out\kcsim.node            N-API native module (CPU backend + OpenCL / CUDA host side)
rem     out\kcsim_kernel.fatbin   CUDA precompiled image: sm_75 / sm_86 / sm_89 / sm_120 + compute_75 PTX
rem   Intermediates: out\build\ (node_api.lib, *.obj, kcsim.lib / kcsim.exp, build_info.txt) - not shipped.
rem   Usage: build.cmd [path\to\nvcc.exe]
rem     nvcc lookup order: argument > %KCSIM_NVCC% > %CUDA_PATH%\bin\nvcc.exe > nvcc on PATH.
rem     No nvcc = error exit (non-zero). CUDA is never skipped: the release package must carry the fatbin.
rem     MSVC is located with vswhere (newest Visual Studio / Build Tools that has the C++ x64 toolset),
rem     unless an x64 developer environment is already loaded (VSCMD_ARG_TGT_ARCH=x64).
rem   Compiler flags are the same as the dev tree's build_kcsim.cmd.
rem   This file is ASCII-only with CRLF line endings on purpose (cmd parses batch files in the console code page).
rem ============================================================================================
setlocal EnableExtensions
set "KC=%~dp0"
pushd "%KC%" || exit /b 1

rem ---- nvcc ----
set "NVCC="
if not "%~1"=="" set "NVCC=%~1"
if not defined NVCC if defined KCSIM_NVCC set "NVCC=%KCSIM_NVCC%"
if not defined NVCC if defined CUDA_PATH if exist "%CUDA_PATH%\bin\nvcc.exe" set "NVCC=%CUDA_PATH%\bin\nvcc.exe"
if not defined NVCC for /f "delims=" %%i in ('where nvcc 2^>nul') do if not defined NVCC set "NVCC=%%i"
if not defined NVCC ( echo [kcsim] ERROR: nvcc not found - pass it as an argument, or set KCSIM_NVCC / CUDA_PATH, or put nvcc on PATH. The CUDA image is required. & goto :fail )
if not exist "%NVCC%" ( echo [kcsim] ERROR: nvcc does not exist: %NVCC% & goto :fail )
echo [kcsim] nvcc: %NVCC%
rem nvcc --threads: compile the gencode targets in parallel (generated code is identical; only wall time changes). Default 0 = as many as needed. Override with KCSIM_NVCC_THREADS (1 = serial).
set "NVCC_THREADS=0"
if defined KCSIM_NVCC_THREADS set "NVCC_THREADS=%KCSIM_NVCC_THREADS%"

rem ---- MSVC (vswhere) ----
set "VSDIR=(already loaded)"
if /i "%VSCMD_ARG_TGT_ARCH%"=="x64" goto :have_msvc
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" for /f "delims=" %%i in ('where vswhere 2^>nul') do set "VSWHERE=%%i"
if not exist "%VSWHERE%" ( echo [kcsim] ERROR: vswhere.exe not found - install Visual Studio or Build Tools with the C++ toolset & goto :fail )
set "VSDIR="
for /f "usebackq tokens=*" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSDIR=%%i"
if not defined VSDIR ( echo [kcsim] ERROR: no Visual Studio with the C++ x64 toolset - vswhere -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 found nothing & goto :fail )
echo [kcsim] Visual Studio: %VSDIR%
rem vcvars64.bat itself calls vswhere by name: put the Installer directory on PATH (as the dev tree env.cmd does)
set "PATH=%PATH%;%ProgramFiles(x86)%\Microsoft Visual Studio\Installer"
call "%VSDIR%\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 ( echo [kcsim] ERROR: vcvars64.bat failed & goto :fail )
:have_msvc
where cl >nul 2>nul || ( echo [kcsim] ERROR: cl.exe not found after vcvars64 & goto :fail )
cd /d "%KC%"

if not exist out mkdir out
if not exist out\build mkdir out\build
if exist out\kcsim.node del /q out\kcsim.node || goto :fail
if exist out\kcsim_kernel.fatbin del /q out\kcsim_kernel.fatbin || goto :fail

rem ---- toolchain versions (out\build\build_info.txt, also printed) ----
> out\build\build_info.txt echo kcsim build %DATE% %TIME%
>> out\build\build_info.txt echo MSVC %VCToolsVersion% (%VSDIR%)
for /f "delims=" %%v in ('call "%NVCC%" --version ^| findstr /i /c:"release"') do >> out\build\build_info.txt echo nvcc: %%v
for /f "delims=" %%v in ('node -v 2^>nul') do >> out\build\build_info.txt echo node %%v
type out\build\build_info.txt

set CLFLAGS=/nologo /utf-8 /std:c++17 /O2 /arch:AVX2 /fp:precise /EHsc /MT /W3

echo [kcsim] native module ...
lib /nologo /def:native\node_api.def /machine:x64 /out:out\build\node_api.lib >nul || goto :fail
rem N-API is imported from node.exe as a DELAY-LOAD import; addon.cpp's __pfnDliNotifyHook2 maps it to the host exe
rem (renamed node.exe / Electron), so the module never maps another node.exe from PATH (dev tree block 9e).
cl %CLFLAGS% /LD /Fo:out\build\kcsim_addon.obj /Fe:out\kcsim.node native\addon.cpp /link out\build\node_api.lib delayimp.lib /DELAYLOAD:node.exe /IMPLIB:out\build\kcsim.lib || goto :fail

echo [kcsim] CUDA fat binary ...
rem An MSVC newer than this CUDA is accepted: --allow-unsupported-compiler skips the check in nvcc, _ALLOW_COMPILER_AND_STL_VERSION_MISMATCH
rem the one in the MSVC STL (error STL1002, "expected CUDA 13.4 or newer" with MSVC 14.52). The kernel uses no STL: the image is the same with it.
"%NVCC%" -O3 -fmad=false --threads %NVCC_THREADS% --allow-unsupported-compiler -D_ALLOW_COMPILER_AND_STL_VERSION_MISMATCH -Xcompiler /utf-8 -fatbin -gencode arch=compute_75,code=[sm_75,compute_75] -gencode arch=compute_86,code=sm_86 -gencode arch=compute_89,code=sm_89 -gencode arch=compute_120,code=sm_120 kernel\kernel_cuda.cu -o out\kcsim_kernel.fatbin || goto :fail

if not exist out\kcsim.node ( echo [kcsim] ERROR: out\kcsim.node was not produced & goto :fail )
if not exist out\kcsim_kernel.fatbin ( echo [kcsim] ERROR: out\kcsim_kernel.fatbin was not produced & goto :fail )
rem delay-load check (printed only): node.exe must appear under "delay load dependencies" only
dumpbin /nologo /dependents out\kcsim.node
echo [kcsim] done: out\kcsim.node, out\kcsim_kernel.fatbin
popd
exit /b 0

:fail
echo [kcsim] BUILD FAILED
popd
exit /b 1

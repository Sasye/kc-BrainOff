// 两个显卡后端的最小动态加载层：OpenCL（OpenCL.dll）与 CUDA Driver API（nvcuda.dll）。
// 两个 DLL 都随显卡驱动安装在 System32 里，这里只声明用到的十几个入口，所以：
//   - 构建时不需要 OpenCL SDK，也不需要 CUDA Toolkit 的头文件 / 库；
//   - 运行时不需要 CUDA Toolkit 的任何 DLL（cudart 等），发布包里只放 .ptx / .fatbin 即可。
#pragma once
#define NOMINMAX
#include <windows.h>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>

static inline double nowMs() { return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count(); }
static inline std::string readFile(const std::string& path, bool* ok = nullptr) {
  std::ifstream in(path, std::ios::binary); if (ok) *ok = !!in; std::stringstream ss; ss << in.rdbuf(); return ss.str();
}

// ---------------------------------------------------------------- OpenCL
typedef int32_t cl_int; typedef uint32_t cl_uint; typedef uint64_t cl_ulong; typedef cl_ulong cl_bitfield;
typedef void* cl_platform_id; typedef void* cl_device_id; typedef void* cl_context; typedef void* cl_command_queue;
typedef void* cl_program; typedef void* cl_kernel; typedef void* cl_mem;
#define CL_DEVICE_TYPE_ALL 0xFFFFFFFFull
#define CL_DEVICE_TYPE 0x1000
#define CL_DEVICE_NAME 0x102B
#define CL_DEVICE_VERSION 0x102F
#define CL_DRIVER_VERSION 0x102D
#define CL_PLATFORM_NAME 0x0902
#define CL_DEVICE_SINGLE_FP_CONFIG 0x101B
#define CL_FP_CORRECTLY_ROUNDED_DIVIDE_SQRT (1ull << 7)
#define CL_MEM_READ_WRITE (1ull << 0)
#define CL_MEM_WRITE_ONLY (1ull << 1)
#define CL_MEM_READ_ONLY (1ull << 2)
#define CL_PROGRAM_BUILD_LOG 0x1183
#define CL_PROGRAM_BINARY_SIZES 0x1165
#define CL_PROGRAM_BINARIES 0x1166

struct ClApi {
  HMODULE lib = nullptr;
  cl_int (*GetPlatformIDs)(cl_uint, cl_platform_id*, cl_uint*);
  cl_int (*GetPlatformInfo)(cl_platform_id, cl_uint, size_t, void*, size_t*);
  cl_int (*GetDeviceIDs)(cl_platform_id, cl_bitfield, cl_uint, cl_device_id*, cl_uint*);
  cl_int (*GetDeviceInfo)(cl_device_id, cl_uint, size_t, void*, size_t*);
  cl_context (*CreateContext)(const intptr_t*, cl_uint, const cl_device_id*, void*, void*, cl_int*);
  cl_command_queue (*CreateCommandQueue)(cl_context, cl_device_id, cl_bitfield, cl_int*);
  cl_program (*CreateProgramWithSource)(cl_context, cl_uint, const char**, const size_t*, cl_int*);
  cl_program (*CreateProgramWithBinary)(cl_context, cl_uint, const cl_device_id*, const size_t*, const unsigned char**, cl_int*, cl_int*);
  cl_int (*BuildProgram)(cl_program, cl_uint, const cl_device_id*, const char*, void*, void*);
  cl_int (*GetProgramBuildInfo)(cl_program, cl_device_id, cl_uint, size_t, void*, size_t*);
  cl_int (*GetProgramInfo)(cl_program, cl_uint, size_t, void*, size_t*);
  cl_kernel (*CreateKernel)(cl_program, const char*, cl_int*);
  cl_mem (*CreateBuffer)(cl_context, cl_bitfield, size_t, void*, cl_int*);
  cl_int (*SetKernelArg)(cl_kernel, cl_uint, size_t, const void*);
  cl_int (*EnqueueNDRangeKernel)(cl_command_queue, cl_kernel, cl_uint, const size_t*, const size_t*, const size_t*, cl_uint, const void*, void*);
  cl_int (*EnqueueReadBuffer)(cl_command_queue, cl_mem, cl_uint, size_t, size_t, void*, cl_uint, const void*, void*);
  cl_int (*EnqueueWriteBuffer)(cl_command_queue, cl_mem, cl_uint, size_t, size_t, const void*, cl_uint, const void*, void*);
  cl_int (*Finish)(cl_command_queue);
  cl_int (*ReleaseMemObject)(cl_mem);
  cl_int (*ReleaseKernel)(cl_kernel);
  cl_int (*ReleaseProgram)(cl_program);
  cl_int (*ReleaseCommandQueue)(cl_command_queue);
  cl_int (*ReleaseContext)(cl_context);
  bool load() {
    lib = LoadLibraryA("OpenCL.dll"); if (!lib) return false;
    bool ok = true;
#define KC_CL(n) { *(void**)&n = (void*)GetProcAddress(lib, "cl" #n); if (!n) { std::printf("OpenCL.dll 缺少 cl" #n "\n"); ok = false; } }
    KC_CL(GetPlatformIDs) KC_CL(GetPlatformInfo) KC_CL(GetDeviceIDs) KC_CL(GetDeviceInfo) KC_CL(CreateContext) KC_CL(CreateCommandQueue)
    KC_CL(CreateProgramWithSource) KC_CL(CreateProgramWithBinary) KC_CL(BuildProgram) KC_CL(GetProgramBuildInfo) KC_CL(GetProgramInfo)
    KC_CL(CreateKernel) KC_CL(CreateBuffer) KC_CL(SetKernelArg) KC_CL(EnqueueNDRangeKernel) KC_CL(EnqueueReadBuffer) KC_CL(EnqueueWriteBuffer)
    KC_CL(Finish) KC_CL(ReleaseMemObject) KC_CL(ReleaseKernel) KC_CL(ReleaseProgram) KC_CL(ReleaseCommandQueue) KC_CL(ReleaseContext)
#undef KC_CL
    return ok;
  }
};

struct ClDev { cl_platform_id plat; cl_device_id dev; std::string platName, name, version, driver; bool isGpu; };
static inline std::vector<ClDev> clListDevices(ClApi& cl) {
  std::vector<ClDev> out; cl_platform_id plats[8]; cl_uint np = 0; cl.GetPlatformIDs(8, plats, &np);
  for (cl_uint p = 0; p < np; p++) {
    char pname[256] = {0}; cl.GetPlatformInfo(plats[p], CL_PLATFORM_NAME, sizeof pname, pname, nullptr);
    cl_device_id devs[8]; cl_uint nd = 0; if (cl.GetDeviceIDs(plats[p], CL_DEVICE_TYPE_ALL, 8, devs, &nd) != 0) continue;
    for (cl_uint d = 0; d < nd; d++) {
      char dname[256] = {0}, ver[256] = {0}, drv[256] = {0}; cl_bitfield dtype = 0;
      cl.GetDeviceInfo(devs[d], CL_DEVICE_NAME, sizeof dname, dname, nullptr); cl.GetDeviceInfo(devs[d], CL_DEVICE_TYPE, sizeof dtype, &dtype, nullptr);
      cl.GetDeviceInfo(devs[d], CL_DEVICE_VERSION, sizeof ver, ver, nullptr); cl.GetDeviceInfo(devs[d], CL_DRIVER_VERSION, sizeof drv, drv, nullptr);
      out.push_back({plats[p], devs[d], pname, dname, ver, drv, (dtype & 4) != 0});
    }
  }
  return out;
}

// ---------------------------------------------------------------- CUDA Driver API
typedef int CUresult; typedef int CUdevice; typedef void* CUcontext; typedef void* CUmodule; typedef void* CUfunction; typedef uint64_t CUdeviceptr;
#define CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR 75
#define CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MINOR 76

struct CuApi {
  HMODULE lib = nullptr;
  CUresult (*Init)(unsigned);
  CUresult (*DriverGetVersion)(int*);
  CUresult (*DeviceGetCount)(int*);
  CUresult (*DeviceGet)(CUdevice*, int);
  CUresult (*DeviceGetName)(char*, int, CUdevice);
  CUresult (*DeviceGetAttribute)(int*, int, CUdevice);
  CUresult (*CtxCreate_v2)(CUcontext*, unsigned, CUdevice);
  CUresult (*CtxDestroy_v2)(CUcontext);
  CUresult (*CtxSynchronize)();
  CUresult (*ModuleLoadData)(CUmodule*, const void*);
  CUresult (*ModuleUnload)(CUmodule);
  CUresult (*ModuleGetFunction)(CUfunction*, CUmodule, const char*);
  CUresult (*MemAlloc_v2)(CUdeviceptr*, size_t);
  CUresult (*MemFree_v2)(CUdeviceptr);
  CUresult (*MemcpyHtoD_v2)(CUdeviceptr, const void*, size_t);
  CUresult (*MemcpyDtoH_v2)(void*, CUdeviceptr, size_t);
  CUresult (*LaunchKernel)(CUfunction, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned, void*, void**, void**);
  CUresult (*GetErrorName)(CUresult, const char**);
  bool load() {
    lib = LoadLibraryA("nvcuda.dll"); if (!lib) return false;
    bool ok = true;
#define KC_CU(n) { *(void**)&n = (void*)GetProcAddress(lib, "cu" #n); if (!n) { std::printf("nvcuda.dll 缺少 cu" #n "\n"); ok = false; } }
    KC_CU(Init) KC_CU(DriverGetVersion) KC_CU(DeviceGetCount) KC_CU(DeviceGet) KC_CU(DeviceGetName) KC_CU(DeviceGetAttribute) KC_CU(CtxCreate_v2) KC_CU(CtxDestroy_v2)
    KC_CU(CtxSynchronize) KC_CU(ModuleLoadData) KC_CU(ModuleUnload) KC_CU(ModuleGetFunction) KC_CU(MemAlloc_v2) KC_CU(MemFree_v2) KC_CU(MemcpyHtoD_v2)
    KC_CU(MemcpyDtoH_v2) KC_CU(LaunchKernel) KC_CU(GetErrorName)
#undef KC_CU
    return ok;
  }
  const char* err(CUresult r) { const char* s = "?"; if (GetErrorName) GetErrorName(r, &s); return s ? s : "?"; }
};

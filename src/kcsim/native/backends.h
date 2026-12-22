// 三个后端（CPU / OpenCL / CUDA）的统一封装，kcsim_host.exe 与 Node 原生模块（addon.cpp）共用。
//
// 一个后端 = 一个 Backend 对象：地图参数在创建时上传一次，之后
//   run(FP, nLoad, seed, nTrials, trial0, full, out) -> 毫秒（负数 = 失败，原因写进 err）
// 把「nLoad 个配装 × 场次 [trial0, trial0 + nTrials)」的结果按 [配装][场次] 的顺序写进 out：
//   full = false：每场 1 个字（K_OUT_FLAGS，记录的第 0 个字）；full = true：每场 K_OUT 个字的完整记录。
//
// 设备端的输出缓冲按「字节」定上限（默认 64 MB），所以单次内核调用能容纳的场数随步长变化（只取标志时是完整记录的 14 倍）。
// 请求超过上限时由 Backend::run 按「场次区间」自动分块：每块用 trial0 偏移再发一次内核调用。内核保证每一场只由
// （种子，场次序号，配装）决定，所以分块算与一次算完逐场相同——这也是寻优器「先算 N 场、不够再补 N 场」的依据。
//
// 线程：同一个后端的 run / close 用互斥量串行化，可以从任意线程调用（原生模块在 libuv 线程池里调）。CUDA 的上下文是
// 绑线程的，所以每次调用都在当前线程上 cuCtxPushCurrent，用完 cuCtxPopCurrent，不让上下文留在某个线程上。
//
// 第 9 块之三（9c）：显卡后端的超时 / 出错回退。
//   - 「提交内核 + 等它算完」放在每个显卡后端自己的设备线程上（KcDevThread，活排成队列），调用方带时限等它（时限 = toBaseMs + 场数 × toPerSortieUs，按每次内核调用算）；
//     上传配装参数、读回结果仍在调用方的线程上（内核已经算完，读回只是拷贝）。超时就放弃这一次：不杀线程，卡住的调用留在设备线程上，
//     驱动返回（TDR 复位之后多半是报错返回）后那个线程自己结束；设备线程是分离的，进程退出时不等它。超时之后这个后端的设备对象一律不释放（泄漏），
//     因为卡住的调用之后还可能用到它们。
//   - 打开成功之后（fallbackOn），一次 run 在显卡上超时或报错（含 TDR 之后的设备丢失）时，这一批改用 CPU 重算，调用方拿到的仍是正确结果；
//     之后这个引擎的调用一律走 CPU（不再试显卡：挂住 / 设备丢失之后再试只会再等一次超时）。要重新用显卡就重新打开引擎。fb 里记着次数和原因。
//   - 自检、资格核对不回退（它们要看到失败）。
// 第 9 块之三（续，9c-2）：
//   - 超时过（hung）的后端不论回退开没开都不再把活交给显卡：回退开着就走 CPU，关着就直接报「后端已挂住，请重新打开引擎」（9c 在 fallback: false 时
//     还会接着交活，第 3 次 run 盖掉设备线程的活槽 -> 进程崩溃；真挂住时上传会排在卡住的内核后面、一直拿着锁，之后的 close() 也卡住）。
//   - 时限从设备线程真正开始做这件活时起算：同一进程里同一块显卡（同一种 API 的同一个设备）上的内核调用经 KcDevSlot 排队，排在别的引擎后面的时间不算
//     （排在前面的那件超过了它自己的时限时，从那一刻起算我们自己的时限，到了就报错——不无限等一个挂住的邻居）。别的进程 / 另一种 API 在同一块卡上的排队测不到，照旧算在时限里。
//   - 关闭时设备对象的释放交给设备线程、排在正在做的那件活后面（不在调用方线程上释放，也不再「等 2 秒没完就当挂住、永久泄漏」）；设备线程空闲时 close 等它释放完。
//   - close(waitMs) 拿不到锁时只做标记：持锁的那次 run 退出时、或者析构时再释放（9c 里这种情况之后析构也不释放）。
// 第 9 块之三（再续，9c-3）：
//   - 排队等 KcDevSlot 失败（同一块卡上另一个引擎超过了它的时限、一直占着设备）时，只把这一批改用 CPU 重算，不永久回退：这个引擎自己没出错，之后的 run 仍试显卡
//     （stats 里另记 slotWaitFallbacks）。自检时这样失败不算「缓存的二进制不对」，不删 .clbin（只有自检结果与 CPU 不同才删了重编）。
//   - KcDevSlot 先来先得（排队的票号），不会饿死；排队时只有「占着设备的那件已经超过它自己的时限」的那段时间算进排队者自己的时限
//     （换了一件还在时限内的占着设备时不算；占着的那件不设时限时一律不算——只从拿到设备起算）。
//   9c-4：记账只对当前这一个持有者（换了持有者从 0 算，前后几件各超一点不凑在一起）；来排队时（以及上传之前）当前持有者自己超出时限的时长已经 ≥ 我们的时限，
//     就立刻放弃、这一批改用 CPU（不再每次重新等一遍，也不做调用方线程上不计时限的上传）；那件放出设备之后照常用显卡。设备线程上拿到的槽一定归还（job 抛异常时也还）。
//   - 不计时限、也叫不停的几段（真挂住且不复位时可能卡住调用方，close() 卡在后端的锁上）：上传配装参数 / 读回结果 / setMap（在调用方线程上、持后端的锁做同步拷贝）、
//     打开时的 CUDA ModuleLoadData、OpenCL 的编译、自检里 CPU 单线程的参考计算（kcCpuRef，selfTestTrials 大时最多 4 × 65536 场）。进程退出时设备线程若正在驱动调用里，
//     ExitProcess 结束线程有「卡在驱动的锁里」的一般风险（与别的用显卡的程序相同）。
#pragma once
#include "gpu.h"   // （发布目录 kcsim-dist：开发目录里是 ../../common/gpu.h，这里放在 native/ 里）
#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <thread>
#include <winver.h>
#include "../kernel/kernel.h"
#pragma comment(lib, "version.lib")

static const size_t KC_DEFAULT_OUT_BYTES = 64u << 20;   // 设备端输出缓冲的默认上限：完整记录 119 万场 / 只取标志 1677 万场
static const size_t KC_MIN_OUT_BYTES = 4096;            // 下限只是为了至少放得下若干场（测试用很小的上限来逼出分块）
static const size_t KC_MAX_OUT_BYTES = 1u << 30;        // 上限保证内核里 g * K_OUT 的 32 位下标不溢出
static const size_t KC_CACHE_KEEP = 32;                 // OpenCL 二进制缓存目录里最多留多少个文件（每个约 300 KB）
static const size_t KC_MAX_LOAD = 4096;                 // 设备端配装参数缓冲的容量（配装更多时封装层按配装再分块）

// ---------------------------------------------------------------- 小工具
// Node 传来的路径是 UTF-8，不能直接交给窄字符的 fopen / ifstream（那边按系统代码页解释），所以文件操作一律走宽字符。
static inline std::wstring kcWide(const std::string& s) {
  if (s.empty()) return std::wstring();
  int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0); std::wstring w((size_t)n, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), &w[0], n); return w;
}
static inline std::string kcNarrow(const std::wstring& w) {
  if (w.empty()) return std::string();
  int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), nullptr, 0, nullptr, nullptr); std::string s((size_t)n, '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), &s[0], n, nullptr, nullptr); return s;
}
static inline bool kcReadFile(const std::string& path, std::string& out) {
  FILE* f = nullptr; if (_wfopen_s(&f, kcWide(path).c_str(), L"rb") != 0 || !f) return false;
  out.clear(); std::vector<char> buf(1 << 16); size_t n;
  while ((n = std::fread(buf.data(), 1, buf.size(), f)) > 0) out.append(buf.data(), n);
  bool ok = !std::ferror(f); std::fclose(f); return ok;
}
// 先写临时文件再改名：别的进程（validate_all.js 会并行起好几个）不会读到写了一半的缓存
static inline bool kcWriteFileAtomic(const std::string& path, const void* head, size_t nHead, const void* body, size_t nBody) {
  std::wstring w = kcWide(path), tmp = w + L".tmp" + std::to_wstring(GetCurrentProcessId()) + L"_" + std::to_wstring(GetTickCount64());
  FILE* f = nullptr; if (_wfopen_s(&f, tmp.c_str(), L"wb") != 0 || !f) return false;
  bool ok = std::fwrite(head, 1, nHead, f) == nHead && std::fwrite(body, 1, nBody, f) == nBody;
  ok = (std::fclose(f) == 0) && ok;
  if (ok) ok = MoveFileExW(tmp.c_str(), w.c_str(), MOVEFILE_REPLACE_EXISTING) != 0;
  if (!ok) DeleteFileW(tmp.c_str());
  return ok;
}
static inline void kcMkdirs(const std::string& dir) {
  std::wstring w = kcWide(dir);
  for (size_t i = 1; i <= w.size(); i++) {
    if (i < w.size() && w[i] != L'\\' && w[i] != L'/') continue;
    if (w[i - 1] == L':' || w[i - 1] == L'\\' || w[i - 1] == L'/') continue;   // 盘符、连续分隔符
    CreateDirectoryW(w.substr(0, i).c_str(), nullptr);                            // 已存在就失败，无所谓
  }
}
// 目录里的 *.clbin 只留最新的 keep 个：内核源码每改一次就多一个缓存文件，不清的话开发期间会越攒越多
static inline void kcPruneCache(const std::string& dir, size_t keep) {
  std::wstring w = kcWide(dir); WIN32_FIND_DATAW fd; HANDLE h = FindFirstFileW((w + L"\\*.clbin").c_str(), &fd); if (h == INVALID_HANDLE_VALUE) return;
  std::vector<std::pair<uint64_t, std::wstring>> files;   // (最后写入时间, 文件名)
  do { if (!(fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) files.push_back({((uint64_t)fd.ftLastWriteTime.dwHighDateTime << 32) | fd.ftLastWriteTime.dwLowDateTime, fd.cFileName}); } while (FindNextFileW(h, &fd));
  FindClose(h);
  if (files.size() <= keep) return;
  std::sort(files.begin(), files.end());
  for (size_t i = 0; i + keep < files.size(); i++) DeleteFileW((w + L"\\" + files[i].second).c_str());
}
static inline std::string kcEnv(const wchar_t* name) {
  wchar_t buf[2048]; DWORD n = GetEnvironmentVariableW(name, buf, 2048);
  return (n > 0 && n < 2048) ? kcNarrow(std::wstring(buf, n)) : std::string();
}
static inline uint64_t kcFnv64(const void* p, size_t n, uint64_t h = 1469598103934665603ull) {
  const unsigned char* b = (const unsigned char*)p; for (size_t i = 0; i < n; i++) { h ^= b[i]; h *= 1099511628211ull; } return h;
}
static inline std::string kcHex64(uint64_t v) { char b[20]; std::snprintf(b, sizeof b, "%016llx", (unsigned long long)v); return b; }
static inline std::string kcTrim(std::string s) {
  while (!s.empty() && (unsigned char)s.back() <= ' ') s.pop_back();
  size_t i = 0; while (i < s.size() && (unsigned char)s[i] <= ' ') i++; return s.substr(i);
}

// CPU 后端的默认线程数：min(8, 逻辑核数 / 4)，至少 1——用户要求 CPU 兜底时不能把机器跑满
static inline int kcDefaultThreads() {
  int n = (int)GetActiveProcessorCount(ALL_PROCESSOR_GROUPS); if (n < 1) n = (int)std::thread::hardware_concurrency();
  return std::max(1, std::min(8, n / 4));
}
// OpenCL 二进制缓存的默认目录：%LOCALAPPDATA%\kcsim\clcache（没有这个变量就退到 %TEMP%）
static inline std::string kcDefaultCacheDir() {
  std::string b = kcEnv(L"LOCALAPPDATA"); if (b.empty()) b = kcEnv(L"TEMP");
  return b.empty() ? std::string() : b + "\\kcsim\\clcache";
}

// common/gpu.h 的 CuApi 没有声明「上下文换线程」的两个入口，这里按同样的办法补上
struct CuExt {
  CUresult (*CtxPushCurrent_v2)(CUcontext) = nullptr;
  CUresult (*CtxPopCurrent_v2)(CUcontext*) = nullptr;
  CUresult (*DeviceGetUuid)(unsigned char*, CUdevice) = nullptr;   // 9c-3：可选（取不到只是少一项设备标识）；CUuuid 就是 16 个字节
  bool load(HMODULE lib) {
    *(void**)&CtxPushCurrent_v2 = (void*)GetProcAddress(lib, "cuCtxPushCurrent_v2");
    *(void**)&CtxPopCurrent_v2 = (void*)GetProcAddress(lib, "cuCtxPopCurrent_v2");
    *(void**)&DeviceGetUuid = (void*)GetProcAddress(lib, "cuDeviceGetUuid_v2");
    if (!DeviceGetUuid) *(void**)&DeviceGetUuid = (void*)GetProcAddress(lib, "cuDeviceGetUuid");
    return CtxPushCurrent_v2 && CtxPopCurrent_v2;
  }
};
static inline std::string kcHexBytes(const unsigned char* p, size_t n) { std::string s; char b[4]; for (size_t i = 0; i < n; i++) { std::snprintf(b, sizeof b, "%02x", p[i]); s += b; } return s; }
// 9c-3：区分同型号的多块卡的标识（进资格核对缓存的键）。CUDA：PCI 域:总线:设备 + UUID（取得到的都写上）
static inline std::string kcCudaDevId(CuApi& cu, CuExt& cux, CUdevice d) {
  std::string s; int dom = -1, bus = -1, dev = -1;
  if (cu.DeviceGetAttribute(&bus, 33, d) == 0 && cu.DeviceGetAttribute(&dev, 34, d) == 0) {   // CU_DEVICE_ATTRIBUTE_PCI_BUS_ID / PCI_DEVICE_ID
    if (cu.DeviceGetAttribute(&dom, 50, d) != 0) dom = 0;                                       // CU_DEVICE_ATTRIBUTE_PCI_DOMAIN_ID
    char b[64]; std::snprintf(b, sizeof b, "PCI %04x:%02x:%02x", dom, bus, dev); s = b;
  }
  unsigned char u[16] = {0};
  if (cux.DeviceGetUuid && cux.DeviceGetUuid(u, d) == 0) s += (s.empty() ? "" : " ") + std::string("UUID ") + kcHexBytes(u, 16);
  return s;
}
// OpenCL：尽力而为——cl_khr_device_uuid、cl_khr_pci_bus_info、NVIDIA / AMD 各自的扩展，依次试；都取不到返回空串（调用方改写「同名第几个」）
static inline std::string kcClDevId(ClApi& cl, cl_device_id dev) {
  auto q = [&](cl_uint param, void* buf, size_t want) { size_t sz = 0; return cl.GetDeviceInfo(dev, param, 0, nullptr, &sz) == 0 && sz == want && cl.GetDeviceInfo(dev, param, want, buf, nullptr) == 0; };
  std::string s; char b[80];
  cl_uint pci[4] = {0};   // CL_DEVICE_PCI_BUS_INFO_KHR：{ domain, bus, device, function }
  if (q(0x410F, pci, sizeof pci)) { std::snprintf(b, sizeof b, "PCI %04x:%02x:%02x.%x", pci[0], pci[1], pci[2], pci[3]); s = b; }
  else {
    cl_uint nb = 0, ns = 0, nd = 0;   // CL_DEVICE_PCI_BUS_ID_NV / PCI_SLOT_ID_NV / PCI_DOMAIN_ID_NV
    if (q(0x4008, &nb, sizeof nb) && q(0x4009, &ns, sizeof ns)) { if (!q(0x400A, &nd, sizeof nd)) nd = 0; std::snprintf(b, sizeof b, "PCI %04x:%02x:%02x.%x", nd, nb, ns >> 3, ns & 7); s = b; }
    else {
      unsigned char topo[24] = {0};   // CL_DEVICE_TOPOLOGY_AMD：type（4 字节）+ 17 字节空 + bus、device、function
      if (q(0x4037, topo, sizeof topo) && topo[0] == 1) { std::snprintf(b, sizeof b, "PCI %02x:%02x.%x", topo[21], topo[22], topo[23]); s = b; }
    }
  }
  unsigned char u[16] = {0};
  if (q(0x106A, u, sizeof u)) s += (s.empty() ? "" : " ") + std::string("UUID ") + kcHexBytes(u, 16);   // CL_DEVICE_UUID_KHR
  return s;
}
// 9c-3：模块的文件版本取不到时退到「文件大小 + 最后修改时间」（驱动升级会换掉这个文件，两样至少变一样）
static inline std::string kcModuleStamp(HMODULE h) {
  wchar_t path[1024]; DWORD n = h ? GetModuleFileNameW(h, path, 1024) : 0; if (n == 0 || n >= 1024) return std::string();
  WIN32_FILE_ATTRIBUTE_DATA fa; if (!GetFileAttributesExW(path, GetFileExInfoStandard, &fa)) return std::string();
  SYSTEMTIME st; if (!FileTimeToSystemTime(&fa.ftLastWriteTime, &st)) return std::string();
  char b[128]; std::snprintf(b, sizeof b, "大小 %llu 字节，修改时间 %04u-%02u-%02u %02u:%02u:%02u UTC", ((unsigned long long)fa.nFileSizeHigh << 32) | fa.nFileSizeLow, st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond);
  return b;
}
// 一个模块（DLL）的文件版本 "a.b.c.d"；取不到返回空串。CUDA 的「驱动版本」用 nvcuda.dll 的文件版本（cuDriverGetVersion 给的是 CUDA API 版本，升级驱动它多半不变）
static inline std::string kcModuleVersion(HMODULE h) {
  if (!h) return std::string();
  wchar_t path[1024]; DWORD n = GetModuleFileNameW(h, path, 1024); if (n == 0 || n >= 1024) return std::string();
  DWORD dummy = 0, sz = GetFileVersionInfoSizeW(path, &dummy); if (!sz) return std::string();
  std::vector<char> buf(sz); if (!GetFileVersionInfoW(path, 0, sz, buf.data())) return std::string();
  VS_FIXEDFILEINFO* fi = nullptr; UINT len = 0; if (!VerQueryValueW(buf.data(), L"\\", (void**)&fi, &len) || !fi || len < sizeof(VS_FIXEDFILEINFO)) return std::string();
  char b[64]; std::snprintf(b, sizeof b, "%u.%u.%u.%u", HIWORD(fi->dwFileVersionMS), LOWORD(fi->dwFileVersionMS), HIWORD(fi->dwFileVersionLS), LOWORD(fi->dwFileVersionLS));
  return b;
}
// 两个驱动 DLL 每个进程只加载 / 初始化一次
struct KcApis { ClApi cl; CuApi cu; CuExt cux; bool clOk = false, cuOk = false; std::string clWhy, cuWhy; int cuDriver = 0; std::string cuDriverStr; };
static inline KcApis& kcApis() {
  static KcApis a; static std::once_flag once;
  std::call_once(once, [] {
    a.clOk = a.cl.load(); if (!a.clOk) a.clWhy = "没有 OpenCL.dll（或缺少入口）";
    if (!a.cu.load() || !a.cux.load(a.cu.lib)) a.cuWhy = "没有 nvcuda.dll（或缺少入口）";
    else {
      CUresult r = a.cu.Init(0); a.cuOk = r == 0; if (r) a.cuWhy = std::string("cuInit 失败: ") + a.cu.err(r); else a.cu.DriverGetVersion(&a.cuDriver);
      // 第 9 块之三（续）：资格核对缓存键里的驱动版本。9c-3：文件版本取不到时退到文件大小 + 修改时间（再取不到才只剩 API 版本——升级驱动它多半不变）。
      // 环境变量 KCSIM_TEST_NO_DLLVER=1 假装取不到文件版本（只给测试用）
      const std::string fv = kcEnv(L"KCSIM_TEST_NO_DLLVER") == "1" ? std::string() : kcModuleVersion(a.cu.lib);
      std::string stamp; if (fv.empty()) stamp = kcModuleStamp(a.cu.lib);
      a.cuDriverStr = (!fv.empty() ? "nvcuda.dll " + fv : !stamp.empty() ? "nvcuda.dll（文件版本取不到；" + stamp + "）" : std::string("nvcuda.dll 版本取不到")) + "（CUDA API " + std::to_string(a.cuDriver) + "）";
    }
  });
  return a;
}

// ---------------------------------------------------------------- 设备线程（第 9 块之三；9c-2 改成队列）
// 一个显卡后端一个。活排成队列在这个线程上依次跑（内核调用、关闭时的「释放」）；线程是分离的（detach）：quit 之后、队列做空就自己退出。
struct KcDevThread {
  std::mutex m; std::condition_variable cv, done;
  std::deque<std::function<void()>> jobs; bool quit = false, busy = false;
};
static inline std::shared_ptr<KcDevThread> kcStartDevThread() {
  std::shared_ptr<KcDevThread> s = std::make_shared<KcDevThread>();
  std::thread([s] {
    std::unique_lock<std::mutex> lk(s->m);
    for (;;) {
      s->cv.wait(lk, [&] { return s->quit || !s->jobs.empty(); });
      if (!s->jobs.empty()) {
        std::function<void()> j = std::move(s->jobs.front()); s->jobs.pop_front(); s->busy = true; lk.unlock();
        try { if (j) j(); } catch (...) { /* 活自己报告结果；这里只保证线程不因异常结束 */ }
        lk.lock(); s->busy = false; s->done.notify_all(); continue;
      }
      return;   // quit 且没有活了
    }
  }).detach();
  return s;
}
static inline void kcDevPost(KcDevThread& d, std::function<void()> fn) { std::lock_guard<std::mutex> lk(d.m); d.jobs.push_back(std::move(fn)); d.cv.notify_all(); }
static inline bool kcDevIdle(KcDevThread& d) { std::lock_guard<std::mutex> lk(d.m); return !d.busy && d.jobs.empty(); }
// 一件内核调用的状态（picked / phase / startMs / ok / err / slotFail 由 KcDevThread::m 保护）：phase 0 排队（含等 KcDevSlot），1 开始做，2 做完；
// picked = 设备线程已经拿起这件活（开始等 KcDevSlot）；slotFail = 等 KcDevSlot 失败（同一块卡上别的引擎一直占着设备，9c-3）
struct KcJobState { int phase = 0; bool picked = false, slotFail = false; double startMs = 0, postMs = 0; bool ok = false; std::string err; std::atomic<bool> abandoned{false}; };
// 等这件活：先等它开始，再从开始的那一刻起最多等 timeoutMs（<= 0 = 一直等）；cancel 变成 true 时提前返回。
// 第一段（等它开始）的上界（9c-3）：设备线程拿起这件活之后，等的是 KcDevSlot，kcSlotAcquire 按 L2 的规则一定在有限时间内拿到或放弃
// （占着设备的那件超过它自己的时限之后，最多再等我们自己的 timeoutMs；它不设时限时一直等——见 N4 / 文件头）；
// 设备线程迟迟不拿起这件活（只可能是这个后端之前的一件活还卡在设备线程上）超过 timeoutMs 也按超时算。
// 返回 1 = 做完了，0 = 超时，-1 = 被取消（后两种活都可能还在跑 / 还没开始）
static inline int kcDevWait(KcDevThread& d, KcJobState& st, double timeoutMs, const std::atomic<bool>* cancel) {
  std::unique_lock<std::mutex> lk(d.m);
  auto cancelled = [&] { return cancel && cancel->load(); };
  auto started = [&] { return st.phase >= 1 || cancelled(); };
  if (timeoutMs <= 0) d.done.wait(lk, started);
  else {
    const auto pickDeadline = std::chrono::steady_clock::time_point(std::chrono::duration_cast<std::chrono::steady_clock::duration>(std::chrono::duration<double, std::milli>(st.postMs + timeoutMs)));
    if (!d.done.wait_until(lk, pickDeadline, [&] { return st.picked || started(); })) return 0;   // 设备线程一直没拿起这件活
    d.done.wait(lk, started);                                                                   // 拿起了：等 KcDevSlot（有上界，见上）
  }
  if (st.phase < 1) return -1;
  auto fin = [&] { return st.phase >= 2 || cancelled(); };
  if (timeoutMs <= 0) d.done.wait(lk, fin);
  else {
    const auto deadline = std::chrono::steady_clock::time_point(std::chrono::duration_cast<std::chrono::steady_clock::duration>(std::chrono::duration<double, std::milli>(st.startMs + timeoutMs)));
    if (!d.done.wait_until(lk, deadline, fin)) return 0;
  }
  return st.phase >= 2 ? 1 : -1;
}
// 同一进程里一块设备（同一种 API 的同一个设备）一个：内核调用在这里排队，时限从拿到它时起算（见文件头）。表里的对象一直留到进程结束
// 9c-3：先来先得——每个排队者领一张票（queue 里按先后排），只有排在最前面的才能拿槽，放弃排队的把自己的票撤掉；holderGen 每换一个占着的就加 1
// （9c-3 的 stuckGen 在复审 L1 之后去掉了：来排队时「当前持有者超出时限的时长 ≥ 我们的时限」就立刻放弃，见 kcSlotHolderOverdue）
struct KcDevSlot { std::mutex m; std::condition_variable cv; bool busy = false; double holderStart = 0, holderLimit = 0; uint64_t nextTicket = 0, holderGen = 0; std::deque<uint64_t> queue; };
// 占着设备的那件已经超过它自己的时限，而且超出的时长已经不短于 limitMs（持 s.m 时调用）。不设时限的一方（holderLimit / limitMs <= 0）一律不算
static inline bool kcSlotHolderOverdue(const KcDevSlot& s, double limitMs, double now) {
  return s.busy && s.holderLimit > 0 && limitMs > 0 && now - (s.holderStart + s.holderLimit) >= limitMs;
}
static inline std::shared_ptr<KcDevSlot> kcDevSlot(const std::string& key) {
  static std::mutex* mm = new std::mutex(); static auto* slots = new std::map<std::string, std::shared_ptr<KcDevSlot>>();
  std::lock_guard<std::mutex> lk(*mm); std::shared_ptr<KcDevSlot>& p = (*slots)[key]; if (!p) p = std::make_shared<KcDevSlot>(); return p;
}
// 在设备线程上拿槽（先来先得）。排队的时间里，只有「占着设备的那件已经超过了它自己的时限」的那几段算进我们自己的 limitMs（L2：不无限等一个挂住的邻居）；
// 占着的那件还在时限内、或它不设时限（holderLimit <= 0，9c-3 / N4：只从拿到设备起算）时不算；排在前面、还没拿到设备的别的排队者也不算（它们各自按同样的规则有上界）。
// 算满了就放弃（报错，slotTimeout = true）；我们自己不设时限（limitMs <= 0）时一直等。abandoned（调用方不等了）时撤票返回。
static inline bool kcSlotAcquire(KcDevSlot& s, double limitMs, const std::atomic<bool>& abandoned, std::string& err, bool& slotTimeout) {
  std::unique_lock<std::mutex> lk(s.m);
  const uint64_t ticket = s.nextTicket++; s.queue.push_back(ticket);
  auto leave = [&] { s.queue.erase(std::remove(s.queue.begin(), s.queue.end(), ticket), s.queue.end()); lk.unlock(); s.cv.notify_all(); };
  // 来排队时占着设备的那件已经超过它自己的时限、而且超出的部分已经不短于我们的时限：立刻放弃（这一批改用 CPU），不再重新等一遍。
  // （9c-3 复审 L1：原来用「已经有排队者为它等满过时限」的 stuckGen，记账跨持有者累计时会记到「只超时了一点」的后一件上；改成只看当前这一件自己超出了多久）
  if (kcSlotHolderOverdue(s, limitMs, nowMs())) {
    leave(); err = "同一块显卡上另一个引擎的调用超过了它的时限、一直占着设备（可能挂住），超出的时间已经不短于这次调用的时限，这次不再等"; slotTimeout = true; return false;
  }
  double charged = 0, last = nowMs(); uint64_t lastGen = s.holderGen; bool lastBusy = s.busy;
  for (;;) {
    if (!s.busy && s.queue.front() == ticket) break;
    if (abandoned) { leave(); err = "调用方已经不等了"; return false; }
    const double now = nowMs();
    // 记账只对同一个持有者（9c-3 复审 L1）：换了持有者就从 0 重新算——放弃的条件是「当前这一件超时之后我们又等满了自己的时限」，
    // 前后几件各超一点不凑在一起（每件各自有上界：它自己的调用方到时限就当它挂住；排队的总等待 ≤ 前面各件的（时限 + 我们的时限）之和）
    if (s.holderGen != lastGen || !s.busy) charged = 0;
    // 上一次醒来到现在这段 [last, now]：占着设备的还是同一件（holderGen 没变）时，算其中「它已经超过时限」的那一部分
    else if (lastBusy && s.holderLimit > 0) charged += std::max(0.0, now - std::max(last, s.holderStart + s.holderLimit));
    last = now; lastGen = s.holderGen; lastBusy = s.busy;
    if (limitMs > 0 && charged >= limitMs) {
      const double c = charged; leave();
      char b[220]; std::snprintf(b, sizeof b, "同一块显卡上另一个引擎的调用超过了它的时限、一直占着设备（可能挂住），它超时之后又等了 %.0f ms 仍没放出来", c); err = b;
      slotTimeout = true; return false;
    }
    double w = 200;   // 最多 200 ms 醒一次（看 abandoned、记账）
    if (s.busy && s.holderLimit > 0 && limitMs > 0) { const double due = s.holderStart + s.holderLimit; w = std::min(w, (now < due ? due - now : 0.0) + (limitMs - charged) + 1); }
    s.cv.wait_for(lk, std::chrono::duration<double, std::milli>(std::max(1.0, w)));
  }
  s.queue.pop_front(); s.busy = true; s.holderStart = nowMs(); s.holderLimit = limitMs; s.holderGen++;
  return true;
}
static inline void kcSlotRelease(KcDevSlot& s) { { std::lock_guard<std::mutex> lk(s.m); s.busy = false; } s.cv.notify_all(); }

// 故障注入（测试用）：open 的 fault 选项或环境变量 KCSIM_FAULT。写法 "error@N" / "hang@N:毫秒"，N = 打开之后第几次 run（1 起），* = 每一次。
//   error = 这次 run 的第一次内核调用在设备线程上直接报错（模拟 TDR 之后的设备丢失 / 驱动报错）；hang = 先在设备线程上睡这么久再照常算（模拟挂住；睡的时候占着 KcDevSlot）
//   只对打开完成之后（arm）的 run 起作用：打开时的自检不受影响；资格核对的实例一律不读（OpenOpts::faultFromEnv = false、fault 清空——9c-2，见 addon.cpp 的 parseQualify）
struct KcFault { int kind = 0; uint32_t at = 0; bool every = false; double hangMs = 0; };   // kind: 0 无 / 1 error / 2 hang
static inline bool kcParseFault(const std::string& s, KcFault& f, std::string& why) {
  f = KcFault(); if (s.empty()) return true;
  size_t at = s.find('@'); if (at == std::string::npos) { why = "fault 的写法是 error@N / hang@N:毫秒（N 可以写 *）"; return false; }
  std::string k = s.substr(0, at), rest = s.substr(at + 1), ms;
  size_t c = rest.find(':'); if (c != std::string::npos) { ms = rest.substr(c + 1); rest = rest.substr(0, c); }
  if (k == "error") f.kind = 1; else if (k == "hang") f.kind = 2; else { why = "fault 的种类只有 error / hang"; return false; }
  if (rest == "*") f.every = true; else { f.at = (uint32_t)std::strtoul(rest.c_str(), nullptr, 10); if (f.at < 1) { why = "fault 的 N 从 1 起"; return false; } }
  f.hangMs = ms.empty() ? 600000.0 : std::atof(ms.c_str()); if (f.kind == 2 && !(f.hangMs > 0)) { why = "hang 的毫秒数要大于 0"; return false; }
  return true;
}

// 回退的记录（读的时候另有互斥量，不等正在跑的 run）
struct KcFallbackInfo {
  uint32_t count = 0;        // 显卡上失败、改用 CPU 重算成功的批数（永久回退之后至多 1）
  uint32_t failures = 0;     // 显卡上失败、CPU 重算也没完成的批数（例如重算中途被 close 打断；9c-2）
  uint32_t cpuRuns = 0;      // 永久回退之后走 CPU 的调用数
  bool active = false;       // 已经永久回退到 CPU（而且回退的那一批重算成功了）
  bool lastOk = false;       // 最近一次回退的 CPU 重算成功了
  bool timedOut = false;     // 最近一次失败是超时（显卡的调用可能还卡在设备线程上）
  std::string reason;        // 最近一次失败的原因
  double gpuMs = 0;          // 失败的那次在显卡上花掉的时间（含等超时）
  double cpuMs = 0;          // 回退时 CPU 重算的时间
  // 9c-3：排队等设备失败（同一块卡上别的引擎超过了它的时限、一直占着设备）时只把那一批改用 CPU 重算，不算进上面几项、不永久回退
  uint32_t slotWaits = 0;    // 这样重算成功的批数（重算没完成的算进 failures）
  std::string slotReason;    // 最近一次的原因
  double slotGpuMs = 0;      // 最近一次在显卡那边排队等掉的时间
};

// ---------------------------------------------------------------- 后端基类：分块、串行化、关闭
// 内置的 CPU 单线程目标：自检和测试的基准（直接逐场调用内核函数，不经过任何后端）
// 第 9 块之七（9g）：full 是输出方式——0 只取标志（步长 K_OUT_FLAGS）、1 完整记录（K_OUT）、2 报告模式（完整记录 + 报告记录，K_OUT + K_REP；见 kernel.h 的 RP_*）
static inline size_t kcStride(int full) { return full == 2 ? (size_t)(K_OUT + K_REP) : (full ? (size_t)K_OUT : (size_t)K_OUT_FLAGS); }
static inline void kcCpuRef(const float* FP, const float* MP, uint32_t nLoad, uint32_t seed, uint32_t nTrials, uint32_t trial0, int full, uint32_t* out) {
  u32 o[K_OUT];
  for (uint32_t l = 0; l < nLoad; l++) for (uint32_t t = 0; t < nTrials; t++) {
    size_t g = (size_t)l * nTrials + t;
    if (full == 2) k_sim_rep(FP + (size_t)l * L_N, MP, seed, trial0 + t, out + g * (K_OUT + K_REP), out + g * (K_OUT + K_REP) + K_OUT);
    else if (full) k_sim_one(FP + (size_t)l * L_N, MP, seed, trial0 + t, out + g * K_OUT);
    else { k_sim_one(FP + (size_t)l * L_N, MP, seed, trial0 + t, o); out[g] = o[0]; }
  }
}

class Backend {
 public:
  std::string kind, name, note;   // kind = "cpu" | "cuda" | "cl"
  int threads = 0;                // 仅 CPU 后端
  size_t outBytes = 0;            // 设备端输出缓冲的字节数；0 = 不设上限（CPU 直接写进调用方的缓冲）
  size_t maxLoad = 0;             // 设备端配装参数缓冲能放的配装数；0 = 不设上限
  // 第 9 块之三：每次内核调用的时限 = toBaseMs + 场数 × toPerSortieUs / 1000（只对显卡后端；toBaseMs <= 0 = 不设时限）。9c-2：每场 50 -> 100 µs（见 README）
  double toBaseMs = 20000, toPerSortieUs = 100;
  KcFault fault;                  // 故障注入（测试用）
  virtual ~Backend() {}

  // 单次内核调用能容纳的场数
  size_t capacity(int full) const { return outBytes ? outBytes / (kcStride(full) * 4) : SIZE_MAX; }
  bool closed() const { return closed_.load(); }
  // 显卡上有调用超时（之后这个后端不再把活交给显卡，设备对象也不再释放，见文件头）
  bool hung() const { return hung_.load(); }
  // 设备对象的释放到了哪一步（9c-2，stats 用）：0 还没关 / 1 释放排在设备线程上手头的活后面 / 2 已释放 / 3 超时过、故意不释放（泄漏）
  int releaseState() const { return relState_->load(); }
  KcFallbackInfo fallbackInfo() { std::lock_guard<std::mutex> lk(fbMu_); return fb_; }
  // 打开成功之后由 kcOpen 调：之后 run 在显卡上失败时改用 cpu 重算（cpu 是同一份地图参数的 CPU 后端；显卡后端才有）
  // 9c-3：cpu_ 只在持 mu_ 时改；不拿锁的 abort / close 经原子指针 cpuRaw_ 读（9c-2 直接读 cpu_，与这里的写是数据竞争）。cpu_ 一旦设上就一直活到析构
  void enableFallback(std::unique_ptr<Backend> cpu) { std::lock_guard<std::timed_mutex> lk(mu_); if (kind != "cpu" && cpu) { cpu_ = std::move(cpu); cpuRaw_.store(cpu_.get()); fallbackOn_ = true; if (cancel_) cpu_->cancel_ = true; } }
  // 打开完成（自检之后）：故障注入从这里开始数 run 的次数
  void arm() { std::lock_guard<std::timed_mutex> lk(mu_); armed_ = true; runNo_ = 0; }
  // 叫停（不拿锁、不释放）：正在等设备线程的调用立刻返回「引擎已关闭」，CPU 上的计算在下一小段停下；之后的调用直接报错。
  // 用在进程退出（js/native.js 在 process 的 'exit' 事件里调 addon.shutdown()）和取消线程池里的打开 / 资格核对（KcCancel）。之后照常 close
  void abort() {
    cancel_ = true;
    if (Backend* c = cpuRaw_.load()) c->cancel_ = true;
    if (dt_) { std::lock_guard<std::mutex> l(dt_->m); dt_->done.notify_all(); }
  }
  bool fallbackEnabled() const { return fallbackOn_; }

  // 返回毫秒（含上传配装参数与读回结果；回退时含显卡上失败的那次与 CPU 重算）；负数 = 失败。calls = 实际发了几次内核调用（> 1 说明自动分块了）
  // allowFallback = false：显卡上失败就报错（自检、资格核对用）
  double run(const float* FP, uint32_t nLoad, uint32_t seed, uint32_t nTrials, uint32_t trial0, int full, uint32_t* out, std::string* errOut = nullptr, uint32_t* callsOut = nullptr, bool allowFallback = true) {
    std::string err; double ms = -1.0; uint32_t calls = 0;
    {
      std::lock_guard<std::timed_mutex> lk(mu_);
      const bool canFallback = allowFallback && fallbackOn_;
      // 回退：这一批用 CPU 重算（覆盖 out 里显卡已经写了的部分），之后一律走 CPU。CPU 重算没完成（被 close 打断）时 stats 不记成「回退成功」（9c-2）
      // slotOnly（9c-3）：只是排队等设备失败（别的引擎占着设备）——只重算这一批，不永久回退，之后的 run 仍试显卡；记在 slotWaits 里
      auto fallback = [&](double t0, bool timedOut, const std::string& why, bool slotOnly) {
        double t1 = nowMs(); std::string e2; uint32_t c2 = 0;
        if (!slotOnly) fbActive_ = true;
        const bool ok = cpu_->run(FP, nLoad, seed, nTrials, trial0, full, out, &e2, &c2) >= 0;
        std::lock_guard<std::mutex> l2(fbMu_);
        if (slotOnly && ok) { fb_.slotWaits++; fb_.slotReason = why; fb_.slotGpuMs = t1 - t0; ms = nowMs() - t0; calls = c2; err.clear(); return; }
        fb_.timedOut = timedOut; fb_.gpuMs = t1 - t0; fb_.lastOk = ok;
        if (ok) { fb_.count++; fb_.active = true; fb_.reason = why; fb_.cpuMs = nowMs() - t1; ms = nowMs() - t0; calls = c2; err.clear(); }
        else { fb_.failures++; fb_.reason = why + "；CPU 重算没有完成: " + e2; fb_.cpuMs = 0; err = "显卡失败（" + why + "）之后 CPU 重算也没有完成: " + e2; }
      };
      if (closed_) err = "引擎已关闭";
      else if (!FP || !out || nLoad < 1 || nTrials < 1) err = "参数超出范围（配装数和场数都至少为 1）";
      else if ((uint64_t)trial0 + nTrials > 0x100000000ull) err = "场次序号超出 32 位";
      else if (fbActive_ && allowFallback) {   // 已经永久回退：直接走 CPU
        double t0 = nowMs(); std::string e;
        if (cpu_->run(FP, nLoad, seed, nTrials, trial0, full, out, &e, &calls) >= 0) { ms = nowMs() - t0; std::lock_guard<std::mutex> l2(fbMu_); fb_.cpuRuns++; }
        else err = e;
      } else if (fbActive_) err = "显卡后端已经失败过、回退到了 CPU（" + fallbackInfoLocked().reason + "）";
      else if (hung_) {   // 9c-2：超时过的后端不再把活交给显卡（自检 / 显式 selfTest 超时也算）
        const std::string why = "显卡后端已挂住（之前一次调用超过了时限，可能还卡在设备线程上）";
        if (canFallback && !cancel_) fallback(nowMs(), false, why, false);
        else err = why + "：这个引擎不再把活交给显卡，请重新打开引擎";
      } else {
        double t0 = nowMs(); bool timedOut = false; runNo_++;
        bool ok = false; slotWait_ = false;
        if (enter(err)) { ok = runChunked(FP, nLoad, seed, nTrials, trial0, full, out, err, calls, timedOut); leave(); }
        if (timedOut) hung_ = true;
        if (ok) ms = nowMs() - t0;
        else if (canFallback && !cancel_) fallback(t0, timedOut, (timedOut ? "超时：" : slotWait_ ? "排队等设备失败：" : "出错：") + err, slotWait_ && !timedOut);
      }
      if (closed_ && !released_) finishClose(0);   // close(waitMs) 没拿到锁时只做了标记：由这次调用收尾（L4）
    }
    if (ms < 0 && errOut) *errOut = err.empty() ? "后端运行失败" : err;
    if (callsOut) *callsOut = calls;
    return ms;
  }
  // 关闭。正在跑的调用会在下一个分块边界（CPU 是下一小段；等设备线程时立刻）停下并报「引擎已关闭」，之后的调用直接报错。
  // 设备对象的释放交给设备线程、排在它手上的活后面（9c-2：不再「等 2 秒没完就当挂住」）；设备线程空闲时等它释放完（最多 10 秒 / waitMs >= 0 时 2 秒）。
  // 超时过（hung）的后端不释放设备对象。waitMs >= 0：最多等这么久拿锁（环境退出时用）；拿不到就只做标记，由持锁的那次 run 退出时或析构时释放
  void close(double waitMs = -1) {
    cancel_ = true;
    if (Backend* c = cpuRaw_.load()) c->cancel_ = true;
    if (dt_) { std::lock_guard<std::mutex> l(dt_->m); dt_->done.notify_all(); }   // 叫醒正在等设备线程的调用
    std::unique_lock<std::timed_mutex> lk(mu_, std::defer_lock);
    if (waitMs < 0) lk.lock();
    else if (!lk.try_lock_for(std::chrono::duration<double, std::milli>(waitMs))) { closed_ = true; return; }
    closed_ = true;
    finishClose(waitMs);
  }
  // 换地图参数（资格核对用：同一个已编译的程序跑多张图）。显卡后端重传 / 重分配地图参数缓冲
  bool setMap(const std::vector<float>& MP, std::string& err) {
    std::lock_guard<std::timed_mutex> lk(mu_);
    if (closed_) { err = "引擎已关闭"; return false; }
    if (hung_) { err = "显卡后端已挂住，不再把活交给显卡"; return false; }
    if (!enter(err)) return false;
    bool ok = replaceMap(MP, err); leave();
    if (ok && cpu_) ok = cpu_->setMap(MP, err);
    return ok;
  }

 protected:
  std::atomic<bool> cancel_{false};
  bool slotWait_ = false;             // 9c-3：这次 run 的显卡调用是因为排队等设备失败而没做成（持 mu_ 时读写）
  std::shared_ptr<KcDevThread> dt_;   // 显卡后端的设备线程（CPU 后端没有）
  std::shared_ptr<KcDevSlot> slot_;   // 显卡后端所在设备的排队槽（同一进程里同一个设备共用）
  virtual bool enter(std::string&) { return true; }   // CUDA：把上下文压到当前线程
  virtual void leave() {}
  virtual bool upload(const float* FP, uint32_t nLoad, std::string& err) = 0;   // 上传一组配装参数（调用方线程）
  // 显卡后端：返回「对已上传的那组配装发一次内核调用并等它算完」的活（在设备线程上跑；只能按值捕获设备对象的句柄，不能捕获 this——超时之后这个对象可能已经不在了）
  virtual std::function<bool(std::string&)> kernelJob(uint32_t nLoad, uint32_t seed, uint32_t nTrials, uint32_t trial0, int full) { (void)nLoad; (void)seed; (void)nTrials; (void)trial0; (void)full; return nullptr; }
  virtual bool readback(uint32_t* dst, size_t words, std::string& err) { (void)dst; (void)words; err = "没有实现读回"; return false; }   // 调用方线程
  virtual bool replaceMap(const std::vector<float>& MP, std::string& err) = 0;
  // 发一次内核调用，把 nLoad * nTrials 场的结果（[配装][场次]）放进 dst；调用方保证放得下。显卡后端的默认做法：设备线程上算（带时限）+ 调用方线程上读回
  virtual bool launch(uint32_t nLoad, uint32_t seed, uint32_t nTrials, uint32_t trial0, int full, uint32_t* dst, std::string& err, bool& timedOut) {
    std::function<bool(std::string&)> job = kernelJob(nLoad, seed, nTrials, trial0, full);
    if (!job || !dt_ || !slot_) { err = "没有设备线程"; return false; }
    // 故障注入：只在打开完成之后（arm）的第 N 次 run 的第一次内核调用上
    if (fault.kind && armed_ && !faultFired_ && (fault.every || runNo_ == fault.at)) {
      if (!fault.every) faultFired_ = true;
      if (fault.kind == 1) job = [](std::string& e) { e = "注入的故障（测试用：模拟驱动报错 / 设备丢失）"; return false; };
      else { const double hms = fault.hangMs; std::function<bool(std::string&)> real = job; job = [hms, real](std::string& e) { std::this_thread::sleep_for(std::chrono::duration<double, std::milli>(hms)); return real(e); }; }
    }
    const double sorties = (double)nLoad * nTrials, limit = toBaseMs > 0 ? toBaseMs + sorties * toPerSortieUs / 1000.0 : 0;
    std::shared_ptr<KcJobState> st = std::make_shared<KcJobState>(); st->postMs = nowMs();
    std::shared_ptr<KcDevThread> d = dt_; std::shared_ptr<KcDevSlot> slot = slot_;
    kcDevPost(*dt_, [d, slot, st, job, limit] {
      std::string e; bool ok = false, slotTimeout = false;
      { std::lock_guard<std::mutex> l(d->m); st->picked = true; } d->done.notify_all();
      // 9c-3 复审 L3：拿到的槽一定还回去（job 抛异常时也还），异常变成这次调用的错误，不让槽永远 busy
      struct SlotGuard { KcDevSlot* s = nullptr; ~SlotGuard() { if (s) kcSlotRelease(*s); } } guard;
      try {
        if (kcSlotAcquire(*slot, limit, st->abandoned, e, slotTimeout)) {
          guard.s = slot.get();
          { std::lock_guard<std::mutex> l(d->m); st->phase = 1; st->startMs = nowMs(); } d->done.notify_all();   // 时限从这里起算
          if (st->abandoned) e = "调用方已经不等了"; else ok = job(e);
        }
      } catch (const std::exception& x) { ok = false; try { e = std::string("设备线程上的异常: ") + x.what(); } catch (...) {} }
      catch (...) { ok = false; try { e = "设备线程上的异常"; } catch (...) {} }
      if (guard.s) { kcSlotRelease(*guard.s); guard.s = nullptr; }
      { std::lock_guard<std::mutex> l(d->m); st->ok = ok; st->err = e; st->slotFail = slotTimeout; st->phase = 2; } d->done.notify_all();
    });
    const int r = kcDevWait(*dt_, *st, limit, &cancel_);
    if (r < 0) { st->abandoned = true; err = "引擎已关闭"; return false; }   // 关闭 / 叫停：不等、也不当作挂住（释放排在这件活后面，见 close）
    if (r == 0) { st->abandoned = true; timedOut = true; char b[160]; std::snprintf(b, sizeof b, "内核调用超过时限 %.0f ms（%.0f 场；时限 = %.0f ms + 每场 %.1f µs）", limit, sorties, toBaseMs, toPerSortieUs); err = b; return false; }
    if (!st->ok) { err = st->err.empty() ? "内核调用失败" : st->err; if (st->slotFail) slotWait_ = true; return false; }
    return readback(dst, (size_t)nLoad * nTrials * kcStride(full), err);
  }
  virtual void release() = 0;   // 幂等；在调用方线程上释放（CPU 后端、构造到一半失败、没有设备线程时用）
  // 显卡后端：把设备对象的句柄交给一件在设备线程上做的「释放」活（成员随即清空，不捕获 this）；返回空 = 没有要释放的
  virtual std::function<void()> releaseJob() { return nullptr; }

 private:
  std::timed_mutex mu_; std::atomic<bool> closed_{false}, hung_{false}; std::vector<uint32_t> tmp_;
  std::unique_ptr<Backend> cpu_; std::atomic<Backend*> cpuRaw_{nullptr}; bool fallbackOn_ = false, fbActive_ = false, faultFired_ = false, armed_ = false, released_ = false; uint32_t runNo_ = 0;
  std::mutex fbMu_; KcFallbackInfo fb_;
  std::shared_ptr<std::atomic<int>> relState_ = std::make_shared<std::atomic<int>>(0);
  KcFallbackInfo fallbackInfoLocked() { std::lock_guard<std::mutex> lk(fbMu_); return fb_; }

  // 持有 mu_ 时调：释放（只做一次）
  void finishClose(double waitMs) {
    if (released_) return;
    released_ = true;
    if (cpu_) cpu_->close();
    tmp_.clear(); tmp_.shrink_to_fit();
    if (!dt_) { release(); *relState_ = 2; return; }
    if (hung_) *relState_ = 3;
    else {
      const bool idle = kcDevIdle(*dt_);
      std::function<void()> rj = releaseJob();
      if (!rj) *relState_ = 2;
      else {
        std::shared_ptr<KcJobState> st = std::make_shared<KcJobState>(); std::shared_ptr<KcDevThread> d = dt_; std::shared_ptr<std::atomic<int>> rs = relState_;
        *relState_ = 1;
        kcDevPost(*dt_, [d, st, rj, rs] { rj(); *rs = 2; { std::lock_guard<std::mutex> l(d->m); st->phase = 2; } d->done.notify_all(); });
        if (idle) {   // 设备线程空闲：等它释放完（正常的 close 是同步的）；手上有活（很长的调用）时不等，释放排在它后面
          std::unique_lock<std::mutex> l(d->m);
          d->done.wait_for(l, std::chrono::duration<double, std::milli>(waitMs < 0 ? 10000.0 : 2000.0), [&] { return st->phase >= 2; });
        }
      }
    }
    std::lock_guard<std::mutex> l(dt_->m); dt_->quit = true; dt_->cv.notify_all();
  }

  bool runChunked(const float* FP, uint32_t nLoad, uint32_t seed, uint32_t nTrials, uint32_t trial0, int full, uint32_t* out, std::string& err, uint32_t& calls, bool& timedOut) {
    const size_t stride = kcStride(full), cap = capacity(full);
    const size_t lc = std::min<size_t>(nLoad, std::min<size_t>(maxLoad ? maxLoad : SIZE_MAX, cap));   // 每块的配装数（通常 = 全部）
    const size_t tc = std::min<size_t>(nTrials, cap / lc);                                           // 每块的场数
    for (size_t l0 = 0; l0 < nLoad; l0 += lc) {
      const uint32_t nl = (uint32_t)std::min<size_t>(lc, nLoad - l0);
      if (cancel_) { err = "引擎已关闭"; return false; }
      // 9c-3 复审 L2：上传是调用方线程上不计时限的同步拷贝。同一块卡上另一件已经超时、超出的时长不短于这一块的时限时，不再上传（真挂住时同步拷贝可能卡住），
      // 直接当作「排队等设备失败」：这一批改用 CPU（只这一批，见 run 的 slotOnly），之后的 run 仍先试显卡
      if (slot_ && toBaseMs > 0) {
        const double lim = toBaseMs + (double)nl * std::min<size_t>(tc, nTrials) * toPerSortieUs / 1000.0;
        std::lock_guard<std::mutex> lk(slot_->m);
        if (kcSlotHolderOverdue(*slot_, lim, nowMs())) { err = "同一块显卡上另一个引擎的调用超过了它的时限、一直占着设备（可能挂住），这一批不再上传"; slotWait_ = true; return false; }
      }
      if (!upload(FP + l0 * L_N, nl, err)) return false;   // 同一组配装的各个场次块共用一次上传
      for (size_t t0 = 0; t0 < nTrials; t0 += tc) {
        if (cancel_) { err = "引擎已关闭"; return false; }
        const uint32_t nt = (uint32_t)std::min<size_t>(tc, nTrials - t0);
        // 这一块在最终结果里连续（只有一个配装，或者覆盖了全部场次）就直接读到位；否则先读进临时缓冲，再按配装拆开
        const bool direct = nl == 1 || nt == nTrials;
        uint32_t* dst = out + (l0 * nTrials + t0) * stride;
        if (!direct) { tmp_.resize((size_t)nl * nt * stride); dst = tmp_.data(); }
        if (!launch(nl, seed, nt, trial0 + (uint32_t)t0, full, dst, err, timedOut)) return false;
        calls++;
        if (!direct) for (uint32_t l = 0; l < nl; l++) std::memcpy(out + ((l0 + l) * nTrials + t0) * stride, dst + (size_t)l * nt * stride, (size_t)nt * stride * 4);
      }
    }
    return true;
  }
};

// ---------------------------------------------------------------- CPU
class CpuBackend : public Backend {
  std::vector<float> mp_; const float* fp_ = nullptr;
 public:
  CpuBackend(const std::vector<float>& MP, int nThreads) : mp_(MP) {
    kind = "cpu"; threads = std::max(1, std::min(256, nThreads));
    name = threads <= 1 ? "CPU 单线程 (MSVC)" : ("CPU " + std::to_string(threads) + " 线程 (MSVC)");
  }
  ~CpuBackend() override { close(); }
 protected:
  bool upload(const float* FP, uint32_t, std::string&) override { fp_ = FP; return true; }
  bool replaceMap(const std::vector<float>& MP, std::string&) override { mp_ = MP; return true; }
  bool launch(uint32_t nLoad, uint32_t seed, uint32_t nTrials, uint32_t trial0, int full, uint32_t* dst, std::string& err, bool&) override {
    // 各线程从同一个计数器领 64 场一段的活：各场耗时差别很大（第一战就撤退的和打到 Boss 夜战的），平均切分会让线程忙闲不均
    const size_t total = (size_t)nLoad * nTrials, grain = 64; std::atomic<size_t> next{0};
    const float* FP = fp_; const float* MP = mp_.data();
    auto work = [&] {
      u32 o[K_OUT];
      for (;;) {
        if (cancel_.load(std::memory_order_relaxed)) return;
        size_t g0 = next.fetch_add(grain); if (g0 >= total) return;
        size_t g1 = std::min(total, g0 + grain);
        for (size_t g = g0; g < g1; g++) {
          size_t l = g / nTrials; uint32_t t = (uint32_t)(g - l * nTrials);
          if (full == 2) k_sim_rep(FP + l * L_N, MP, seed, trial0 + t, dst + g * (K_OUT + K_REP), dst + g * (K_OUT + K_REP) + K_OUT);
          else if (full) k_sim_one(FP + l * L_N, MP, seed, trial0 + t, dst + g * K_OUT);
          else { k_sim_one(FP + l * L_N, MP, seed, trial0 + t, o); dst[g] = o[0]; }
        }
      }
    };
    size_t n = std::min<size_t>((size_t)threads, (total + grain - 1) / grain);   // 活少就少起线程
    std::vector<std::thread> th;
    try { for (size_t i = 1; i < n; i++) th.emplace_back(work); } catch (...) {}   // 起不了那么多线程就少用几个，结果不变
    work();
    for (auto& t : th) t.join();
    if (cancel_) { err = "引擎已关闭"; return false; }
    return true;
  }
  void release() override {}
};

// ---------------------------------------------------------------- OpenCL（含二进制缓存）
#define KC_CL_DEVICE_MAX_MEM_ALLOC_SIZE 0x1010
#define KC_CL_DEVICE_HOST_UNIFIED_MEMORY 0x1035
static inline std::string kcClErr(const char* what, cl_int e) { return std::string(what) + "失败（OpenCL 错误 " + std::to_string(e) + "）"; }

// 这次打开是怎么得到可执行程序的
struct ClCacheInfo {
  std::string status;   // "hit" 命中缓存 | "compiled" 没有缓存，现场编译 | "recompiled" 缓存不能用，现场重编并覆盖 | "off" 没用缓存
  std::string file, note;                 // 缓存文件；note = 缓存为什么没用上 / 为什么没存成
  double loadMs = 0, buildMs = 0, saveMs = 0;   // 从缓存加载（含失败的尝试）/ 从源码编译 / 取出二进制并存盘
  size_t binBytes = 0;
};
struct ClOpenOpts {
  std::string options;            // 编译选项。正式用法保持空串：内核已经不依赖严格除法选项
  std::string cacheDir;           // 空 = 不用缓存
  size_t maxOutBytes = 0;         // 0 = 默认
  std::string srcPrefix;          // 加在源码最前面的一行（bench 用一个随机宏绕过驱动自己的编译缓存，量真实的首次编译）
  const std::atomic<bool>* cancel = nullptr;   // 9c-2：变成 true 时不再编译（编译前后各看一次；驱动的编译本身打断不了）
};
struct ClBinHeader { uint32_t magic, version; uint64_t key, size, sum; };   // 缓存文件 = 这个头 + 驱动给的二进制
static const uint32_t KC_CLBIN_MAGIC = 0x424c434bu, KC_CLBIN_VERSION = 1;    // "KCLB"

class ClBackend : public Backend {
  ClApi& cl_; cl_device_id dev_ = nullptr; cl_context ctx_ = nullptr; cl_command_queue q_ = nullptr; cl_program prog_ = nullptr; cl_kernel k_ = nullptr;
  cl_mem out_ = nullptr, fp_ = nullptr, mp_ = nullptr;
  explicit ClBackend(ClApi& cl) : cl_(cl) { kind = "cl"; }

  // 缓存的键 = 平台名 + 设备名 + 驱动版本 + 编译选项 + 内核源码（交给驱动的那份）的哈希：任何一项变了就是另一个文件
  static uint64_t cacheKey(const ClDev& d, const std::string& options, const std::string& src) {
    uint64_t h = kcFnv64("kcsim-clbin", 11);
    for (const std::string* s : {&d.platName, &d.name, &d.driver, &options, &src}) { uint64_t n = s->size(); h = kcFnv64(&n, sizeof n, h); h = kcFnv64(s->data(), s->size(), h); }
    return h;
  }
  void dropProgram() { if (k_) cl_.ReleaseKernel(k_); if (prog_) cl_.ReleaseProgram(prog_); k_ = nullptr; prog_ = nullptr; }

  // 试着从缓存文件得到程序。文件头（魔数 / 键 / 长度 / 校验和）先在我们这边验，坏文件不交给驱动；驱动不认（比如换了驱动但版本号没变）也算失败
  bool loadCached(const std::string& file, uint64_t key, const std::string& options, std::string& why) {
    std::string raw; if (!kcReadFile(file, raw)) { why = "读不到缓存文件"; return false; }
    ClBinHeader h; if (raw.size() < sizeof h) { why = "缓存文件太短"; return false; }
    std::memcpy(&h, raw.data(), sizeof h);
    if (h.magic != KC_CLBIN_MAGIC || h.version != KC_CLBIN_VERSION || h.key != key) { why = "缓存文件头不对"; return false; }
    if (h.size != raw.size() - sizeof h || h.size == 0) { why = "缓存文件长度不对"; return false; }
    if (h.sum != kcFnv64(raw.data() + sizeof h, (size_t)h.size)) { why = "缓存文件校验和不对"; return false; }
    size_t bsz = (size_t)h.size; const unsigned char* bp = (const unsigned char*)raw.data() + sizeof h; cl_int bst = 0, e = 0;
    prog_ = cl_.CreateProgramWithBinary(ctx_, 1, &dev_, &bsz, &bp, &bst, &e);
    if (e || bst || !prog_) { why = "驱动不接受缓存的二进制（错误 " + std::to_string(e ? e : bst) + "）"; dropProgram(); return false; }
    e = cl_.BuildProgram(prog_, 1, &dev_, options.c_str(), nullptr, nullptr);
    if (e) { why = "缓存的二进制构建失败（错误 " + std::to_string(e) + "）"; dropProgram(); return false; }
    k_ = cl_.CreateKernel(prog_, "run", &e);
    if (e || !k_) { why = "缓存的二进制里没有入口 run（错误 " + std::to_string(e) + "）"; dropProgram(); return false; }
    cache.binBytes = bsz; return true;
  }
  bool saveCache(const std::string& dir, const std::string& file, uint64_t key, std::string& why) {
    size_t bsz = 0; if (cl_.GetProgramInfo(prog_, CL_PROGRAM_BINARY_SIZES, sizeof bsz, &bsz, nullptr) != 0 || bsz == 0) { why = "取不到编译结果的大小"; return false; }
    std::vector<unsigned char> bin(bsz); unsigned char* bp = bin.data();
    if (cl_.GetProgramInfo(prog_, CL_PROGRAM_BINARIES, sizeof bp, &bp, nullptr) != 0) { why = "取不到编译结果"; return false; }
    ClBinHeader h; h.magic = KC_CLBIN_MAGIC; h.version = KC_CLBIN_VERSION; h.key = key; h.size = bsz; h.sum = kcFnv64(bin.data(), bsz);
    kcMkdirs(dir); cache.binBytes = bsz;
    if (!kcWriteFileAtomic(file, &h, sizeof h, bin.data(), bsz)) { why = "写不了缓存文件 " + file; return false; }
    kcPruneCache(dir, KC_CACHE_KEEP);
    return true;
  }

 public:
  ClCacheInfo cache;
  ~ClBackend() override { close(); }

  static std::unique_ptr<ClBackend> create(ClApi& cl, const ClDev& d, const std::string& srcIn, const std::vector<float>& MP, const ClOpenOpts& o, std::string& err) {
    std::unique_ptr<ClBackend> be(new ClBackend(cl)); ClBackend& b = *be;
    b.name = "OpenCL " + kcTrim(d.name); b.dev_ = d.dev; b.maxLoad = KC_MAX_LOAD;
    if (srcIn.empty()) { err = "内核源码是空的"; return nullptr; }
    std::string src = srcIn; for (char& c : src) if ((unsigned char)c >= 0x80) c = '?';   // 源码里的中文注释：有的驱动遇到非 ASCII 字节会报错
    if (!o.srcPrefix.empty()) src = o.srcPrefix + "\n" + src;
    cl_int e = 0;
    b.ctx_ = cl.CreateContext(nullptr, 1, &d.dev, nullptr, nullptr, &e); if (e || !b.ctx_) { err = kcClErr("建上下文", e); return nullptr; }
    b.q_ = cl.CreateCommandQueue(b.ctx_, d.dev, 0, &e); if (e || !b.q_) { err = kcClErr("建命令队列", e); return nullptr; }

    const bool useCache = !o.cacheDir.empty(); bool hadFile = false; const uint64_t key = cacheKey(d, o.options, src);
    auto cancelled = [&] { return o.cancel && o.cancel->load(); };
    if (useCache) {
      b.cache.file = o.cacheDir + "\\" + kcHex64(key) + ".clbin";
      hadFile = GetFileAttributesW(kcWide(b.cache.file).c_str()) != INVALID_FILE_ATTRIBUTES;
      if (hadFile && !cancelled()) { double t0 = nowMs(); bool ok = b.loadCached(b.cache.file, key, o.options, b.cache.note); b.cache.loadMs = nowMs() - t0; if (ok) b.cache.status = "hit"; }
    }
    if (cancelled()) { err = "打开被取消（进程要退出）"; return nullptr; }
    if (!b.k_) {   // 没有缓存 / 缓存不能用：从源码编译，并把结果（重新）存盘
      const char* sp = src.c_str(); size_t sl = src.size(); double t0 = nowMs();
      b.prog_ = cl.CreateProgramWithSource(b.ctx_, 1, &sp, &sl, &e); if (e || !b.prog_) { err = kcClErr("建程序", e); return nullptr; }
      e = cl.BuildProgram(b.prog_, 1, &d.dev, o.options.c_str(), nullptr, nullptr); b.cache.buildMs = nowMs() - t0;
      if (cancelled()) { err = "打开被取消（进程要退出；驱动的编译本身打断不了，等它编完才停下）"; return nullptr; }
      if (e) {
        std::vector<char> log(1 << 16, 0); cl.GetProgramBuildInfo(b.prog_, d.dev, CL_PROGRAM_BUILD_LOG, log.size() - 1, log.data(), nullptr);
        err = kcClErr("编译内核", e) + "\n" + std::string(log.data()).substr(0, 4000); return nullptr;
      }
      b.k_ = cl.CreateKernel(b.prog_, "run", &e); if (e || !b.k_) { err = kcClErr("找入口 run ", e); return nullptr; }
      b.cache.status = !useCache ? "off" : hadFile ? "recompiled" : "compiled";
      if (useCache) { double t1 = nowMs(); std::string why; if (!b.saveCache(o.cacheDir, b.cache.file, key, why)) b.cache.note += (b.cache.note.empty() ? "" : "；") + why; b.cache.saveMs = nowMs() - t1; }
    }

    // 输出缓冲不能超过设备允许的单块大小（核显上这个值可能比默认的 64 MB 小）
    size_t want = o.maxOutBytes ? o.maxOutBytes : KC_DEFAULT_OUT_BYTES; cl_ulong maxAlloc = 0;
    if (cl.GetDeviceInfo(d.dev, KC_CL_DEVICE_MAX_MEM_ALLOC_SIZE, sizeof maxAlloc, &maxAlloc, nullptr) == 0 && maxAlloc > 0 && want > maxAlloc) want = (size_t)maxAlloc;
    b.outBytes = std::max(KC_MIN_OUT_BYTES, std::min(KC_MAX_OUT_BYTES, want)) & ~(size_t)3;
    b.out_ = cl.CreateBuffer(b.ctx_, CL_MEM_WRITE_ONLY, b.outBytes, nullptr, &e); if (e || !b.out_) { err = kcClErr("分配输出缓冲", e); return nullptr; }
    b.fp_ = cl.CreateBuffer(b.ctx_, CL_MEM_READ_ONLY, KC_MAX_LOAD * L_N * 4, nullptr, &e); if (e || !b.fp_) { err = kcClErr("分配配装参数缓冲", e); return nullptr; }
    b.mp_ = cl.CreateBuffer(b.ctx_, CL_MEM_READ_ONLY, std::max<size_t>(4, MP.size() * 4), nullptr, &e); if (e || !b.mp_) { err = kcClErr("分配地图参数缓冲", e); return nullptr; }
    if (!MP.empty()) { e = cl.EnqueueWriteBuffer(b.q_, b.mp_, 1, 0, MP.size() * 4, MP.data(), 0, nullptr, nullptr); if (e) { err = kcClErr("上传地图参数", e); return nullptr; } }   // 地图参数每张图上传一次
    e = cl.SetKernelArg(b.k_, 0, sizeof b.out_, &b.out_) | cl.SetKernelArg(b.k_, 1, sizeof b.fp_, &b.fp_) | cl.SetKernelArg(b.k_, 2, sizeof b.mp_, &b.mp_);
    if (e) { err = kcClErr("设置内核参数", e); return nullptr; }
    b.mpBytes_ = std::max<size_t>(4, MP.size() * 4);
    { char kb[64]; std::snprintf(kb, sizeof kb, "cl:%p", (void*)d.dev); b.slot_ = kcDevSlot(kb); }
    try { b.dt_ = kcStartDevThread(); } catch (...) { err = "起不了设备线程"; return nullptr; }
    return be;
  }

 protected:
  size_t mpBytes_ = 0;
  bool upload(const float* FP, uint32_t nLoad, std::string& err) override {
    // 阻塞写：返回后驱动不再碰 FP，调用方可以立刻释放 / 改写它
    cl_int e = cl_.EnqueueWriteBuffer(q_, fp_, 1, 0, (size_t)nLoad * L_N * 4, FP, 0, nullptr, nullptr);
    if (e) { err = kcClErr("上传配装参数", e); return false; } return true;
  }
  std::function<bool(std::string&)> kernelJob(uint32_t nLoad, uint32_t seed, uint32_t nTrials, uint32_t trial0, int full) override {
    ClApi* cl = &cl_; cl_command_queue q = q_; cl_kernel k = k_;   // 只按值捕获句柄（见基类）
    return [cl, q, k, nLoad, seed, nTrials, trial0, full](std::string& err) {
      const size_t total = (size_t)nLoad * nTrials, g = (total + 255) / 256 * 256; cl_uint f = (cl_uint)full;   // 工作项凑成 256 的倍数，多出来的在内核里直接返回
      uint32_t sd = seed, nt = nTrials, nl = nLoad, t0 = trial0;
      cl_int e = cl->SetKernelArg(k, 3, 4, &sd) | cl->SetKernelArg(k, 4, 4, &nt) | cl->SetKernelArg(k, 5, 4, &nl) | cl->SetKernelArg(k, 6, 4, &t0) | cl->SetKernelArg(k, 7, 4, &f);
      if (e) { err = kcClErr("设置内核参数", e); return false; }
      e = cl->EnqueueNDRangeKernel(q, k, 1, nullptr, &g, nullptr, 0, nullptr, nullptr); if (e) { err = kcClErr("提交内核", e); return false; }
      e = cl->Finish(q); if (e) { err = kcClErr("等内核算完", e); return false; }
      return true;
    };
  }
  bool readback(uint32_t* dst, size_t words, std::string& err) override {
    cl_int e = cl_.EnqueueReadBuffer(q_, out_, 1, 0, words * 4, dst, 0, nullptr, nullptr); if (e) { err = kcClErr("读回结果", e); return false; }
    return true;
  }
  bool replaceMap(const std::vector<float>& MP, std::string& err) override {
    const size_t need = std::max<size_t>(4, MP.size() * 4); cl_int e = 0;
    if (need > mpBytes_) {
      cl_mem nb = cl_.CreateBuffer(ctx_, CL_MEM_READ_ONLY, need, nullptr, &e); if (e || !nb) { err = kcClErr("分配地图参数缓冲", e); return false; }
      cl_.ReleaseMemObject(mp_); mp_ = nb; mpBytes_ = need;
      e = cl_.SetKernelArg(k_, 2, sizeof mp_, &mp_); if (e) { err = kcClErr("设置内核参数", e); return false; }
    }
    if (!MP.empty()) { e = cl_.EnqueueWriteBuffer(q_, mp_, 1, 0, MP.size() * 4, MP.data(), 0, nullptr, nullptr); if (e) { err = kcClErr("上传地图参数", e); return false; } }
    return true;
  }
  void release() override {
    if (q_) cl_.Finish(q_);
    for (cl_mem* m : {&out_, &fp_, &mp_}) { if (*m) cl_.ReleaseMemObject(*m); *m = nullptr; }
    dropProgram();
    if (q_) cl_.ReleaseCommandQueue(q_); q_ = nullptr;
    if (ctx_) cl_.ReleaseContext(ctx_); ctx_ = nullptr;
  }
  std::function<void()> releaseJob() override {
    if (!ctx_ && !q_) return nullptr;
    ClApi* cl = &cl_; cl_command_queue q = q_; cl_kernel k = k_; cl_program p = prog_; cl_context c = ctx_; cl_mem o = out_, f = fp_, m = mp_;
    q_ = nullptr; k_ = nullptr; prog_ = nullptr; ctx_ = nullptr; out_ = fp_ = mp_ = nullptr;
    return [cl, q, k, p, c, o, f, m] {
      if (q) cl->Finish(q);
      for (cl_mem x : {o, f, m}) if (x) cl->ReleaseMemObject(x);
      if (k) cl->ReleaseKernel(k);
      if (p) cl->ReleaseProgram(p);
      if (q) cl->ReleaseCommandQueue(q);
      if (c) cl->ReleaseContext(c);
    };
  }
};

// ---------------------------------------------------------------- CUDA（预编译映像）
class CuBackend : public Backend {
  CuApi& cu_; CuExt& cux_; CUcontext ctx_ = nullptr; CUmodule mod_ = nullptr; CUfunction fn_ = nullptr; CUdeviceptr out_ = 0, fp_ = 0, mp_ = 0;
  CuBackend(CuApi& cu, CuExt& cux) : cu_(cu), cux_(cux) { kind = "cuda"; }
 public:
  double loadMs = 0;   // 映像加载耗时
  ~CuBackend() override { close(); }

  static std::unique_ptr<CuBackend> create(CuApi& cu, CuExt& cux, int devIndex, const std::string& imagePath, const std::vector<float>& MP, size_t maxOutBytes, std::string& err) {
    std::unique_ptr<CuBackend> be(new CuBackend(cu, cux)); CuBackend& b = *be;
    CUdevice dev; CUresult r = cu.DeviceGet(&dev, devIndex); if (r) { err = std::string("没有这个 CUDA 设备: ") + cu.err(r); return nullptr; }
    char nm[256] = {0}; cu.DeviceGetName(nm, sizeof nm, dev); b.name = "CUDA " + kcTrim(nm); b.maxLoad = KC_MAX_LOAD;
    std::string img; if (imagePath.empty() || !kcReadFile(imagePath, img) || img.empty()) { err = "读不到 CUDA 映像 " + imagePath; return nullptr; }
    img.push_back('\0');
    r = cu.CtxCreate_v2(&b.ctx_, 0, dev); if (r) { b.ctx_ = nullptr; err = std::string("CUDA 建上下文失败: ") + cu.err(r); return nullptr; }
    // 新建的上下文留在当前线程上；立刻弹出来，之后一律「用的时候压、用完弹」，这样任何线程都能用它
    CUcontext dummy = nullptr; cux.CtxPopCurrent_v2(&dummy);
    if (!b.enter(err)) return nullptr;
    bool ok = false;
    do {
      double t0 = nowMs(); r = cu.ModuleLoadData(&b.mod_, img.data()); b.loadMs = nowMs() - t0;
      if (r) { b.mod_ = nullptr; err = std::string("CUDA 映像加载失败: ") + cu.err(r); break; }
      r = cu.ModuleGetFunction(&b.fn_, b.mod_, "run"); if (r) { err = std::string("CUDA 映像里没有入口 run: ") + cu.err(r); break; }
      b.outBytes = std::max(KC_MIN_OUT_BYTES, std::min(KC_MAX_OUT_BYTES, maxOutBytes ? maxOutBytes : KC_DEFAULT_OUT_BYTES)) & ~(size_t)3;
      r = cu.MemAlloc_v2(&b.out_, b.outBytes); if (r) { b.out_ = 0; err = std::string("CUDA 分配输出缓冲失败: ") + cu.err(r); break; }
      r = cu.MemAlloc_v2(&b.fp_, KC_MAX_LOAD * L_N * 4); if (r) { b.fp_ = 0; err = std::string("CUDA 分配配装参数缓冲失败: ") + cu.err(r); break; }
      r = cu.MemAlloc_v2(&b.mp_, std::max<size_t>(4, MP.size() * 4)); if (r) { b.mp_ = 0; err = std::string("CUDA 分配地图参数缓冲失败: ") + cu.err(r); break; }
      if (!MP.empty()) { r = cu.MemcpyHtoD_v2(b.mp_, MP.data(), MP.size() * 4); if (r) { err = std::string("CUDA 上传地图参数失败: ") + cu.err(r); break; } }
      b.mpBytes_ = std::max<size_t>(4, MP.size() * 4);
      b.slot_ = kcDevSlot("cuda:" + std::to_string(devIndex));
      try { b.dt_ = kcStartDevThread(); } catch (...) { err = "起不了设备线程"; break; }
      ok = true;
    } while (false);
    b.leave();
    if (!ok) return nullptr;   // be 析构时 close() -> release() 会把已经分配的东西收掉
    return be;
  }

 protected:
  size_t mpBytes_ = 0;
  bool enter(std::string& err) override { CUresult r = cux_.CtxPushCurrent_v2(ctx_); if (r) { err = std::string("CUDA 切换上下文失败: ") + cu_.err(r); return false; } return true; }
  void leave() override { CUcontext dummy = nullptr; cux_.CtxPopCurrent_v2(&dummy); }
  bool upload(const float* FP, uint32_t nLoad, std::string& err) override {
    CUresult r = cu_.MemcpyHtoD_v2(fp_, FP, (size_t)nLoad * L_N * 4); if (r) { err = std::string("CUDA 上传配装参数失败: ") + cu_.err(r); return false; } return true;
  }
  std::function<bool(std::string&)> kernelJob(uint32_t nLoad, uint32_t seed, uint32_t nTrials, uint32_t trial0, int full) override {
    CuApi* cu = &cu_; CuExt* cux = &cux_; CUcontext ctx = ctx_; CUfunction fn = fn_; CUdeviceptr po = out_, pf = fp_, pm = mp_;   // 只按值捕获句柄（见基类）
    return [cu, cux, ctx, fn, po, pf, pm, nLoad, seed, nTrials, trial0, full](std::string& err) {
      CUresult r = cux->CtxPushCurrent_v2(ctx); if (r) { err = std::string("CUDA 切换上下文失败: ") + cu->err(r); return false; }
      const size_t total = (size_t)nLoad * nTrials; unsigned f = (unsigned)full;
      CUdeviceptr a0 = po, a1 = pf, a2 = pm; uint32_t sd = seed, nt = nTrials, nl = nLoad, t0 = trial0; void* args[8] = {&a0, &a1, &a2, &sd, &nt, &nl, &t0, &f};
      r = cu->LaunchKernel(fn, (unsigned)((total + 255) / 256), 1, 1, 256, 1, 1, 0, nullptr, args, nullptr);
      if (r) err = std::string("CUDA 提交内核失败: ") + cu->err(r);
      else { r = cu->CtxSynchronize(); if (r) err = std::string("CUDA 等内核算完失败: ") + cu->err(r); }
      CUcontext dummy = nullptr; cux->CtxPopCurrent_v2(&dummy);
      return r == 0;
    };
  }
  bool readback(uint32_t* dst, size_t words, std::string& err) override {
    CUresult r = cu_.MemcpyDtoH_v2(dst, out_, words * 4);
    if (r) { err = std::string("CUDA 读回结果失败: ") + cu_.err(r); return false; }
    return true;
  }
  bool replaceMap(const std::vector<float>& MP, std::string& err) override {
    const size_t need = std::max<size_t>(4, MP.size() * 4); CUresult r;
    if (need > mpBytes_) {
      CUdeviceptr nb = 0; r = cu_.MemAlloc_v2(&nb, need); if (r) { err = std::string("CUDA 分配地图参数缓冲失败: ") + cu_.err(r); return false; }
      cu_.MemFree_v2(mp_); mp_ = nb; mpBytes_ = need;
    }
    if (!MP.empty()) { r = cu_.MemcpyHtoD_v2(mp_, MP.data(), MP.size() * 4); if (r) { err = std::string("CUDA 上传地图参数失败: ") + cu_.err(r); return false; } }
    return true;
  }
  void release() override {
    if (!ctx_) return;
    std::string e;
    if (enter(e)) {
      for (CUdeviceptr* p : {&out_, &fp_, &mp_}) { if (*p) cu_.MemFree_v2(*p); *p = 0; }
      if (mod_) cu_.ModuleUnload(mod_);
      leave();
    }
    mod_ = nullptr; fn_ = nullptr; cu_.CtxDestroy_v2(ctx_); ctx_ = nullptr;
  }
  std::function<void()> releaseJob() override {
    if (!ctx_) return nullptr;
    CuApi* cu = &cu_; CuExt* cux = &cux_; CUcontext c = ctx_; CUmodule mod = mod_; CUdeviceptr a = out_, f = fp_, m = mp_;
    ctx_ = nullptr; mod_ = nullptr; fn_ = nullptr; out_ = fp_ = mp_ = 0;
    return [cu, cux, c, mod, a, f, m] {
      if (cux->CtxPushCurrent_v2(c) == 0) {
        for (CUdeviceptr p : {a, f, m}) if (p) cu->MemFree_v2(p);
        if (mod) cu->ModuleUnload(mod);
        CUcontext dummy = nullptr; cux->CtxPopCurrent_v2(&dummy);
      }
      cu->CtxDestroy_v2(c);
    };
  }
};

// ---------------------------------------------------------------- 候选、自检、自动选择
struct Candidate {
  std::string spec, kind, name, platform, driver;   // spec = open 时写的后端名：cuda / cuda:1 / cl:设备名 / cpu:8
  std::string devId;                                // 9c-3：区分同型号多块卡的标识（PCI 位置 / UUID；OpenCL 取不到时是「同名第 N 个」），进资格核对缓存的键
  bool gpu = true, integrated = false;              // integrated = 核显（与主机共用内存）
  bool inAuto = true;                               // 'auto' 会不会试它（OpenCL 的 CPU 设备不试）
  int cuIndex = -1, threads = 0; ClDev cl;
};
// 全部候选，按 'auto' 的尝试顺序：CUDA -> OpenCL 独显 -> OpenCL 核显 -> CPU 多线程（-> OpenCL 的 CPU 设备，只列出不自动选）
static inline std::vector<Candidate> kcCandidates(int cpuThreads) {
  KcApis& a = kcApis(); std::vector<Candidate> out;
  if (a.cuOk) {
    int n = 0; a.cu.DeviceGetCount(&n);
    for (int i = 0; i < n; i++) {
      CUdevice d; if (a.cu.DeviceGet(&d, i)) continue; char nm[256] = {0}; a.cu.DeviceGetName(nm, sizeof nm, d);
      Candidate c; c.kind = "cuda"; c.spec = i == 0 ? "cuda" : "cuda:" + std::to_string(i); c.name = "CUDA " + kcTrim(nm); c.cuIndex = i;
      c.platform = "CUDA"; c.driver = a.cuDriverStr;   // 9c-2：真正的驱动版本（nvcuda.dll 的文件版本）+ CUDA API 版本
      c.devId = kcCudaDevId(a.cu, a.cux, d); if (c.devId.empty()) c.devId = "CUDA 设备序号 " + std::to_string(i);
      out.push_back(c);
    }
  }
  std::vector<Candidate> clCpu;
  if (a.clOk) {
    std::vector<Candidate> disc, integ; std::map<std::string, int> sameName;
    for (ClDev& d : clListDevices(a.cl)) {
      Candidate c; c.kind = "cl"; c.cl = d; c.cl.name = kcTrim(d.name); c.spec = "cl:" + c.cl.name; c.name = "OpenCL " + c.cl.name; c.platform = kcTrim(d.platName); c.driver = kcTrim(d.driver); c.gpu = d.isGpu;
      const int nth = sameName[c.platform + "|" + c.cl.name]++;
      c.devId = kcClDevId(a.cl, d.dev); if (c.devId.empty()) c.devId = "PCI 位置 / UUID 取不到，同一平台同名的第 " + std::to_string(nth + 1) + " 个";
      // 独显 / 核显：问设备是不是和主机共用内存（核显是）；问不到再按名字猜
      cl_uint unified = 0;
      if (a.cl.GetDeviceInfo(d.dev, KC_CL_DEVICE_HOST_UNIFIED_MEMORY, sizeof unified, &unified, nullptr) == 0) c.integrated = unified != 0;
      else c.integrated = d.name.find("Intel") != std::string::npos && d.name.find("Arc") == std::string::npos;
      if (!d.isGpu) { c.inAuto = false; clCpu.push_back(c); } else (c.integrated ? integ : disc).push_back(c);
    }
    out.insert(out.end(), disc.begin(), disc.end()); out.insert(out.end(), integ.begin(), integ.end());
  }
  Candidate c; c.kind = "cpu"; c.threads = cpuThreads > 0 ? cpuThreads : kcDefaultThreads(); c.spec = "cpu:" + std::to_string(c.threads);
  c.name = c.threads <= 1 ? "CPU 单线程 (MSVC)" : ("CPU " + std::to_string(c.threads) + " 线程 (MSVC)"); c.gpu = false; out.push_back(c);
  out.insert(out.end(), clCpu.begin(), clCpu.end());
  return out;
}

// 自检：同一小批在该后端和内置 CPU 单线程目标上各跑一遍，两种输出方式都逐位相同才算过。
// 特意用不为 0 的起始场次和不是 256 倍数的场数：顺带覆盖 trial0 的传递和工作项凑整的边界。
// mismatch（9c-3）：不过的原因是结果与 CPU 不同（true），还是运行失败（出错 / 超时 / 排队等设备失败 / 被叫停，false）——只有前者说明程序本身不对
static inline bool kcSelfTest(Backend& be, const std::vector<float>& MP, const float* FP, uint32_t nLoad, uint32_t nTrials, std::string& why, bool* mismatch = nullptr) {
  const uint32_t seed = 0x5e1f7e57u, trial0 = 12345u; const size_t total = (size_t)nLoad * nTrials;
  std::vector<uint32_t> ref(total * K_OUT), a(total * K_OUT), f(total); std::string e;
  if (mismatch) *mismatch = false;
  kcCpuRef(FP, MP.data(), nLoad, seed, nTrials, trial0, true, ref.data());
  if (be.run(FP, nLoad, seed, nTrials, trial0, true, a.data(), &e, nullptr, false) < 0) { why = "自检运行失败（完整记录）: " + e; return false; }
  size_t bad = 0; for (size_t g = 0; g < total; g++) if (std::memcmp(&a[g * K_OUT], &ref[g * K_OUT], K_OUT * 4) != 0) bad++;
  if (bad) { why = "自检不过: 完整记录 " + std::to_string(total) + " 场里有 " + std::to_string(bad) + " 场与 CPU 单线程目标不同"; if (mismatch) *mismatch = true; return false; }
  if (be.run(FP, nLoad, seed, nTrials, trial0, false, f.data(), &e, nullptr, false) < 0) { why = "自检运行失败（只取标志）: " + e; return false; }
  for (size_t g = 0; g < total; g++) if (f[g] != ref[g * K_OUT]) bad++;
  if (bad) { why = "自检不过: 只取标志 " + std::to_string(total) + " 场里有 " + std::to_string(bad) + " 场与 CPU 单线程目标不同"; if (mismatch) *mismatch = true; return false; }
  // 第 9 块之七（9g）：报告模式（完整记录 + 报告记录）也与 CPU 单线程目标逐位相同，且主记录部分与完整记录逐位相同
  const size_t RS = K_OUT + K_REP; std::vector<uint32_t> rr(total * RS), ra(total * RS);
  kcCpuRef(FP, MP.data(), nLoad, seed, nTrials, trial0, 2, rr.data());
  if (be.run(FP, nLoad, seed, nTrials, trial0, 2, ra.data(), &e, nullptr, false) < 0) { why = "自检运行失败（报告模式）: " + e; return false; }
  for (size_t g = 0; g < total; g++) if (std::memcmp(&ra[g * RS], &rr[g * RS], RS * 4) != 0 || std::memcmp(&ra[g * RS], &ref[g * K_OUT], K_OUT * 4) != 0) bad++;
  if (bad) { why = "自检不过: 报告模式 " + std::to_string(total) + " 场里有 " + std::to_string(bad) + " 场与 CPU 单线程目标不同"; if (mismatch) *mismatch = true; return false; }
  return true;
}

// 9c-2：取消线程池里的打开 / 资格核对（进程退出时 addon.cpp 的 shutdown 调 cancel()）。打开 / 核对期间用到的后端登记在这里，
// cancel() 时逐个 abort()（正在等显卡 / 在 CPU 上算的调用马上停下）；OpenCL 的编译前后看 flag（编译本身打断不了）
struct KcCancel {
  std::atomic<bool> flag{false};
  bool on() const { return flag.load(); }
  void cancel() { flag = true; std::lock_guard<std::mutex> lk(m_); for (Backend* b : live_) b->abort(); }
  void attach(Backend* b) { std::lock_guard<std::mutex> lk(m_); live_.push_back(b); if (flag) b->abort(); }
  void detach(Backend* b) { std::lock_guard<std::mutex> lk(m_); live_.erase(std::remove(live_.begin(), live_.end(), b), live_.end()); }
 private:
  std::mutex m_; std::vector<Backend*> live_;
};
struct KcCancelScope {   // 一个后端在这个作用域里登记在 KcCancel 上
  KcCancel* c; Backend* b;
  KcCancelScope(KcCancel* c_, Backend* b_) : c(c_), b(b_) { if (c && b) c->attach(b); }
  ~KcCancelScope() { if (c && b) c->detach(b); }
  KcCancelScope(const KcCancelScope&) = delete; KcCancelScope& operator=(const KcCancelScope&) = delete;
};

struct OpenOpts {
  std::string kernelSrcPath, cudaImagePath;   // OpenCL 的内核源码 / CUDA 的预编译映像
  std::string cacheDir;                       // OpenCL 二进制缓存目录；空 = 默认目录
  bool useCache = true;
  int threads = 0;                            // CPU 后端线程数；0 = 默认（kcDefaultThreads）
  size_t maxOutBytes = 0;                     // 设备端输出缓冲上限；0 = 默认 64 MB
  const float* sampleFP = nullptr; uint32_t sampleLoad = 0, selfTestTrials = 2000;   // 自检用的小批（最多取前 4 个配装）
  bool selfTest = true;                       // false = 明确不要自检
  std::string clOptions, clSrcPrefix;         // 只给 bench / 实验用（正式用法两个都是空串）
  // 第 9 块之三
  std::vector<std::string> exclude;           // 'auto' 跳过名字（spec 或 name）里带这些片段的候选（不分大小写）
  bool allowIntegrated = false;               // 'auto' 试不试核显：原生层不做资格核对，所以默认不试（js/native.js 的 openEngine 先做资格核对、再明确地打开核显）
  bool fallback = true;                       // 打开之后 run 在显卡上超时 / 出错时改用 CPU 重算
  double timeoutBaseMs = 20000, timeoutPerSortieUs = 100;  // 每次内核调用的时限（timeoutBaseMs <= 0 = 不设）；9c-2：每场 50 -> 100 µs
  std::string fault;                          // 故障注入（测试用，见 KcFault）
  bool faultFromEnv = true;                   // fault 为空时读不读环境变量 KCSIM_FAULT（资格核对的实例不读，9c-2）
  KcCancel* cancel = nullptr;                 // 9c-2：线程池里的打开可以被叫停（见 KcCancel）
};
// 一个候选的下场。'auto' 时每个候选都有一条：选中的 chosen = true，其余的 reason 说明为什么没选
struct OpenResult {
  std::string spec, kind, name, reason;
  bool ok = false, chosen = false, hasCache = false;
  int selfTest = -1;                          // -1 没做，0 不过，1 通过
  double openMs = 0, selfTestMs = 0, cudaLoadMs = 0;
  ClCacheInfo cache;
};

// 打开一个候选并（显卡后端）自检；不成功返回空，原因在 r.reason
static inline std::unique_ptr<Backend> kcOpenCandidate(const Candidate& c, const std::vector<float>& MP, const OpenOpts& o, OpenResult& r) {
  KcApis& a = kcApis(); r.spec = c.spec; r.kind = c.kind; r.name = c.name;
  const bool wantTest = c.kind != "cpu" && o.selfTest && o.sampleFP && o.sampleLoad > 0;
  std::string src;
  if (c.kind == "cuda" && !a.cuOk) { r.reason = a.cuWhy; return nullptr; }
  if (c.kind == "cl") {
    if (!a.clOk) { r.reason = a.clWhy; return nullptr; }
    if (o.kernelSrcPath.empty() || !kcReadFile(o.kernelSrcPath, src) || src.empty()) { r.reason = "读不到内核源码 " + o.kernelSrcPath; return nullptr; }
  }
  // 最多两轮：OpenCL 命中了缓存但自检不过时（驱动收下了一份其实不对的二进制），删掉缓存从源码重编再试一次
  const char* CANCELLED = "打开被取消（进程要退出）";
  for (int attempt = 0; attempt < 2; attempt++) {
    if (o.cancel && o.cancel->on()) { r.reason = CANCELLED; return nullptr; }
    std::unique_ptr<Backend> be; double t0 = nowMs(); r.reason.clear();
    if (c.kind == "cpu") be.reset(new CpuBackend(MP, c.threads));
    else if (c.kind == "cuda") {
      std::unique_ptr<CuBackend> cb = CuBackend::create(a.cu, a.cux, c.cuIndex, o.cudaImagePath, MP, o.maxOutBytes, r.reason);
      if (cb) { r.cudaLoadMs = cb->loadMs; be = std::move(cb); }
    } else {
      ClOpenOpts co; co.options = o.clOptions; co.srcPrefix = o.clSrcPrefix; co.maxOutBytes = o.maxOutBytes; co.cancel = o.cancel ? &o.cancel->flag : nullptr;
      if (o.useCache) co.cacheDir = o.cacheDir.empty() ? kcDefaultCacheDir() : o.cacheDir;
      std::unique_ptr<ClBackend> cb = ClBackend::create(a.cl, c.cl, src, MP, co, r.reason);
      if (cb) {
        std::string prev = attempt ? r.cache.note : std::string(); r.hasCache = true; r.cache = cb->cache;
        if (attempt) { r.cache.status = "recompiled"; r.cache.note = prev; }
        be = std::move(cb);
      }
    }
    r.openMs += nowMs() - t0;
    if (!be) { if (r.reason.empty()) r.reason = "打开失败"; return nullptr; }
    r.name = be->name;
    KcCancelScope cs(o.cancel, be.get());   // 自检期间可以被叫停
    be->toBaseMs = o.timeoutBaseMs; be->toPerSortieUs = o.timeoutPerSortieUs;
    // 故障注入：fault 选项；为空时（faultFromEnv）读环境变量 KCSIM_FAULT。资格核对的实例两样都不用（9c-2）
    { std::string fs = !o.fault.empty() ? o.fault : o.faultFromEnv ? kcEnv(L"KCSIM_FAULT") : std::string(), why; if (c.kind != "cpu" && !kcParseFault(fs, be->fault, why)) { be->close(); r.reason = why; return nullptr; } }
    // 第 9 块之三：打开成功（自检过了）之后才允许回退——自检本身要看到失败
    auto finish = [&]() { if (o.fallback && c.kind != "cpu") be->enableFallback(std::unique_ptr<Backend>(new CpuBackend(MP, o.threads > 0 ? o.threads : kcDefaultThreads()))); be->arm(); r.ok = true; };
    if (!wantTest) { finish(); return be; }
    double t1 = nowMs(); std::string why; bool mismatch = false;
    bool ok = kcSelfTest(*be, MP, o.sampleFP, std::min<uint32_t>(o.sampleLoad, 4), std::max<uint32_t>(1, std::min<uint32_t>(o.selfTestTrials, 65536)), why, &mismatch);
    r.selfTestMs += nowMs() - t1; r.selfTest = ok ? 1 : 0;
    if (ok && o.cancel && o.cancel->on()) { be->close(); r.reason = CANCELLED; return nullptr; }
    if (ok) { finish(); return be; }
    be->close(); r.reason = why;
    if (o.cancel && o.cancel->on()) { r.reason = CANCELLED; return nullptr; }
    // 9c-3：只在自检结果与 CPU 不同时才删缓存重编；运行失败（出错 / 超时 / 排队等设备失败）说明不了缓存的二进制不对，删了重编（5080 上不走驱动缓存约 33 秒）只会再失败一次
    if (attempt == 0 && c.kind == "cl" && r.cache.status == "hit" && mismatch) { DeleteFileW(kcWide(r.cache.file).c_str()); r.cache.note = "缓存的二进制" + why + "，已删除并从源码重编"; continue; }
    return nullptr;
  }
  return nullptr;
}

// 按后端名打开。spec：
//   auto            按 CUDA -> OpenCL 独显 -> OpenCL 核显 -> CPU 多线程 的顺序试，显卡后端必须过自检（所以要给 sampleFP）
//   cuda / cuda:N / cuda:设备名片段      cl:设备名片段      cpu（线程数取 o.threads，0 = 默认）/ cpu:N
// tried 里是每个候选的下场；失败时返回空，err 是汇总的原因。
static inline std::unique_ptr<Backend> kcOpen(const std::string& spec, const std::vector<float>& MP, const OpenOpts& o, std::vector<OpenResult>& tried, std::string& err) {
  std::vector<Candidate> all = kcCandidates(o.threads);
  if (spec == "auto") {
    if (o.selfTest && (!o.sampleFP || o.sampleLoad < 1)) { err = "backend 'auto' 要用一小批配装做自检：请给 sampleFP / sampleLoad（或明确写 selfTest: false 跳过自检）"; return nullptr; }
    auto lower = [](std::string s) { for (char& ch : s) ch = (char)std::tolower((unsigned char)ch); return s; };
    std::unique_ptr<Backend> be;
    for (const Candidate& c : all) {
      if (!c.inAuto) continue;
      OpenResult r; r.spec = c.spec; r.kind = c.kind; r.name = c.name;
      if (be) { r.reason = "排在已选中的后端之后，没有尝试"; tried.push_back(r); continue; }
      if (o.cancel && o.cancel->on()) { r.reason = "打开被取消（进程要退出）"; tried.push_back(r); continue; }
      bool ex = false; for (const std::string& x : o.exclude) if (!x.empty() && (lower(c.spec).find(lower(x)) != std::string::npos || lower(c.name).find(lower(x)) != std::string::npos)) ex = true;
      if (ex) { r.reason = "被 exclude 排除"; tried.push_back(r); continue; }
      if (c.kind == "cl" && c.integrated && !o.allowIntegrated) { r.reason = "核显要先过资格核对：原生层的 'auto' 不试核显（用 js/native.js 的 openEngine，或明确写 allowIntegrated: true）"; tried.push_back(r); continue; }
      r = OpenResult();
      be = kcOpenCandidate(c, MP, o, r); r.chosen = !!be; tried.push_back(r);
    }
    if (!be) { err = "没有可用的后端"; for (OpenResult& r : tried) err += " | " + r.spec + ": " + r.reason; }
    return be;
  }
  Candidate pick; bool found = false;
  if (spec == "cpu" || spec.rfind("cpu:", 0) == 0) {
    for (const Candidate& c : all) if (c.kind == "cpu") { pick = c; found = true; }
    if (spec.size() > 4) { pick.threads = std::max(1, std::min(256, std::atoi(spec.c_str() + 4))); pick.spec = "cpu:" + std::to_string(pick.threads); }
  } else if (spec == "cuda" || spec.rfind("cuda:", 0) == 0) {
    std::string sel = spec.size() > 5 ? spec.substr(5) : "0"; bool isNum = !sel.empty() && sel.find_first_not_of("0123456789") == std::string::npos;
    for (const Candidate& c : all) if (!found && c.kind == "cuda" && (isNum ? c.cuIndex == std::atoi(sel.c_str()) : c.name.find(sel) != std::string::npos)) { pick = c; found = true; }
    if (!found) { err = "后端不可用: " + spec + "（" + (kcApis().cuOk ? "没有这个 CUDA 设备" : kcApis().cuWhy) + "）"; return nullptr; }
  } else if (spec.rfind("cl:", 0) == 0) {
    for (const Candidate& c : all) if (!found && c.kind == "cl" && c.cl.name.find(spec.substr(3)) != std::string::npos) { pick = c; found = true; }
    if (!found) { err = "后端不可用: " + spec + "（" + (kcApis().clOk ? "没有名字里带这个片段的 OpenCL 设备" : kcApis().clWhy) + "）"; return nullptr; }
  }
  if (!found) { err = "不认识的后端写法: " + spec + "（可用: auto / cuda / cl:设备名片段 / cpu / cpu:N）"; return nullptr; }
  OpenResult r; std::unique_ptr<Backend> be = kcOpenCandidate(pick, MP, o, r); r.chosen = !!be; tried.push_back(r);
  if (!be) err = "后端不可用: " + spec + "（" + r.reason + "）";
  return be;
}

// ---------------------------------------------------------------- 资格核对（第 9 块之三）
// 一组固定的批（js/make_qual.js 从 backend_check.js 的全部批生成、随软件发的 kernel/qual_set.bin；js/native.js 读出来交给这里）在一个后端上跑完：
// 每批的「完整记录」「只取标志」两种输出各取一个 FNV-64 摘要，与核对集里存的期望摘要（CPU 单线程算的）比；
// 或者 computeRef = true（核对集是旧内核生成的、或者要数有几场不同时）：当场在 CPU 上算期望值，逐场比、数出不同的场数。
// 显卡上的调用照常有时限、不回退。9c-2：结果分三种——摘要不同（mismatch：真的「不过」，js/native.js 只缓存这一种「不过」）、
// 中途出错 / 超时 / 被取消（runError：「做不了」，不缓存，js/native.js 当场重试一次）、条目缺期望摘要（incomplete：核对集坏了，「做不了」）。
// digestOnly = true 只算摘要、不比（make_qual.js 生成核对集用）；否则 computeRef = false 时条目必须带齐两种期望摘要（只带一种也算缺）。
// 第 9 块之七（9g）：报告模式的摘要（rep = 每场报告记录 K_REP 个字依次相接的 FNV-64）。条目带 wantRep（hasWantRep）时完整记录改用报告模式跑一次：
// 主记录部分照旧算 full 的摘要（与完整记录逐位相同），报告部分另比 wantRep；旧核对集（没有 wantRep）照旧只比两种输出。
// 第 9 块之八（9h，9g 审查 Q1）：带报告模式时「完整记录」也照样在这个后端上用 full = 1 另跑一次（B 与寻优器用的正是它；核显上两种方式的错法不同），
// full 的摘要取 full = 1 那一次的；报告模式的前 K_OUT 个字另与 full = 1 的结果逐场比（不同的场数 = badRepMain，不为 0 就是「不过」）。只取标志照旧单独跑
struct QualItem { std::string name; std::vector<float> MP, FP; uint32_t nLoad = 0, seed = 0, nTrials = 0, trial0 = 0; bool hasWant = false; uint64_t wantFull = 0, wantFlags = 0; bool hasWantRep = false; uint64_t wantRep = 0; };
struct QualItemResult { std::string name; uint64_t full = 0, flags = 0, rep = 0; int okFull = -1, okFlags = -1, okRep = -1, okRepMain = -1; size_t badFull = 0, badFlags = 0, badRep = 0, badRepMain = 0; double ms = 0, refMs = 0; std::string err; };
struct QualOpts { bool computeRef = false; int refThreads = 0; bool stopOnFail = true; bool flags = true; bool digestOnly = false; KcCancel* cancel = nullptr; };
struct QualSummary { bool mismatch = false, runError = false, incomplete = false, cancelled = false; };
static inline uint64_t kcDigest(const uint32_t* p, size_t words) { return kcFnv64(p, words * 4); }
// 返回 true = 全部相同；why = 第一处不同 / 失败的说明。res 里每批一条（stopOnFail 时到第一处失败为止）
static inline bool kcQualify(Backend& be, const std::vector<QualItem>& items, const QualOpts& qo, std::vector<QualItemResult>& res, std::string& why, double& gpuMs, double& refMs, QualSummary& sum) {
  gpuMs = refMs = 0; bool allOk = true; sum = QualSummary();
  for (const QualItem& it : items) {
    QualItemResult r; r.name = it.name; std::string e;
    auto failRun = [&](const std::string& msg) { r.err = msg; r.okFull = 0; res.push_back(r); if (why.empty()) why = it.name + ": " + msg; sum.runError = true; return false; };
    if (qo.cancel && qo.cancel->on()) { sum.cancelled = true; return failRun("资格核对被取消（进程要退出）"); }
    if (it.nLoad < 1 || it.nTrials < 1 || it.FP.size() < (size_t)it.nLoad * L_N) { failRun("核对集的这一批不完整"); sum.runError = false; sum.incomplete = true; return false; }
    if (!qo.computeRef && !qo.digestOnly && !it.hasWant) { failRun("核对集的这一批没有期望摘要（两种输出方式的摘要要带齐）：核对做不了"); sum.runError = false; sum.incomplete = true; return false; }
    if (!be.setMap(it.MP, e)) return failRun("换地图参数失败: " + e);
    const size_t total = (size_t)it.nLoad * it.nTrials;
    std::vector<uint32_t> full(total * K_OUT), fl(qo.flags ? total : 0);
    const bool doRep = it.hasWantRep || qo.computeRef || qo.digestOnly; const size_t RS = K_OUT + K_REP;
    std::vector<uint32_t> rp(doRep ? total * K_REP : 0);
    double t0 = nowMs();
    if (be.run(it.FP.data(), it.nLoad, it.seed, it.nTrials, it.trial0, true, full.data(), &e, nullptr, false) < 0) return failRun("运行失败（完整记录）: " + e);
    if (doRep) {
      std::vector<uint32_t> both(total * RS);
      if (be.run(it.FP.data(), it.nLoad, it.seed, it.nTrials, it.trial0, 2, both.data(), &e, nullptr, false) < 0) return failRun("运行失败（报告模式）: " + e);
      for (size_t g = 0; g < total; g++) {
        if (std::memcmp(&full[g * K_OUT], &both[g * RS], K_OUT * 4) != 0) r.badRepMain++;   // （报告模式的主记录 = 完整记录，逐场）
        std::memcpy(&rp[g * K_REP], &both[g * RS + K_OUT], K_REP * 4);
      }
      r.okRepMain = r.badRepMain == 0;
    }
    if (qo.flags && be.run(it.FP.data(), it.nLoad, it.seed, it.nTrials, it.trial0, false, fl.data(), &e, nullptr, false) < 0) return failRun("运行失败（只取标志）: " + e);
    r.ms = nowMs() - t0; gpuMs += r.ms;
    r.full = kcDigest(full.data(), full.size()); if (qo.flags) r.flags = kcDigest(fl.data(), fl.size()); if (doRep) r.rep = kcDigest(rp.data(), rp.size());
    if (qo.computeRef) {
      CpuBackend cpu(it.MP, qo.refThreads > 0 ? qo.refThreads : kcDefaultThreads()); KcCancelScope cs(qo.cancel, &cpu);
      std::vector<uint32_t> ref(total * RS); double t1 = nowMs();
      if (cpu.run(it.FP.data(), it.nLoad, it.seed, it.nTrials, it.trial0, 2, ref.data(), &e) < 0) return failRun("CPU 上算期望值失败: " + e);
      r.refMs = nowMs() - t1; refMs += r.refMs;
      for (size_t g = 0; g < total; g++) {
        if (std::memcmp(&full[g * K_OUT], &ref[g * RS], K_OUT * 4) != 0) r.badFull++;
        if (qo.flags && fl[g] != ref[g * RS]) r.badFlags++;
        if (std::memcmp(&rp[g * K_REP], &ref[g * RS + K_OUT], K_REP * 4) != 0) r.badRep++;
      }
      r.okFull = r.badFull == 0; r.okFlags = qo.flags ? (r.badFlags == 0) : -1; r.okRep = r.badRep == 0;
    } else if (!qo.digestOnly) { r.okFull = r.full == it.wantFull; r.okFlags = qo.flags ? (r.flags == it.wantFlags) : -1; r.okRep = it.hasWantRep ? (r.rep == it.wantRep) : -1; }
    if (qo.digestOnly && r.okRepMain == 0) { failRun("生成期望摘要时报告模式的主记录与完整记录有 " + std::to_string(r.badRepMain) + " 场不同"); sum.runError = false; sum.mismatch = true; return false; }
    const bool ok = r.okFull != 0 && r.okFlags != 0 && r.okRep != 0 && r.okRepMain != 0;   // -1 只在 digestOnly（只算摘要）或 flags = false 的那一种输出上出现
    res.push_back(r);
    if (!ok) {
      allOk = false; sum.mismatch = true;
      if (why.empty()) why = it.name + ": " + (qo.computeRef ? "完整记录 " + std::to_string(r.badFull) + " 场、只取标志 " + std::to_string(r.badFlags) + " 场、报告记录 " + std::to_string(r.badRep) + " 场与 CPU 不同（共 " + std::to_string(total) + " 场）" + (r.okRepMain == 0 ? "，报告模式的主记录与完整记录 " + std::to_string(r.badRepMain) + " 场不同" : "")
                                                          : std::string("摘要与期望值不同（") + (r.okFull ? "" : "完整记录") + (r.okFull || r.okFlags ? "" : "、") + (r.okFlags ? "" : "只取标志") + (r.okRep == 0 ? "、报告记录" : "") + "）" + (r.okRepMain == 0 ? "；报告模式的主记录与完整记录 " + std::to_string(r.badRepMain) + " 场不同" : ""));
      if (qo.stopOnFail) return false;
    }
  }
  return allOk;
}

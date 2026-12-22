// Node 原生模块（N-API）：寻优器按批提交「若干配装 × 一段场次」，拿回各配装的逐场输出。JS 侧请用 js/native.js 的封装。
//   const kc = require('./out/kcsim.node');
//   kc.layout()   -> { L_N, S_N, C_N, K_OUT, K_OUT_FLAGS, K_REP（第 9 块之七）, maxLoad, defaultOutBytes, defaultThreads, defaultCacheDir }
//   kc.devices()  -> [{ backend, kind, name, platform, driver, devId, gpu, integrated, auto }]   按 'auto' 的尝试顺序
//       devId（9c-3）：区分同型号多块卡的标识——CUDA 是 PCI 位置 + UUID；OpenCL 尽力而为（cl_khr_pci_bus_info / NVIDIA、AMD 的扩展 / cl_khr_device_uuid），
//       都取不到时写「PCI 位置 / UUID 取不到，同一平台同名的第 N 个」（按驱动列出的顺序，换插槽 / 驱动可能变）；CPU 是空串
//   info = kc.open(MP, opts)            p = kc.openAsync(MP, opts) -> Promise<info>（第 9 块之三：编译 / 自检在线程池里做，不阻塞 JS 线程）
//       MP = 地图参数 Float32Array（拷贝一份上传，之后可以随便改）
//       opts = { backend = 'auto' | 'cuda' | 'cl:设备名片段' | 'cpu' | 'cpu:N', kernelSrc, cudaImage, cacheDir, cache = true,
//                threads, maxOutBytes, sampleFP, sampleLoad, selfTestTrials, selfTest = true,
//                （第 9 块之三）exclude: [片段], allowIntegrated = false, fallback = true, timeoutBaseMs = 20000, timeoutPerSortieUs = 100（9c-2 起；原来 50）,
//                fault（测试用）, clOptions（实验用）, returnFailure = false（true：打不开时返回 { ok: false, error, tried } 而不是抛错） }
//       info = { ok: true, handle, backend, kind, name, threads, maxOutBytes, maxSortiesFull, maxSortiesFlags, maxSortiesReport（第 9 块之七）, openMs, selfTestStatus, cache, cudaLoadMs,
//                fallback, timeoutBaseMs, timeoutPerSortieUs, tried: [...] }
//   p   = kc.run(handle, FP, nLoad, seed, nTrials, trial0, full)       -> Promise<Uint32Array>，在 libuv 线程池里跑
//   out = kc.runSync(handle, FP, nLoad, seed, nTrials, trial0, full)   -> Uint32Array，阻塞到算完
//       结果按 [配装][场次] 排；full 为假 = 每场 1 个字（记录的第 0 个字），为真 = 每场 K_OUT 个字；2 或 'report'（第 9 块之七，报告模式）= 每场 K_OUT + K_REP 个字（完整记录 + 报告记录）
//   kc.selfTest(handle, FP, nLoad, nTrials) -> { ok, detail }
//   kc.stats(handle) -> { lastMs, lastCalls, pending, closed, hung, release（'open' | 'queued' 释放排在设备线程手头的活后面 | 'done' | 'leaked' 超时过、不释放）, fallbackCount, fallbackFailures, fallbackActive, fallbackCpuRuns, lastFallbackOk, lastFallbackReason,
//                         lastFallbackTimedOut, lastFallbackGpuMs, lastFallbackCpuMs, slotWaitFallbacks, lastSlotWaitReason, lastSlotWaitMs }
//       slotWaitFallbacks（9c-3）= 排队等设备失败（同一块卡上别的引擎超过它的时限、一直占着设备）、只把那一批改用 CPU 重算的批数（不永久回退，之后仍试显卡）
//   kc.close(handle) -> 这次调用是否真的关了它
//   kc.shutdown() -> 叫停这个 JS 环境里全部引擎正在跑的调用、以及线程池里还没做完的 openAsync / qualifyAsync（9c-2）（进程退出用：js/native.js 在 process 的 'exit' 事件里调），
//                    返回叫停了几个（引擎 + 打开 / 核对）
//   kc.lockRegister(lockFile, token) / kc.lockUnregister(token) / kc.lockHeld(token)   （9c-3）资格核对锁的「本进程持有表」，全进程（主线程与各 worker）共用一张；
//                    每个 JS 环境退出时（含 worker.terminate()）删掉它登记的、内容仍是自己 token 的锁文件。只给 js/native.js 的 takeLock 用
//   r = kc.qualify(spec, items, opts)    p = kc.qualifyAsync(spec, items, opts)    （第 9 块之三：资格核对，见 backends.h 的 kcQualify）
//       items = [{ name, MP, FP, nLoad, seed, nTrials, trial0, wantFull, wantFlags（16 位十六进制，两个都要给；digestOnly / computeRef 时可以不给）, wantRep（可选：报告模式的摘要） }]
//       opts = { kernelSrc, cudaImage, cacheDir, cache, threads, maxOutBytes, timeoutBaseMs, timeoutPerSortieUs, clOptions,
//                computeRef = false, refThreads, stopOnFail = true, flags = true, digestOnly = false（只算摘要、不比：make_qual.js 用） }
//       故障注入（fault 选项 / 环境变量 KCSIM_FAULT）对资格核对一律不起作用（9c-2）
//       r = { ok, why, backend, name, openMs, gpuMs, refMs, totalMs, hung, cache, mismatch, runError, incomplete, cancelled,
//             items: [{ name, full, flags, okFull, okFlags, badFull, badFlags, rep, okRep, badRep（第 9 块之七：报告模式的摘要，条目带 wantRep 或 digestOnly / computeRef 时才有）, okRepMain, badRepMain（第 9 块之八：报告模式的主记录与 full = 1 逐场比；没跑报告模式时 null / 0）, ms, refMs, err }] }
//           mismatch = 有一批的摘要与期望值不同（真的「不过」）；runError = 打不开 / 中途出错 / 超时（「做不了」）；incomplete = 核对集的条目不完整 / 缺期望摘要
//
// 异步的做法：
//   - 输出的 ArrayBuffer 在主线程上先建好并用引用保活，工作线程直接往它的内存里写（不用外部缓冲：Electron 不允许）；
//   - 输入的 FP 在提交时拷贝一份：调用方可以马上改写 / 复用自己的缓冲，不会影响还在排队的调用；
//   - 同一个引擎的异步调用排成一队，同一时刻只占一个线程池线程（反正设备端只有一个输出缓冲，并行没有好处，
//     都挤进线程池只会把别的 I/O 饿死）；runSync / close 与工作线程之间再由后端自己的互斥量串行化。
// 不依赖 node-gyp 和 Node 头文件：这里只声明用到的 N-API 入口，链接时用 node_api.def 生成的导入库。
#include "backends.h"
#include <deque>
#include <delayimp.h>

// 第 9 块之五（9e）：N-API 的入口按 node_api.def 里的「node.exe」导入，但链接成延迟导入（build_kcsim.cmd：/DELAYLOAD:node.exe + delayimp.lib）。
// 第一次调用 N-API 时 Windows 的延迟加载助手先问这个钩子：模块名是 node.exe 就直接给宿主进程自己的 exe（GetModuleHandle(NULL)）——
// 不论宿主叫 node.exe、改了名的 node、还是 poi 的 Electron（ELECTRON_RUN_AS_NODE=1；electron.exe 自己导出 napi_*）。
// 不这样做时，宿主不叫 node.exe 的进程里加载器会去磁盘上按搜索路径找 node.exe：找不到 -> require 报「找不到指定的模块」；找到（PATH 上的
// C:\Program Files\nodejs\node.exe）-> 把另一份 node 映进进程，N-API 调用落到没初始化的运行时上。做法同 node-gyp 的 win_delay_load_hook.cc。
static FARPROC WINAPI kcDelayLoadHook(unsigned int event, PDelayLoadInfo info) {
  if (event != dliNotePreLoadLibrary || !info || !info->szDll) return NULL;
  if (_stricmp(info->szDll, "node.exe") != 0) return NULL;
  return (FARPROC)GetModuleHandleW(NULL);
}
decltype(__pfnDliNotifyHook2) __pfnDliNotifyHook2 = kcDelayLoadHook;

extern "C" {
typedef struct napi_env__* napi_env; typedef struct napi_value__* napi_value; typedef struct napi_callback_info__* napi_callback_info;
typedef struct napi_ref__* napi_ref; typedef struct napi_deferred__* napi_deferred; typedef struct napi_async_work__* napi_async_work;
typedef int napi_status; typedef napi_value (*napi_callback)(napi_env, napi_callback_info);
typedef void (*napi_async_execute_callback)(napi_env, void*); typedef void (*napi_async_complete_callback)(napi_env, napi_status, void*);
typedef void (*napi_finalize)(napi_env, void*, void*);
enum { napi_uint32_array = 6, napi_float32_array = 7 };
enum { napi_undefined = 0, napi_null = 1, napi_boolean = 2, napi_number = 3, napi_string = 4, napi_object = 6 };
napi_status napi_get_cb_info(napi_env, napi_callback_info, size_t*, napi_value*, napi_value*, void**);
napi_status napi_get_value_uint32(napi_env, napi_value, uint32_t*);
napi_status napi_get_value_double(napi_env, napi_value, double*);
napi_status napi_get_value_bool(napi_env, napi_value, bool*);
napi_status napi_get_value_string_utf8(napi_env, napi_value, char*, size_t, size_t*);
napi_status napi_get_typedarray_info(napi_env, napi_value, int*, size_t*, void**, napi_value*, size_t*);
napi_status napi_typeof(napi_env, napi_value, int*);
napi_status napi_get_named_property(napi_env, napi_value, const char*, napi_value*);
napi_status napi_create_arraybuffer(napi_env, size_t, void**, napi_value*);
napi_status napi_create_typedarray(napi_env, int, size_t, napi_value, size_t, napi_value*);
napi_status napi_create_function(napi_env, const char*, size_t, napi_callback, void*, napi_value*);
napi_status napi_set_named_property(napi_env, napi_value, const char*, napi_value);
napi_status napi_create_object(napi_env, napi_value*);
napi_status napi_create_array_with_length(napi_env, size_t, napi_value*);
napi_status napi_set_element(napi_env, napi_value, uint32_t, napi_value);
napi_status napi_create_string_utf8(napi_env, const char*, size_t, napi_value*);
napi_status napi_create_uint32(napi_env, uint32_t, napi_value*);
napi_status napi_create_double(napi_env, double, napi_value*);
napi_status napi_get_boolean(napi_env, bool, napi_value*);
napi_status napi_get_null(napi_env, napi_value*);
napi_status napi_throw_error(napi_env, const char*, const char*);
napi_status napi_create_error(napi_env, napi_value, napi_value, napi_value*);
napi_status napi_create_promise(napi_env, napi_deferred*, napi_value*);
napi_status napi_resolve_deferred(napi_env, napi_deferred, napi_value);
napi_status napi_reject_deferred(napi_env, napi_deferred, napi_value);
napi_status napi_create_async_work(napi_env, napi_value, napi_value, napi_async_execute_callback, napi_async_complete_callback, void*, napi_async_work*);
napi_status napi_queue_async_work(napi_env, napi_async_work);
napi_status napi_delete_async_work(napi_env, napi_async_work);
napi_status napi_create_reference(napi_env, napi_value, uint32_t, napi_ref*);
napi_status napi_delete_reference(napi_env, napi_ref);
napi_status napi_get_reference_value(napi_env, napi_ref, napi_value*);
napi_status napi_set_instance_data(napi_env, void*, napi_finalize, void*);
napi_status napi_get_instance_data(napi_env, void**);
napi_status napi_is_array(napi_env, napi_value, bool*);
napi_status napi_get_array_length(napi_env, napi_value, uint32_t*);
napi_status napi_get_element(napi_env, napi_value, uint32_t, napi_value*);
napi_status napi_add_env_cleanup_hook(napi_env, void (*)(void*), void*);   // 9c-3（N-API 3）
}

static const double MAX_RESULT_BYTES = 2147483648.0;   // 一次调用的结果最多 2 GB：再大多半是参数写错了，分几次调用更合适

struct Job;
struct Engine {
  std::vector<float> MP; std::unique_ptr<Backend> be;
  std::deque<Job*> waiting; bool busy = false;   // 异步调用的队列（只在 JS 线程上碰）
  double lastMs = 0; uint32_t lastCalls = 0;
  // 第 9 块之三：显卡上有调用超时过的后端不析构（卡住的调用之后还可能用到它的设备对象，见 backends.h 文件头），故意泄漏
  ~Engine() { if (be && be->hung()) be.release(); }
};
struct Job {
  std::shared_ptr<Engine> eng; std::vector<float> fp; uint32_t nLoad = 0, seed = 0, nTrials = 0, trial0 = 0; int full = 0;
  uint32_t* out = nullptr; napi_ref outRef = nullptr; napi_deferred deferred = nullptr; napi_async_work work = nullptr;
  double ms = -1; uint32_t calls = 0; std::string err;
};
// 每个 JS 环境（主线程 / 各个 worker）一份：句柄只在打开它的那个环境里有效
// pending = 线程池里还没做完的 openAsync / qualifyAsync 的取消标志（只在 JS 线程上碰），shutdown 时逐个叫停（9c-2）
struct AddonData { std::vector<std::shared_ptr<Engine>> engines; std::vector<std::shared_ptr<KcCancel>> pending; };

// ---- 取参数 / 造返回值的小工具
static napi_value fail(napi_env env, const std::string& msg) { napi_throw_error(env, nullptr, msg.c_str()); return nullptr; }
static napi_value mkStr(napi_env env, const std::string& s) { napi_value r; napi_create_string_utf8(env, s.c_str(), s.size(), &r); return r; }
static napi_value mkNum(napi_env env, double v) { napi_value r; napi_create_double(env, v, &r); return r; }
static napi_value mkBool(napi_env env, bool v) { napi_value r; napi_get_boolean(env, v, &r); return r; }
static napi_value mkNull(napi_env env) { napi_value r; napi_get_null(env, &r); return r; }
static void setProp(napi_env env, napi_value o, const char* k, napi_value v) { napi_set_named_property(env, o, k, v); }
static int typeOf(napi_env env, napi_value v) { int t = napi_undefined; if (!v || napi_typeof(env, v, &t) != 0) return napi_undefined; return t; }
static bool argStr(napi_env env, napi_value v, std::string& out) {
  size_t n = 0; if (typeOf(env, v) != napi_string || napi_get_value_string_utf8(env, v, nullptr, 0, &n) != 0) return false;
  std::vector<char> buf(n + 1); if (napi_get_value_string_utf8(env, v, buf.data(), buf.size(), &n) != 0) return false;
  out.assign(buf.data(), n); return true;
}
static bool argF32(napi_env env, napi_value v, const float** p, size_t* n) {
  int t = 0; void* d = nullptr; if (typeOf(env, v) != napi_object || napi_get_typedarray_info(env, v, &t, n, &d, nullptr, nullptr) != 0 || t != napi_float32_array) return false;
  *p = (const float*)d; return true;
}
// 0 ~ 2^32-1 的整数；别的（小数、负数、NaN、不是数）一律拒绝，不做静默回绕
static bool argU32(napi_env env, napi_value v, uint32_t* out) {
  double d = 0; if (typeOf(env, v) != napi_number || napi_get_value_double(env, v, &d) != 0) return false;
  if (!(d >= 0 && d <= 4294967295.0) || d != (double)(uint64_t)d) return false;
  *out = (uint32_t)d; return true;
}
static napi_value getProp(napi_env env, napi_value o, const char* k) { napi_value v = nullptr; if (napi_get_named_property(env, o, k, &v) != 0) return nullptr; return v; }
static bool has(napi_env env, napi_value v) { int t = typeOf(env, v); return t != napi_undefined && t != napi_null; }

static AddonData* addonData(napi_env env) { void* p = nullptr; napi_get_instance_data(env, &p); return (AddonData*)p; }
// 句柄 -> 引擎。which: 0 = 句柄无效，1 = 已关闭，2 = 可用
static std::shared_ptr<Engine> argEngine(napi_env env, napi_value v, int* which) {
  AddonData* ad = addonData(env); uint32_t h = 0; *which = 0;
  if (!ad || !argU32(env, v, &h) || h >= ad->engines.size() || !ad->engines[h]) return nullptr;
  *which = ad->engines[h]->be->closed() ? 1 : 2; return ad->engines[h];
}

static napi_value fnLayout(napi_env env, napi_callback_info) {
  napi_value o; napi_create_object(env, &o);
  setProp(env, o, "L_N", mkNum(env, L_N)); setProp(env, o, "S_N", mkNum(env, S_N)); setProp(env, o, "C_N", mkNum(env, C_N));
  setProp(env, o, "K_OUT", mkNum(env, K_OUT)); setProp(env, o, "K_OUT_FLAGS", mkNum(env, K_OUT_FLAGS)); setProp(env, o, "K_REP", mkNum(env, K_REP));
  setProp(env, o, "maxLoad", mkNum(env, (double)KC_MAX_LOAD)); setProp(env, o, "defaultOutBytes", mkNum(env, (double)KC_DEFAULT_OUT_BYTES));
  setProp(env, o, "defaultThreads", mkNum(env, kcDefaultThreads())); setProp(env, o, "defaultCacheDir", mkStr(env, kcDefaultCacheDir()));
  return o;
}
static napi_value fnDevices(napi_env env, napi_callback_info) {
  std::vector<Candidate> all = kcCandidates(0);
  napi_value arr; napi_create_array_with_length(env, all.size(), &arr);
  for (size_t i = 0; i < all.size(); i++) {
    const Candidate& c = all[i]; napi_value o; napi_create_object(env, &o);
    setProp(env, o, "backend", mkStr(env, c.spec)); setProp(env, o, "kind", mkStr(env, c.kind)); setProp(env, o, "name", mkStr(env, c.name));
    setProp(env, o, "platform", mkStr(env, c.platform)); setProp(env, o, "driver", mkStr(env, c.driver)); setProp(env, o, "devId", mkStr(env, c.devId));
    setProp(env, o, "gpu", mkBool(env, c.gpu)); setProp(env, o, "integrated", mkBool(env, c.integrated)); setProp(env, o, "auto", mkBool(env, c.inAuto));
    napi_set_element(env, arr, (uint32_t)i, o);
  }
  return arr;
}

static napi_value mkCache(napi_env env, const ClCacheInfo& c) {
  napi_value o; napi_create_object(env, &o);
  setProp(env, o, "status", mkStr(env, c.status)); setProp(env, o, "file", mkStr(env, c.file)); setProp(env, o, "note", mkStr(env, c.note));
  setProp(env, o, "loadMs", mkNum(env, c.loadMs)); setProp(env, o, "buildMs", mkNum(env, c.buildMs)); setProp(env, o, "saveMs", mkNum(env, c.saveMs));
  setProp(env, o, "binBytes", mkNum(env, (double)c.binBytes));
  return o;
}
static napi_value mkTried(napi_env env, const OpenResult& r) {
  napi_value o; napi_create_object(env, &o);
  setProp(env, o, "backend", mkStr(env, r.spec)); setProp(env, o, "kind", mkStr(env, r.kind)); setProp(env, o, "name", mkStr(env, r.name));
  setProp(env, o, "ok", mkBool(env, r.ok)); setProp(env, o, "chosen", mkBool(env, r.chosen)); setProp(env, o, "reason", mkStr(env, r.reason));
  setProp(env, o, "selfTest", mkStr(env, r.selfTest < 0 ? "skipped" : r.selfTest ? "passed" : "failed"));
  setProp(env, o, "openMs", mkNum(env, r.openMs)); setProp(env, o, "selfTestMs", mkNum(env, r.selfTestMs));
  setProp(env, o, "cache", r.hasCache ? mkCache(env, r.cache) : mkNull(env));
  setProp(env, o, "cudaLoadMs", r.kind == "cuda" && r.ok ? mkNum(env, r.cudaLoadMs) : mkNull(env));
  return o;
}

// ---- 线程池里跑的一般任务（openAsync / qualifyAsync）：exec 在线程池线程上（不能碰 JS），done 回到 JS 线程造结果（err 非空 = Promise 被拒绝）
struct Task {
  std::function<void()> exec;
  std::function<napi_value(napi_env, std::string&)> done;
  napi_deferred deferred = nullptr; napi_async_work work = nullptr;
  std::shared_ptr<KcCancel> cancel;   // 9c-2：进程退出时由 shutdown 叫停
};
static void taskForget(napi_env env, Task* t) {
  AddonData* ad = addonData(env); if (!ad || !t->cancel) return;
  ad->pending.erase(std::remove(ad->pending.begin(), ad->pending.end(), t->cancel), ad->pending.end());
}
static void taskExec(napi_env, void* d) { ((Task*)d)->exec(); }
static void taskDone(napi_env env, napi_status st, void* d) {
  Task* t = (Task*)d; std::string err; napi_value v = nullptr; taskForget(env, t);
  if (st != 0) err = "调用被取消"; else v = t->done(env, err);
  if (err.empty() && v) napi_resolve_deferred(env, t->deferred, v);
  else { napi_value e; napi_create_error(env, nullptr, mkStr(env, err.empty() ? std::string("失败") : err), &e); napi_reject_deferred(env, t->deferred, e); }
  napi_delete_async_work(env, t->work); delete t;
}
static napi_value startTask(napi_env env, Task* t, const char* name) {
  napi_value promise;
  if (napi_create_promise(env, &t->deferred, &promise) != 0) { delete t; return fail(env, std::string(name) + ": 创建 Promise 失败"); }
  if (napi_create_async_work(env, nullptr, mkStr(env, name), taskExec, taskDone, t, &t->work) != 0 || napi_queue_async_work(env, t->work) != 0) {
    napi_value e; napi_create_error(env, nullptr, mkStr(env, std::string(name) + ": 提交到线程池失败"), &e); napi_reject_deferred(env, t->deferred, e);
    if (t->work) napi_delete_async_work(env, t->work); delete t;
    return promise;
  }
  AddonData* ad = addonData(env); if (ad && t->cancel) ad->pending.push_back(t->cancel);
  return promise;
}

// ---- open 的参数：在 JS 线程上解析并拷贝（sampleFP 也拷一份：异步打开时 JS 那边可能已经改了它）
struct OpenReq {
  std::vector<float> MP, sample; OpenOpts o; std::string backend = "auto"; bool returnFailure = false;
  std::shared_ptr<KcCancel> cancel = std::make_shared<KcCancel>();
  // 结果
  std::unique_ptr<Backend> be; std::vector<OpenResult> tried; std::string err; double openMs = 0;
};
static bool optNum(napi_env env, napi_value op, const char* k, double& out, double lo, double hi, std::string& err) {
  napi_value v = getProp(env, op, k); if (!has(env, v)) return true;
  double d = 0; if (typeOf(env, v) != napi_number || napi_get_value_double(env, v, &d) != 0 || !(d >= lo && d <= hi)) { err = std::string(k) + " 必须是 " + std::to_string((long long)lo) + " ~ " + std::to_string((long long)hi) + " 的数"; return false; }
  out = d; return true;
}
// 后端相关的公共选项（open / qualify 共用）
static bool parseCommonOpts(napi_env env, napi_value op, OpenOpts& o, std::string& err) {
  napi_value v;
  if (has(env, v = getProp(env, op, "kernelSrc")) && !argStr(env, v, o.kernelSrcPath)) { err = "kernelSrc 必须是路径字符串"; return false; }
  if (has(env, v = getProp(env, op, "cudaImage")) && !argStr(env, v, o.cudaImagePath)) { err = "cudaImage 必须是路径字符串"; return false; }
  if (has(env, v = getProp(env, op, "cacheDir")) && !argStr(env, v, o.cacheDir)) { err = "cacheDir 必须是路径字符串"; return false; }
  if (has(env, v = getProp(env, op, "cache")) && napi_get_value_bool(env, v, &o.useCache) != 0) { err = "cache 必须是 true / false"; return false; }
  if (has(env, v = getProp(env, op, "clOptions")) && !argStr(env, v, o.clOptions)) { err = "clOptions 必须是字符串"; return false; }
  uint32_t u = 0;
  if (has(env, v = getProp(env, op, "threads"))) { if (!argU32(env, v, &u) || u < 1 || u > 256) { err = "threads 必须是 1 ~ 256 的整数"; return false; } o.threads = (int)u; }
  if (has(env, v = getProp(env, op, "maxOutBytes"))) { if (!argU32(env, v, &u) || u < KC_MIN_OUT_BYTES || u > KC_MAX_OUT_BYTES) { err = "maxOutBytes 必须在 4096 ~ 2^30 之间"; return false; } o.maxOutBytes = u; }
  if (!optNum(env, op, "timeoutBaseMs", o.timeoutBaseMs, 0, 86400000.0, err) || !optNum(env, op, "timeoutPerSortieUs", o.timeoutPerSortieUs, 0, 1e6, err)) return false;
  return true;
}
static bool parseOpen(napi_env env, napi_callback_info info, const char* fn, OpenReq& q) {
  size_t argc = 2; napi_value argv[2] = {nullptr, nullptr}; napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::string pre = std::string(fn) + ": ";
  const float* mp = nullptr; size_t nmp = 0;
  if (argc < 1 || !argF32(env, argv[0], &mp, &nmp) || nmp < 1) { fail(env, std::string(fn) + "(MP, opts): MP 必须是非空的 Float32Array"); return false; }
  q.MP.assign(mp, mp + nmp);
  OpenOpts& o = q.o; napi_value v;
  if (argc > 1 && has(env, argv[1])) {
    napi_value op = argv[1]; if (typeOf(env, op) != napi_object) { fail(env, std::string(fn) + "(MP, opts): opts 必须是对象"); return false; }
    std::string err;
    if (!parseCommonOpts(env, op, o, err)) { fail(env, pre + err); return false; }
    if (has(env, v = getProp(env, op, "backend")) && !argStr(env, v, q.backend)) { fail(env, pre + "backend 必须是字符串"); return false; }
    if (has(env, v = getProp(env, op, "selfTest")) && napi_get_value_bool(env, v, &o.selfTest) != 0) { fail(env, pre + "selfTest 必须是 true / false"); return false; }
    if (has(env, v = getProp(env, op, "fallback")) && napi_get_value_bool(env, v, &o.fallback) != 0) { fail(env, pre + "fallback 必须是 true / false"); return false; }
    if (has(env, v = getProp(env, op, "allowIntegrated")) && napi_get_value_bool(env, v, &o.allowIntegrated) != 0) { fail(env, pre + "allowIntegrated 必须是 true / false"); return false; }
    if (has(env, v = getProp(env, op, "returnFailure")) && napi_get_value_bool(env, v, &q.returnFailure) != 0) { fail(env, pre + "returnFailure 必须是 true / false"); return false; }
    if (has(env, v = getProp(env, op, "fault")) && !argStr(env, v, o.fault)) { fail(env, pre + "fault 必须是字符串"); return false; }
    if (has(env, v = getProp(env, op, "exclude"))) {
      bool isArr = false; uint32_t n = 0; std::string s;
      if (argStr(env, v, s)) o.exclude.push_back(s);
      else if (napi_is_array(env, v, &isArr) == 0 && isArr && napi_get_array_length(env, v, &n) == 0) {
        for (uint32_t i = 0; i < n; i++) { napi_value x; if (napi_get_element(env, v, i, &x) != 0 || !argStr(env, x, s)) { fail(env, pre + "exclude 必须是字符串或字符串数组"); return false; } o.exclude.push_back(s); }
      } else { fail(env, pre + "exclude 必须是字符串或字符串数组"); return false; }
    }
    uint32_t u = 0;
    if (has(env, v = getProp(env, op, "selfTestTrials"))) { if (!argU32(env, v, &u) || u < 1) { fail(env, pre + "selfTestTrials 必须是正整数"); return false; } o.selfTestTrials = u; }
    if (has(env, v = getProp(env, op, "sampleFP"))) {
      const float* sp = nullptr; size_t nfp = 0; if (!argF32(env, v, &sp, &nfp)) { fail(env, pre + "sampleFP 必须是 Float32Array"); return false; }
      o.sampleLoad = 1; napi_value sl = getProp(env, op, "sampleLoad");
      if (has(env, sl) && (!argU32(env, sl, &o.sampleLoad) || o.sampleLoad < 1)) { fail(env, pre + "sampleLoad 必须是正整数"); return false; }
      if (nfp < (size_t)o.sampleLoad * L_N) { fail(env, pre + "sampleFP 的长度不够 sampleLoad 个配装"); return false; }
      const uint32_t keep = std::min<uint32_t>(o.sampleLoad, 4);   // 自检最多用前 4 个配装
      q.sample.assign(sp, sp + (size_t)keep * L_N); o.sampleLoad = keep;
    }
  }
  o.sampleFP = q.sample.empty() ? nullptr : q.sample.data();
  return true;
}
static void execOpen(OpenReq& q) {   // 可以在任意线程上跑
  double t0 = nowMs(); q.o.cancel = q.cancel.get();
  q.be = kcOpen(q.backend, q.MP, q.o, q.tried, q.err);
  q.openMs = nowMs() - t0;
}
// JS 线程：把打开的结果变成 info（成功时登记引擎）。失败时 returnFailure 为假就设 err（调用方抛错 / 拒绝 Promise）
static napi_value openResult(napi_env env, OpenReq& q, std::string& err) {
  AddonData* ad = addonData(env); if (!ad) { err = "原生模块没有初始化"; return nullptr; }
  napi_value arr; napi_create_array_with_length(env, q.tried.size(), &arr);
  for (size_t i = 0; i < q.tried.size(); i++) napi_set_element(env, arr, (uint32_t)i, mkTried(env, q.tried[i]));
  napi_value res; napi_create_object(env, &res);
  if (!q.be) {
    if (!q.returnFailure) { err = q.err; return nullptr; }
    setProp(env, res, "ok", mkBool(env, false)); setProp(env, res, "error", mkStr(env, q.err)); setProp(env, res, "openMs", mkNum(env, q.openMs)); setProp(env, res, "tried", arr);
    return res;
  }
  std::shared_ptr<Engine> e = std::make_shared<Engine>(); e->MP = std::move(q.MP); e->be = std::move(q.be);
  const OpenResult* ch = nullptr; for (const OpenResult& r : q.tried) if (r.chosen) ch = &r;
  ad->engines.push_back(e);
  setProp(env, res, "ok", mkBool(env, true));
  setProp(env, res, "handle", mkNum(env, (double)(ad->engines.size() - 1)));
  setProp(env, res, "backend", mkStr(env, ch ? ch->spec : q.backend)); setProp(env, res, "kind", mkStr(env, e->be->kind)); setProp(env, res, "name", mkStr(env, e->be->name));
  setProp(env, res, "threads", mkNum(env, e->be->threads)); setProp(env, res, "maxOutBytes", mkNum(env, (double)e->be->outBytes));
  // 单次内核调用能容纳的场数（超过就自动分块）；CPU 后端不分块，报 0
  setProp(env, res, "maxSortiesFull", mkNum(env, e->be->outBytes ? (double)e->be->capacity(1) : 0)); setProp(env, res, "maxSortiesReport", mkNum(env, e->be->outBytes ? (double)e->be->capacity(2) : 0)); setProp(env, res, "maxSortiesFlags", mkNum(env, e->be->outBytes ? (double)e->be->capacity(0) : 0));
  setProp(env, res, "openMs", mkNum(env, q.openMs));
  setProp(env, res, "selfTestStatus", mkStr(env, !ch || ch->selfTest < 0 ? "skipped" : "passed"));   // 打开时做没做自检（不过的话根本不会走到这里）
  setProp(env, res, "cache", ch && ch->hasCache ? mkCache(env, ch->cache) : mkNull(env));
  setProp(env, res, "cudaLoadMs", ch && ch->kind == "cuda" ? mkNum(env, ch->cudaLoadMs) : mkNull(env));
  setProp(env, res, "fallback", mkBool(env, e->be->fallbackEnabled()));
  const bool gpu = e->be->kind != "cpu";
  setProp(env, res, "timeoutBaseMs", gpu ? mkNum(env, e->be->toBaseMs) : mkNull(env)); setProp(env, res, "timeoutPerSortieUs", gpu ? mkNum(env, e->be->toPerSortieUs) : mkNull(env));
  setProp(env, res, "tried", arr);
  return res;
}
static napi_value fnOpen(napi_env env, napi_callback_info info) {
  OpenReq q; if (!parseOpen(env, info, "open", q)) return nullptr;
  execOpen(q);
  std::string err; napi_value r = openResult(env, q, err);
  return r ? r : fail(env, err);
}
static napi_value fnOpenAsync(napi_env env, napi_callback_info info) {
  std::shared_ptr<OpenReq> q = std::make_shared<OpenReq>(); if (!parseOpen(env, info, "openAsync", *q)) return nullptr;
  Task* t = new Task(); t->exec = [q] { execOpen(*q); }; t->done = [q](napi_env e, std::string& err) { return openResult(e, *q, err); }; t->cancel = q->cancel;
  return startTask(env, t, "kcsim.openAsync");
}

// ---- 资格核对
struct QualReq {
  std::string spec; OpenOpts o; QualOpts qo; std::vector<QualItem> items;
  bool ok = false; std::string why, name, kind; double openMs = 0, gpuMs = 0, refMs = 0, totalMs = 0; bool hung = false, hasCache = false; ClCacheInfo cache;
  std::vector<QualItemResult> res; QualSummary sum;
  std::shared_ptr<KcCancel> cancel = std::make_shared<KcCancel>();
};
static bool parseHex64(const std::string& s, uint64_t& v) { if (s.size() != 16) return false; v = 0; for (char c : s) { int d = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1; if (d < 0) return false; v = v * 16 + d; } return true; }
static bool parseQualify(napi_env env, napi_callback_info info, const char* fn, QualReq& q) {
  size_t argc = 3; napi_value argv[3] = {nullptr, nullptr, nullptr}; napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::string pre = std::string(fn) + ": "; bool isArr = false; uint32_t n = 0;
  if (argc < 2 || !argStr(env, argv[0], q.spec)) { fail(env, std::string(fn) + "(spec, items, opts): spec 必须是后端名"); return false; }
  if (napi_is_array(env, argv[1], &isArr) != 0 || !isArr || napi_get_array_length(env, argv[1], &n) != 0 || n < 1) { fail(env, pre + "items 必须是非空数组"); return false; }
  for (uint32_t i = 0; i < n; i++) {
    napi_value x, v; if (napi_get_element(env, argv[1], i, &x) != 0 || typeOf(env, x) != napi_object) { fail(env, pre + "items 的元素必须是对象"); return false; }
    QualItem it; const float* p = nullptr; size_t np = 0; std::string s;
    if (has(env, v = getProp(env, x, "name"))) argStr(env, v, it.name);
    if (!argF32(env, getProp(env, x, "MP"), &p, &np) || np < 1) { fail(env, pre + "item.MP 必须是非空的 Float32Array"); return false; } it.MP.assign(p, p + np);
    if (!argF32(env, getProp(env, x, "FP"), &p, &np)) { fail(env, pre + "item.FP 必须是 Float32Array"); return false; }
    if (!argU32(env, getProp(env, x, "nLoad"), &it.nLoad) || it.nLoad < 1 || np < (size_t)it.nLoad * L_N) { fail(env, pre + "item.nLoad 不对（或 FP 不够长）"); return false; }
    it.FP.assign(p, p + (size_t)it.nLoad * L_N);
    if (!argU32(env, getProp(env, x, "seed"), &it.seed) || !argU32(env, getProp(env, x, "nTrials"), &it.nTrials) || it.nTrials < 1) { fail(env, pre + "item.seed / nTrials 不对"); return false; }
    if (has(env, v = getProp(env, x, "trial0")) && !argU32(env, v, &it.trial0)) { fail(env, pre + "item.trial0 不对"); return false; }
    if ((double)it.nLoad * it.nTrials * (K_OUT + K_REP) * 4.0 > 1073741824.0) { fail(env, pre + "item 太大（一批的报告模式记录超过 1 GB）"); return false; }
    std::string wf, wl;
    if (has(env, v = getProp(env, x, "wantFull")) && argStr(env, v, wf) && has(env, getProp(env, x, "wantFlags")) && argStr(env, getProp(env, x, "wantFlags"), wl)) {
      if (!parseHex64(wf, it.wantFull) || !parseHex64(wl, it.wantFlags)) { fail(env, pre + "item.wantFull / wantFlags 必须是 16 位十六进制"); return false; }
      it.hasWant = true;
    }
    std::string wr;   // （第 9 块之七：报告模式的期望摘要，可以不给——旧核对集没有）
    if (has(env, v = getProp(env, x, "wantRep")) && argStr(env, v, wr)) { if (!parseHex64(wr, it.wantRep)) { fail(env, pre + "item.wantRep 必须是 16 位十六进制"); return false; } it.hasWantRep = true; }
    q.items.push_back(std::move(it));
  }
  if (argc > 2 && has(env, argv[2])) {
    napi_value op = argv[2], v; if (typeOf(env, op) != napi_object) { fail(env, pre + "opts 必须是对象"); return false; }
    std::string err; if (!parseCommonOpts(env, op, q.o, err)) { fail(env, pre + err); return false; }
    if (has(env, v = getProp(env, op, "computeRef")) && napi_get_value_bool(env, v, &q.qo.computeRef) != 0) { fail(env, pre + "computeRef 必须是 true / false"); return false; }
    if (has(env, v = getProp(env, op, "stopOnFail")) && napi_get_value_bool(env, v, &q.qo.stopOnFail) != 0) { fail(env, pre + "stopOnFail 必须是 true / false"); return false; }
    if (has(env, v = getProp(env, op, "flags")) && napi_get_value_bool(env, v, &q.qo.flags) != 0) { fail(env, pre + "flags 必须是 true / false"); return false; }
    if (has(env, v = getProp(env, op, "digestOnly")) && napi_get_value_bool(env, v, &q.qo.digestOnly) != 0) { fail(env, pre + "digestOnly 必须是 true / false"); return false; }
    uint32_t u = 0; if (has(env, v = getProp(env, op, "refThreads"))) { if (!argU32(env, v, &u) || u < 1 || u > 256) { fail(env, pre + "refThreads 必须是 1 ~ 256"); return false; } q.qo.refThreads = (int)u; }
  }
  // 资格核对：不自检、不回退、不读故障注入（fault 选项与环境变量 KCSIM_FAULT 都不用——9c 时环境变量漏了进来，能把「不过」写进缓存）
  q.o.selfTest = false; q.o.fallback = false; q.o.allowIntegrated = true; q.o.fault.clear(); q.o.faultFromEnv = false;
  return true;
}
static void execQualify(QualReq& q) {
  double t0 = nowMs(); std::vector<OpenResult> tried; std::string err;
  q.o.cancel = q.cancel.get(); q.qo.cancel = q.cancel.get();
  std::unique_ptr<Backend> be = kcOpen(q.spec, q.items[0].MP, q.o, tried, err);
  q.openMs = nowMs() - t0;
  for (const OpenResult& r : tried) if (r.chosen && r.hasCache) { q.hasCache = true; q.cache = r.cache; }
  if (!be) { q.why = "打不开: " + err; q.sum.runError = true; q.sum.cancelled = q.cancel->on(); q.totalMs = nowMs() - t0; return; }
  q.name = be->name; q.kind = be->kind;
  { KcCancelScope cs(q.cancel.get(), be.get()); q.ok = kcQualify(*be, q.items, q.qo, q.res, q.why, q.gpuMs, q.refMs, q.sum); }
  if (q.cancel->on()) q.sum.cancelled = true;
  q.hung = be->hung();
  be->close();
  if (q.hung) be.release();   // 超时过：设备对象不释放（见 backends.h 文件头）
  q.totalMs = nowMs() - t0;
}
static napi_value qualifyResult(napi_env env, QualReq& q, std::string&) {
  napi_value o; napi_create_object(env, &o);
  setProp(env, o, "ok", mkBool(env, q.ok)); setProp(env, o, "why", mkStr(env, q.why)); setProp(env, o, "backend", mkStr(env, q.spec));
  setProp(env, o, "name", mkStr(env, q.name)); setProp(env, o, "kind", mkStr(env, q.kind));
  setProp(env, o, "openMs", mkNum(env, q.openMs)); setProp(env, o, "gpuMs", mkNum(env, q.gpuMs)); setProp(env, o, "refMs", mkNum(env, q.refMs)); setProp(env, o, "totalMs", mkNum(env, q.totalMs));
  setProp(env, o, "hung", mkBool(env, q.hung)); setProp(env, o, "cache", q.hasCache ? mkCache(env, q.cache) : mkNull(env));
  setProp(env, o, "mismatch", mkBool(env, q.sum.mismatch)); setProp(env, o, "runError", mkBool(env, q.sum.runError || q.hung));
  setProp(env, o, "incomplete", mkBool(env, q.sum.incomplete)); setProp(env, o, "cancelled", mkBool(env, q.sum.cancelled));
  napi_value arr; napi_create_array_with_length(env, q.res.size(), &arr);
  for (size_t i = 0; i < q.res.size(); i++) {
    const QualItemResult& r = q.res[i]; napi_value x; napi_create_object(env, &x);
    setProp(env, x, "name", mkStr(env, r.name)); setProp(env, x, "full", mkStr(env, kcHex64(r.full))); setProp(env, x, "flags", mkStr(env, kcHex64(r.flags)));
    setProp(env, x, "okFull", r.okFull < 0 ? mkNull(env) : mkBool(env, r.okFull != 0)); setProp(env, x, "okFlags", r.okFlags < 0 ? mkNull(env) : mkBool(env, r.okFlags != 0));
    setProp(env, x, "badFull", mkNum(env, (double)r.badFull)); setProp(env, x, "badFlags", mkNum(env, (double)r.badFlags));
    setProp(env, x, "rep", r.okRep < 0 && !r.rep ? mkNull(env) : mkStr(env, kcHex64(r.rep))); setProp(env, x, "okRep", r.okRep < 0 ? mkNull(env) : mkBool(env, r.okRep != 0)); setProp(env, x, "badRep", mkNum(env, (double)r.badRep)); setProp(env, x, "okRepMain", r.okRepMain < 0 ? mkNull(env) : mkBool(env, r.okRepMain != 0)); setProp(env, x, "badRepMain", mkNum(env, (double)r.badRepMain));
    setProp(env, x, "ms", mkNum(env, r.ms)); setProp(env, x, "refMs", mkNum(env, r.refMs)); setProp(env, x, "err", mkStr(env, r.err));
    napi_set_element(env, arr, (uint32_t)i, x);
  }
  setProp(env, o, "items", arr);
  return o;
}
static napi_value fnQualify(napi_env env, napi_callback_info info) {
  QualReq q; if (!parseQualify(env, info, "qualify", q)) return nullptr;
  execQualify(q); std::string err; return qualifyResult(env, q, err);
}
static napi_value fnQualifyAsync(napi_env env, napi_callback_info info) {
  std::shared_ptr<QualReq> q = std::make_shared<QualReq>(); if (!parseQualify(env, info, "qualifyAsync", *q)) return nullptr;
  Task* t = new Task(); t->exec = [q] { execQualify(*q); }; t->done = [q](napi_env e, std::string& err) { return qualifyResult(e, *q, err); }; t->cancel = q->cancel;
  return startTask(env, t, "kcsim.qualifyAsync");
}

// run / runSync 共用的参数检查。成功时 eng / fp / 各数值就绪，words = 结果的字数
struct RunArgs { std::shared_ptr<Engine> eng; const float* fp = nullptr; uint32_t nLoad = 0, seed = 0, nTrials = 0, trial0 = 0; int full = 0; size_t words = 0; };
static bool parseRun(napi_env env, napi_callback_info info, const char* fn, RunArgs& a) {
  size_t argc = 7; napi_value argv[7] = {nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr}; napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  const std::string usage = std::string(fn) + "(handle, FP, nLoad, seed, nTrials, trial0, full)";
  if (argc < 5) { fail(env, usage + ": 参数不够"); return false; }
  int which = 0; a.eng = argEngine(env, argv[0], &which);
  if (which == 0) { fail(env, usage + ": 句柄无效"); return false; }
  if (which == 1) { fail(env, std::string(fn) + ": 引擎已关闭"); return false; }
  size_t nfp = 0; if (!argF32(env, argv[1], &a.fp, &nfp)) { fail(env, usage + ": FP 必须是 Float32Array"); return false; }
  if (!argU32(env, argv[2], &a.nLoad) || a.nLoad < 1) { fail(env, usage + ": nLoad 必须是正整数"); return false; }
  if (!argU32(env, argv[3], &a.seed)) { fail(env, usage + ": seed 必须是 0 ~ 2^32-1 的整数"); return false; }
  if (!argU32(env, argv[4], &a.nTrials) || a.nTrials < 1) { fail(env, usage + ": nTrials 必须是正整数"); return false; }
  if (argc > 5 && has(env, argv[5]) && !argU32(env, argv[5], &a.trial0)) { fail(env, usage + ": trial0 必须是 0 ~ 2^32-1 的整数"); return false; }
  // 第 9 块之七（9g）：full = false / 0（只取标志）| true / 1（完整记录）| 2 或 'report'（报告模式：每场完整记录 K_OUT 个字 + 报告记录 K_REP 个字）
  if (argc > 6 && has(env, argv[6])) {
    const int ty = typeOf(env, argv[6]); bool b = false; uint32_t u = 0; std::string s;
    if (ty == napi_boolean && napi_get_value_bool(env, argv[6], &b) == 0) a.full = b ? 1 : 0;
    else if (ty == napi_number && argU32(env, argv[6], &u) && u <= 2) a.full = (int)u;
    else if (ty == napi_string && argStr(env, argv[6], s) && s == "report") a.full = 2;
    else { fail(env, usage + ": full 必须是 true / false、0 / 1 / 2 或 'report'"); return false; }
  }
  if (nfp < (size_t)a.nLoad * L_N) { fail(env, usage + ": FP 的长度不够 nLoad 个配装（每个 " + std::to_string(L_N) + " 个 float）"); return false; }
  if ((double)a.trial0 + (double)a.nTrials > 4294967296.0) { fail(env, usage + ": trial0 + nTrials 超出 32 位"); return false; }
  double bytes = (double)a.nLoad * (double)a.nTrials * (double)kcStride(a.full) * 4.0;
  if (bytes > MAX_RESULT_BYTES) { fail(env, usage + ": 一次调用的结果超过 2 GB，请分几段场次调用"); return false; }
  a.words = (size_t)a.nLoad * a.nTrials * kcStride(a.full);
  return true;
}
static bool makeOut(napi_env env, size_t words, uint32_t** data, napi_value* ta) {
  void* d = nullptr; napi_value ab;
  if (napi_create_arraybuffer(env, words * 4, &d, &ab) != 0 || napi_create_typedarray(env, napi_uint32_array, words, ab, 0, ta) != 0) { fail(env, "分配结果缓冲失败"); return false; }
  *data = (uint32_t*)d; return true;
}

static napi_value fnRunSync(napi_env env, napi_callback_info info) {
  RunArgs a; if (!parseRun(env, info, "runSync", a)) return nullptr;
  uint32_t* out = nullptr; napi_value ta; if (!makeOut(env, a.words, &out, &ta)) return nullptr;
  std::string err; uint32_t calls = 0;
  double ms = a.eng->be->run(a.fp, a.nLoad, a.seed, a.nTrials, a.trial0, a.full, out, &err, &calls);
  if (ms < 0) return fail(env, "runSync: " + err);
  a.eng->lastMs = ms; a.eng->lastCalls = calls;
  return ta;
}

static void jobExecute(napi_env, void* data) {   // 线程池线程：不能碰任何 JS 的东西
  Job* j = (Job*)data;
  j->ms = j->eng->be->run(j->fp.data(), j->nLoad, j->seed, j->nTrials, j->trial0, j->full, j->out, &j->err, &j->calls);
}
static void jobComplete(napi_env env, napi_status status, void* data);
static bool jobStart(napi_env env, Job* j) {
  napi_value name = mkStr(env, "kcsim.run");
  if (napi_create_async_work(env, nullptr, name, jobExecute, jobComplete, j, &j->work) != 0) return false;
  if (napi_queue_async_work(env, j->work) != 0) { napi_delete_async_work(env, j->work); j->work = nullptr; return false; }
  return true;
}
static void jobSettle(napi_env env, Job* j, const std::string* err) {
  napi_value v = nullptr;
  if (!err && napi_get_reference_value(env, j->outRef, &v) == 0 && v) napi_resolve_deferred(env, j->deferred, v);
  else { napi_value e; napi_create_error(env, nullptr, mkStr(env, err ? *err : std::string("run: 结果缓冲丢失")), &e); napi_reject_deferred(env, j->deferred, e); }
  if (j->outRef) napi_delete_reference(env, j->outRef);
  if (j->work) napi_delete_async_work(env, j->work);
  delete j;
}
static void jobComplete(napi_env env, napi_status status, void* data) {   // 回到 JS 线程
  Job* j = (Job*)data; std::shared_ptr<Engine> e = j->eng;
  if (status == 0 && j->ms >= 0) { e->lastMs = j->ms; e->lastCalls = j->calls; jobSettle(env, j, nullptr); }
  else { std::string msg = "run: " + (status != 0 ? std::string("调用被取消") : j->err); jobSettle(env, j, &msg); }
  // 接着发队列里的下一个
  e->busy = false;
  while (!e->busy && !e->waiting.empty()) {
    Job* n = e->waiting.front(); e->waiting.pop_front();
    if (jobStart(env, n)) e->busy = true; else { std::string msg = "run: 提交到线程池失败"; jobSettle(env, n, &msg); }
  }
}
static napi_value fnRun(napi_env env, napi_callback_info info) {
  RunArgs a; if (!parseRun(env, info, "run", a)) return nullptr;
  uint32_t* out = nullptr; napi_value ta; if (!makeOut(env, a.words, &out, &ta)) return nullptr;
  Job* j = new Job(); j->eng = a.eng; j->fp.assign(a.fp, a.fp + (size_t)a.nLoad * L_N);
  j->nLoad = a.nLoad; j->seed = a.seed; j->nTrials = a.nTrials; j->trial0 = a.trial0; j->full = a.full; j->out = out;
  napi_value promise;
  if (napi_create_reference(env, ta, 1, &j->outRef) != 0 || napi_create_promise(env, &j->deferred, &promise) != 0) {
    if (j->outRef) napi_delete_reference(env, j->outRef); delete j; return fail(env, "run: 创建 Promise 失败");
  }
  Engine* e = a.eng.get();
  if (e->busy) e->waiting.push_back(j);
  else if (jobStart(env, j)) e->busy = true;
  else { std::string msg = "run: 提交到线程池失败"; jobSettle(env, j, &msg); }
  return promise;
}

static napi_value fnSelfTest(napi_env env, napi_callback_info info) {
  size_t argc = 4; napi_value argv[4] = {nullptr, nullptr, nullptr, nullptr}; napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  int which = 0; std::shared_ptr<Engine> e = argc >= 3 ? argEngine(env, argv[0], &which) : nullptr;
  if (which == 1) return fail(env, "selfTest: 引擎已关闭");
  if (!e) return fail(env, "selfTest(handle, FP, nLoad, nTrials = 2000): 句柄无效");
  const float* fp = nullptr; size_t nfp = 0; uint32_t nLoad = 0, nTrials = 2000;
  if (!argF32(env, argv[1], &fp, &nfp)) return fail(env, "selfTest: FP 必须是 Float32Array");
  if (!argU32(env, argv[2], &nLoad) || nLoad < 1 || nfp < (size_t)nLoad * L_N) return fail(env, "selfTest: nLoad 超出范围");
  if (argc > 3 && has(env, argv[3]) && (!argU32(env, argv[3], &nTrials) || nTrials < 1)) return fail(env, "selfTest: nTrials 必须是正整数");
  if ((double)nLoad * nTrials > 4.0e6) return fail(env, "selfTest: 批太大（自检要在 CPU 单线程上算一遍，最多 400 万场）");
  std::string why; bool ok = kcSelfTest(*e->be, e->MP, fp, nLoad, nTrials, why);
  napi_value o; napi_create_object(env, &o); setProp(env, o, "ok", mkBool(env, ok)); setProp(env, o, "detail", mkStr(env, ok ? "两种输出方式都与 CPU 单线程目标逐位相同" : why));
  return o;
}
static napi_value fnStats(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1] = {nullptr}; napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  int which = 0; std::shared_ptr<Engine> e = argc >= 1 ? argEngine(env, argv[0], &which) : nullptr; if (!e) return fail(env, "stats(handle): 句柄无效");
  napi_value o; napi_create_object(env, &o);
  setProp(env, o, "lastMs", mkNum(env, e->lastMs)); setProp(env, o, "lastCalls", mkNum(env, e->lastCalls));
  setProp(env, o, "pending", mkNum(env, (double)(e->waiting.size() + (e->busy ? 1 : 0)))); setProp(env, o, "closed", mkBool(env, which == 1));
  // 第 9 块之三：超时 / 出错回退的记录
  KcFallbackInfo f = e->be->fallbackInfo();
  setProp(env, o, "hung", mkBool(env, e->be->hung()));
  { static const char* RS[] = {"open", "queued", "done", "leaked"}; const int rs = e->be->releaseState(); setProp(env, o, "release", mkStr(env, RS[rs >= 0 && rs < 4 ? rs : 0])); }
  setProp(env, o, "fallbackCount", mkNum(env, f.count)); setProp(env, o, "fallbackFailures", mkNum(env, f.failures));
  setProp(env, o, "fallbackActive", mkBool(env, f.active)); setProp(env, o, "fallbackCpuRuns", mkNum(env, f.cpuRuns));
  setProp(env, o, "lastFallbackOk", (f.count || f.failures) ? mkBool(env, f.lastOk) : mkNull(env));
  setProp(env, o, "lastFallbackReason", (f.count || f.failures) ? mkStr(env, f.reason) : mkNull(env)); setProp(env, o, "lastFallbackTimedOut", mkBool(env, f.timedOut));
  setProp(env, o, "lastFallbackGpuMs", mkNum(env, f.gpuMs)); setProp(env, o, "lastFallbackCpuMs", mkNum(env, f.cpuMs));
  // 9c-3：排队等设备失败（别的引擎一直占着同一块卡）、只把那一批改用 CPU 重算的次数（不永久回退）
  setProp(env, o, "slotWaitFallbacks", mkNum(env, f.slotWaits));
  setProp(env, o, "lastSlotWaitReason", f.slotWaits ? mkStr(env, f.slotReason) : mkNull(env)); setProp(env, o, "lastSlotWaitMs", mkNum(env, f.slotGpuMs));
  return o;
}
// 关闭：释放 OpenCL 对象 / CUDA 显存、模块、上下文。正在跑的那次调用会在下一个分块边界停下（其 Promise 被拒绝），
// 这里等它让出后端再释放；还在排队的调用轮到时直接被拒绝。重复关闭、关无效句柄都只是返回 false。
static napi_value fnClose(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1] = {nullptr}; napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  int which = 0; std::shared_ptr<Engine> e = argc >= 1 ? argEngine(env, argv[0], &which) : nullptr;
  if (which == 2) e->be->close();
  return mkBool(env, which == 2);
}

// 第 9 块之三：进程要退出了（js/native.js 在 process 的 'exit' 事件里调）：叫停这个环境里全部引擎正在等显卡 / 在 CPU 上回退的调用（不拿锁、不释放），
// 让 libuv 线程池的线程马上结束——process.exit() 之后 Node 要等线程池的线程结束才退出，不叫停的话会被卡在显卡上的调用拖到时限。
// 9c-2：线程池里还没做完的 openAsync / qualifyAsync 也叫停（自检 / 核对里的 run、核对时 CPU 上算期望值都马上停；OpenCL 的编译打断不了，编完才停）
static napi_value fnShutdown(napi_env env, napi_callback_info) {
  AddonData* ad = addonData(env); uint32_t n = 0;
  if (ad) {
    for (auto& e : ad->engines) if (e && e->be && !e->be->closed()) { e->be->abort(); n++; }
    for (auto& c : ad->pending) if (c && !c->on()) { c->cancel(); n++; }
  }
  napi_value r; napi_create_uint32(env, n, &r); return r;
}
// 环境退出（进程结束 / worker 结束）时把没关的引擎都关掉。第 9 块之三：每个最多等 200 ms 拿锁（正在跑的调用会被取消；
// 卡在显卡上的调用不等，设备对象不释放），不让退出卡住。9c-2：拿不到锁时由持锁的那次 run 退出时释放（见 backends.h 的 close）
static void addonFinalize(napi_env, void* data, void*) {
  AddonData* ad = (AddonData*)data;
  for (auto& e : ad->engines) if (e && e->be) e->be->close(200);
  delete ad;
}

// ---- 9c-3：资格核对锁的「本进程持有表」（js/native.js 的 takeLock 用）。原生模块在一个进程里只加载一次，这张表由主线程和各个 worker 共用：
//   锁文件里的 pid 是本进程、token 却不在表里 = 持有它的 worker 已经没了（被 worker.terminate() 之类）-> native.js 立即当残留接管。
//   每个 JS 环境退出时（含 worker.terminate()：不触发 'exit' 事件，但环境清理钩子照样跑）删掉这个环境登记的、内容仍是自己 token 的锁文件。
struct LockReg { std::string path; napi_env env; };
static std::mutex& lockMu() { static std::mutex* m = new std::mutex(); return *m; }                       // 故意不析构：进程退出时别的线程可能还在用
static std::map<std::string, LockReg>& lockTab() { static auto* t = new std::map<std::string, LockReg>(); return *t; }
static napi_value fnLockRegister(napi_env env, napi_callback_info info) {   // lockRegister(lockFile, token)
  size_t argc = 2; napi_value argv[2] = {nullptr, nullptr}; napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string p, tok; if (argc < 2 || !argStr(env, argv[0], p) || !argStr(env, argv[1], tok) || tok.empty()) return fail(env, "lockRegister(lockFile, token): 参数不对");
  { std::lock_guard<std::mutex> lk(lockMu()); lockTab()[tok] = LockReg{p, env}; }
  return mkBool(env, true);
}
static napi_value fnLockUnregister(napi_env env, napi_callback_info info) {   // lockUnregister(token) -> 原来在不在表里
  size_t argc = 1; napi_value argv[1] = {nullptr}; napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string tok; if (argc < 1 || !argStr(env, argv[0], tok)) return fail(env, "lockUnregister(token): 参数不对");
  std::lock_guard<std::mutex> lk(lockMu()); return mkBool(env, lockTab().erase(tok) > 0);
}
static napi_value fnLockHeld(napi_env env, napi_callback_info info) {   // lockHeld(token) -> 本进程里（任何一个 JS 环境）是否有人登记持有它
  size_t argc = 1; napi_value argv[1] = {nullptr}; napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string tok; if (argc < 1 || !argStr(env, argv[0], tok)) return fail(env, "lockHeld(token): 参数不对");
  std::lock_guard<std::mutex> lk(lockMu()); return mkBool(env, lockTab().count(tok) > 0);
}
// 环境清理钩子：删掉这个环境登记的锁（锁文件的内容里仍是自己的 token 才删——已经被别人接管 / 换成新锁的不碰）。先删文件、再从表里撤，
// 这样删之前别的 worker 一直把它当「有人持有」，不会在这中间判残留、建新锁、又被这里删掉
static void lockEnvCleanup(void* arg) {
  napi_env env = (napi_env)arg;
  std::lock_guard<std::mutex> lk(lockMu());
  for (auto it = lockTab().begin(); it != lockTab().end();) {
    if (it->second.env != env) { ++it; continue; }
    std::string txt; if (kcReadFile(it->second.path, txt) && txt.find(it->first) != std::string::npos) DeleteFileW(kcWide(it->second.path).c_str());
    it = lockTab().erase(it);
  }
}

extern "C" __declspec(dllexport) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  napi_set_instance_data(env, new AddonData(), addonFinalize, nullptr);
  napi_add_env_cleanup_hook(env, lockEnvCleanup, env);   // 9c-3：环境退出（含 worker.terminate()）时删掉它持有的资格核对锁
  struct { const char* n; napi_callback f; } fns[] = {{"layout", fnLayout}, {"devices", fnDevices}, {"open", fnOpen}, {"openAsync", fnOpenAsync}, {"run", fnRun}, {"runSync", fnRunSync},
                                                     {"selfTest", fnSelfTest}, {"stats", fnStats}, {"close", fnClose}, {"qualify", fnQualify}, {"qualifyAsync", fnQualifyAsync}, {"shutdown", fnShutdown},
                                                     {"lockRegister", fnLockRegister}, {"lockUnregister", fnLockUnregister}, {"lockHeld", fnLockHeld}};
  for (auto& x : fns) { napi_value f; napi_create_function(env, x.n, std::strlen(x.n), x.f, nullptr, &f); napi_set_named_property(env, exports, x.n, f); }
  return exports;
}
extern "C" __declspec(dllexport) int32_t node_api_module_get_api_version_v1() { return 8; }

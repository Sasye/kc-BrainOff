'use strict';
// 原生模块（out/kcsim.node）的 JS 封装。寻优器 / 服务器 / 命令行切换到内核时只用这里的接口。
//
//   const { openEngine, openEngineAsync, devices, layout } = require('./native');
//   const eng = openEngine(MP, { backend: 'auto', sampleFP: FP, sampleLoad: nLoad });          // 同步：阻塞到打开完（首次编译 / 资格核对时可能几秒到几十秒）
//   const eng = await openEngineAsync(MP, { backend: 'auto', sampleFP: FP, sampleLoad: nLoad }); // 异步：编译 / 自检 / 资格核对都在线程池里做，不阻塞 JS 线程
//   const flags = await eng.run(FP, nLoad, seed, nTrials);                // Uint32Array(nLoad * nTrials)：每场 1 个字（记录的第 0 个字）
//   const recs  = await eng.run(FP, nLoad, seed, nTrials, trial0, true);  // Uint32Array(nLoad * nTrials * K_OUT)：完整记录
//   const reps  = await eng.run(FP, nLoad, seed, nTrials, trial0, 'report');   // 第 9 块之七：报告模式，Uint32Array(nLoad * nTrials * (K_OUT + K_REP))（见下）
//   eng.close();
//
// openEngine(MP, opts) -> 引擎对象；openEngineAsync(MP, opts) -> Promise<引擎对象>（选项、结果完全相同）
//   MP    地图参数 Float32Array（compile.js 的 compileBatch 给的 MP），打开时拷贝并上传一次
//   opts  backend         'auto'（默认）| 'cuda' | 'cuda:N' | 'cl:设备名片段' | 'cpu' | 'cpu:N'
//                         'auto' 按 CUDA -> OpenCL 独显 ->（allowIntegrated 时）OpenCL 核显 -> CPU 多线程 的顺序试（2026-12-21 用户定：核显默认不用，没有独显就用 CPU）：
//                           每个显卡后端先自检（同一小批在该后端和内置 CPU 单线程目标上各跑一遍，两种输出方式（第 9 块之七起加上报告模式）都逐位相同才采用），不过就换下一个；
//                           自检过了之后还要过「资格核对」（见下；默认独显、核显都做，结果缓存，每个（设备，驱动，内核）只做一次）：
//                           「核对不过」（摘要不同）或「核对中途出错 / 超时」（当场重试一次仍出错；这次不用、不缓存，下次打开再核对）就换下一个；
//                           核对「做不了」（核对集缺失 / 布局不符 / 缺期望摘要、别的进程一直占着锁、cached-only 没有缓存）时核显换下一个、独显照自检的结果用。
//                         指定后端时（'cl:UHD' 之类）只做自检，不做资格核对：明确点名就照用
//         sampleFP / sampleLoad   自检用的小批（最多用前 4 个配装）。'auto' 必须给；指定显卡后端时给了就自检，不过则抛错
//         selfTestTrials  自检每个配装跑几场（默认 2000）；selfTest: false = 明确不要自检
//         threads         CPU 后端（以及显卡回退时的 CPU）的线程数，默认 min(8, 逻辑核数 / 4)、至少 1（'cpu:N' 写法优先）
//         cacheDir        OpenCL 二进制缓存目录，默认 %LOCALAPPDATA%\kcsim\clcache；cache: false = 不用缓存
//         maxOutBytes     设备端输出缓冲的字节上限，默认 64 MB（请求超过单次能容纳的场数时自动按场次区间分块）
//         kernelSrc / cudaImage   内核源码 / CUDA 预编译映像的路径，默认 kernel/kernel.h 与 out/kcsim_kernel.fatbin
//         （第 9 块之三）
//         allowIntegrated 'auto' 是否试核显，缺省 false（用户 2026-12-21 定；核显只靠资格核对拦不住偶发的数值错误，见 README）。环境变量 KCSIM_ALLOW_INTEGRATED=1。指定后端（'cl:UHD' 之类）不受它影响
//         exclude         'auto' 跳过的候选：名字（backend 或 name）里带这些片段的（不分大小写），如 ['cuda', 'NVIDIA']。环境变量 KCSIM_EXCLUDE（逗号分隔）追加
//         qualify         'auto' 里哪些显卡要过资格核对：'all'（默认：独显也做，5080 上不到 1 秒）| 'igpu'（只有核显）| 'none'（都不做，核显只靠自检——不建议）。环境变量 KCSIM_QUALIFY
//         qualLockWaitMs  别的进程正在做资格核对（锁文件）时最多等多久，默认 180000
//         qualMode        'auto'（默认：有缓存用缓存，没有就当场做）| 'cached-only'（没有缓存就不用这块显卡、也不做核对）| 'rerun'（不看缓存，重做并更新缓存）。环境变量 KCSIM_QUAL_MODE
//         qualSet         核对集文件。环境变量 KCSIM_QUAL_SET；都不给时是 kernel/qual_set.bin（开发目录的 qual/make_qual.js 生成；**发布包里没有这个文件**——
//                         2026-12-21 起核对集由应用在用户的机器上用他自己的港区现场生成（js/qualset.js、js/qualplan.js），应用打开引擎时用这个选项指过去，
//                         建议的路径 qualset.js 的 qualSetFile() = %LOCALAPPDATA%\kcsim\qual_set_<内核 SHA 前 16 位>.bin）。文件不存在 = 核对「做不了」（见上）
//         qualCache       核对结果的缓存文件，默认 %LOCALAPPDATA%\kcsim\igpu_qual.json；false = 不读不写。环境变量 KCSIM_QUAL_CACHE
//         fallback        true（默认）：run 在显卡上超时 / 出错时这一批改用 CPU 重算，之后这个引擎一律走 CPU（见下）；false = 照旧报错
//                         （超时过的引擎不论开没开回退都不再把活交给显卡：false 时之后的 run 报「后端已挂住，请重新打开引擎」）
//         timeoutBaseMs / timeoutPerSortieUs   显卡上每次内核调用的时限 = timeoutBaseMs + 场数 × timeoutPerSortieUs / 1000，默认 20000 ms + 100 µs / 场
//                         （0 = 不设时限；从设备线程真正开始做这次调用时起算，排在同一进程里同一块卡上别的引擎后面的时间不算）。环境变量 KCSIM_TIMEOUT_BASE_MS / KCSIM_TIMEOUT_PER_SORTIE_US
//                         同一块卡上的排队先来先得（9c-3）；只有「占着设备的那件已经超过它自己的时限」的那段时间算进排队者的时限，算满了就放弃排队、只把这一批改用 CPU 重算
//                         （stats().slotWaitFallbacks；不永久回退，之后的 run 仍试显卡——9c-4：那件自己超出时限的时长已经 ≥ 新来者的时限时，新来者在上传之前就放弃、不再重新等一遍）。**占着设备的那件不设时限（timeoutBaseMs: 0）时，排在它后面的引擎一直等**
//                         （排队时间一律不算，只从拿到设备起算——它真挂住的话，同一块卡上的别的引擎也跟着等；同一块卡上有别的引擎时不建议用 0）
//         fault           测试用的故障注入：'error@N' / 'hang@N:毫秒'（打开之后第 N 次 run 在显卡上报错 / 先卡住这么久；N 可以写 *）。环境变量 KCSIM_FAULT。
//                         只对打开之后的 run 起作用：打开时的自检、资格核对一律不读它（所以它不会把「不过」写进核对缓存）
//         数值选项 / 环境变量的值不是有限的数、是负数（或该为正的给了 0）时忽略（用默认值），超出范围时钳到范围内，各给一次警告（console.warn），不让打开失败。
//   引擎对象
//     backend   选中的后端写法（'cuda' / 'cl:NVIDIA GeForce RTX 5080' / 'cpu:8' ...），kind = 'cuda' | 'cl' | 'cpu'，name = 给人看的名字
//     selfTestStatus  打开时的自检：'passed' | 'skipped'（CPU 后端、没给样本或 selfTest: false）；threads（CPU）、
//               openMs（整个打开过程：含没选中的候选、资格核对）、nativeOpenMs（选中的后端自己的打开 + 自检）、
//               maxOutBytes / maxSortiesFull / maxSortiesFlags / maxSortiesReport（单次内核调用能容纳的场数，超过就自动分块；CPU 为 0 = 不分块；第 9 块之七加了报告模式的）
//     qualification   选中的显卡做过资格核对时：{ status: 'passed'（独显也可能是 'error' / 'busy' / 'skipped'：核对做不了、照自检的结果用）, cached, key, ms, file, why, cacheError }；没做是 null
//     fallback / timeoutBaseMs / timeoutPerSortieUs   回退开没开、时限（CPU 后端是 null）
//     tried     每个候选一条 { backend, name, ok, chosen, reason, selfTest, openMs, selfTestMs, cache, cudaLoadMs, qual }：
//               chosen 的那条就是选中的；其余的 reason 说明为什么没选（打不开 / 自检不过 / 资格核对不过 / 核对出错 / 被 exclude 排除 / 排在选中者之后没试）；
//               qual = 这个候选的资格核对 { status: 'passed' | 'failed'（摘要不同）| 'run-error'（中途出错 / 超时，重试一次仍出错）| 'busy'（别的进程正在做）
//                                           | 'skipped'（cached-only 且没有缓存）| 'error'（核对做不了）| 'exception'（核对的流程抛了异常）, cached, ms, why, key, attempts }
//     cache     OpenCL 后端：{ status: 'hit' 命中缓存 | 'compiled' 没有缓存、现场编译 | 'recompiled' 缓存坏了、重编并覆盖 | 'off',
//               file, note, loadMs, buildMs, saveMs, binBytes }；别的后端是 null（CUDA 另有 cudaLoadMs）
//     run(FP, nLoad, seed, nTrials, trial0 = 0, full = false) -> Promise<Uint32Array>   在 libuv 线程池里跑，不阻塞 JS 线程
//     runSync(同上) -> Uint32Array                                                       阻塞到算完
//         FP = nLoad 个配装参数块（Float32Array，每个 layout().L_N 个 float）。异步调用在提交时拷贝 FP，之后可以立刻改写它。
//         算的是场次 [trial0, trial0 + nTrials)；结果按 [配装][场次] 排，full 为假每场 1 个字，为真每场 K_OUT 个字。
//         （第 9 块之七）full = 'report'（或 2）= 报告模式：每场 K_OUT + K_REP 个字——前 K_OUT 个字是主记录（与 full = true 逐位相同：报告只记录、不取随机数），
//         后 K_REP 个字是报告记录（路线的顺序 / 每战的节点·评价·索敌·阵型·沉没的敌舰 / 洋上補給 / 沉没返还 / 陆航各波·各节点·噴式强袭·回来的机数·基地空袭 / 支援的按节点与按舰队，
//         布局见 kernel/kernel.h 的 RP_* 与 README「报告模式」；参考解码 compile.js 的 reportDecoder（按场解码成 simulateOneSortie 的单场对象里缺的那几项）与 mainRecords（只取主记录））。
//         寻优器不用它。分块、maxOutBytes、超时 / 回退、分段性质对报告模式同样成立（单次能容纳的场数按 K_OUT + K_REP 的步长算：maxSortiesReport）。
//     runReport(FP, nLoad, seed, nTrials, trial0 = 0) / runReportSync(同上)   = run / runSync(…, 'report')
//         同一个种子下每一场只由（种子，场次序号，配装）决定：分段算、分块算、换后端算、回退到 CPU 算都逐位相同。
//         同一个引擎的调用排队串行执行；多个引擎之间互不相干。
//     selfTest(FP, nLoad, nTrials = 2000) -> { ok, detail }
//     stats() -> { lastMs, lastCalls, pending, closed, hung, fallbackCount, fallbackFailures, fallbackActive, fallbackCpuRuns, lastFallbackOk, lastFallbackReason,
//                  lastFallbackTimedOut, lastFallbackGpuMs, lastFallbackCpuMs, slotWaitFallbacks, lastSlotWaitReason, lastSlotWaitMs }
//               fallbackCount = 显卡失败、CPU 重算成功的批数；fallbackFailures = CPU 重算也没完成（例如被 close 打断）的批数（这时 fallbackActive 不置位）
//               slotWaitFallbacks（9c-3）= 排队等设备失败（同一块卡上别的引擎超过它的时限、一直占着设备）、只把那一批改用 CPU 重算成功的批数——这个引擎自己没出错，
//               不算进 fallbackCount、不置 fallbackActive，之后的 run 仍试显卡；lastSlotWaitReason / lastSlotWaitMs = 最近一次的原因、在显卡那边排队等掉的毫秒数
//     close()   释放显存 / OpenCL 对象 / CUDA 上下文（显卡正在算一个很长的调用时，释放排在它后面由设备线程做，close 不等它）；之后再调用 run / runSync 会报错（run 是被拒绝的 Promise）
//
// 资格核对（一块显卡第一次被 'auto' 选中时）：核对集（发布版：应用用用户港区的舰队现场生成的批，见 js/qualset.js；开发目录：backend_check.js 的全部批）在这块显卡上跑完，
//   两种输出方式的摘要都与 CPU 单线程算的期望值相同才算过（在第一处不同停下）。第 9 块之七起核对集的条目另带报告模式的摘要 wantRep：完整记录改用报告模式跑一次，
//   主记录部分照旧比 wantFull，报告记录比 wantRep（旧核对集没有 wantRep 时照旧只比两种输出）。这块显卡先照常打开并通过自检，核对另开一个同设备的实例做。
//   结果缓存在 qualCache，键 = 'qk3' +（设备名，设备标识 devId，驱动版本，CUDA 的 fatbin 的 SHA-256，内核源码的 SHA-256（换行统一成 LF 再算），核对集的 SHA-256；
//   期望值当场在 CPU 上算时另加 kcsim.node 的 SHA-256；OpenCL 给了 clOptions 时另加它）——任何一项变了就重新核对；9c 的旧格式条目（没有前缀）、9c-2 的 'qk2' 条目一律当作没有命中。
//   设备标识（9c-3）：CUDA 是 PCI 位置 + UUID，OpenCL 尽力而为（PCI 位置 / UUID 的扩展），都取不到时是「同一平台同名的第 N 个」（devices() 的 devId）——同型号的两块卡各有各的结论。
//   驱动版本：OpenCL 是 CL_DRIVER_VERSION，CUDA 是 nvcuda.dll 的文件版本（9c 用的是 CUDA API 版本，升级驱动它不变）；文件版本取不到时退到 nvcuda.dll 的大小 + 修改时间（9c-3）。
//   用核对集里存的期望值时 kcsim.node 的主机端代码不进键：只改了主机端（启动配置、分块之类）不会触发重新核对，那一层靠每次打开时的自检兜底。
//   只有「摘要不同」才缓存「不过」；通过也缓存。中途出错 / 超时 / 打不开 / 被取消不缓存：当场重试一次，仍出错就这次不用这块显卡，下次打开再核对。
//   核对在打开的那一刻同步做（openEngine 会阻塞，openEngineAsync 不阻塞 JS 线程）；核显不过就把它标成不可用、auto 落到下一个。
//   核对集是旧内核生成的（内核源码的哈希对不上）时，期望值改成当场在 CPU 上算（多几秒，结论一样可靠）；布局都对不上、或条目缺期望摘要，就判「做不了」（status 'error'，重新生成核对集）。
//   应用现场生成的核对集（js/qualset.js）：头里不写生成时间，同样的输入（同样的批、场数、种子、同一个内核）得到逐字节相同的文件 => 文件的 SHA-256 不变 => 上面的缓存键不变：
//   同一个内核、同一份核对集，每块显卡只核对一次。建议用法：每个内核 SHA 只生成一次（文件名带内核 SHA；qualset.js 的 checkQualSet 说能用就不重生成）；
//   用户换了舰队不必重生成（核对集是用来查设备算错的，只要覆盖到路径，不必跟着舰队变；重生成了内容不同就会重新核对一次，几秒，结论不变）。
//   同一时刻只有一个进程做核对（qualCache 旁边的 .lock 文件，内容是 { pid, threadId, token, time }）：别的进程正在做时等它（最多 qualLockWaitMs），等不到就这次不用核显（status 'busy'，不缓存）。
//   锁的持有者进程已经不在了就立即接管；锁是本进程写的、token 却不在本进程的持有表里（原生模块里全进程共用的一张，主线程与各 worker 都登记在里面）
//   = 持有它的 worker 已经没了（被 worker.terminate()），也立即接管（9c-3）；worker 被 terminate 时原生层的环境清理钩子还会删掉它持有的锁文件；
//   锁文件 15 分钟没刷新（持锁期间每分钟刷新一次 mtime；同步的 openEngine 只在两步之间刷新）也当作残留；
//   接管时先独占地建 <锁>.takeover、再读一次锁、内容没变才删，两个进程同时判残留时不会删掉对方刚建的锁（剩下的极少数时序——持有者正好在这一刻自己放锁——最坏是两边都核对一次，结论相同）；
//   'exit' 事件里删掉自己持有的锁（Ctrl+C / 崩溃时删不了，靠「持有者进程不在了」接管）。
// 运行时的超时 / 出错回退：见 native/backends.h 的文件头。回退之后 stats().fallbackActive 为真，lastFallbackReason 说明原因；要重新用显卡就重新打开引擎。
//   超时不杀线程：卡住的显卡调用留在那个后端自己的设备线程上，驱动返回后线程自己结束；进程退出时不等它（设备对象不释放）。
// 进程退出（process.exit / 自然结束）：'exit' 事件里调 addon.shutdown()，叫停正在等显卡 / 在 CPU 上回退的 run，以及线程池里还没做完的 openEngineAsync / qualifyAsync
//   （自检 / 核对里的调用、CPU 上算期望值都马上停）。例外：OpenCL 正在现场编译时驱动的编译打断不了（5080 约 33 秒），编完才停；worker.terminate() 不触发 'exit'
//   （环境清理时每个引擎最多等 200 ms 拿锁，线程池里的打开 / 核对不叫停；它持有的资格核对锁由环境清理钩子删掉，9c-3）；Ctrl+C 直接结束进程，不涉及这些。
// 叫不停 / 不计时限的几段（9c-3 写明；都在原生层，见 native/backends.h 文件头）：
//   - 叫不停：打开时 CUDA 的 ModuleLoadData、OpenCL 的编译（驱动的调用本身打断不了）、自检里 CPU 单线程的参考计算（selfTestTrials 大时最多 4 × 65536 场；
//     shutdown 叫停的是显卡上的调用，这一段要算完才停）。
//   - 不计时限：上传配装参数、读回结果、setMap（换地图参数）——在调用方线程上、持着引擎的锁做同步拷贝。显卡真挂住而驱动又不复位时，这几步可能一直不返回：
//     调用方（runSync / 线程池线程）卡住，之后的 close() 也卡在引擎的锁上（时限只管「提交内核 + 等它算完」那一段）。进程退出时设备线程若正在驱动调用里，
//     结束线程有卡在驱动的锁里的一般风险（与别的用显卡的程序相同）。
//
// devices() -> [{ backend, kind, name, platform, driver, devId, gpu, integrated, auto }]   本机全部候选，按 'auto' 的尝试顺序（devId 见上「设备标识」）
// layout()  -> { L_N, S_N, C_N, K_OUT, K_OUT_FLAGS, K_REP（第 9 块之七：报告记录的字数）, maxLoad, defaultOutBytes, defaultThreads, defaultCacheDir }
// qualify(spec, opts) / qualifyAsync(spec, opts) -> 对一个后端做一次资格核对（不看、不写缓存），结果同 addon.qualify（见 native/addon.cpp 文件头）；
//   opts 另可给 items（核对集里的批名子集）、computeRef（当场在 CPU 上算期望值并数不同的场数）、stopOnFail（默认 true）
// kernelSha(file) -> 内核源码的 SHA-256（CRLF 统一成 LF 再算；核对集与核对缓存键都用它，qualset.js / make_qual.js 也用它）
// QUAL_SET = 缺省的核对集路径（kernel/qual_set.bin）。发布包里没有这个文件：只是一个路径，require 本模块、打开引擎都不会因此出错（核对按「做不了」处理）
//
// 环境变量 KCSIM_NATIVE_DIR 可以把 kcsim.node / kcsim_kernel.fatbin 指到别的目录（默认 kcsim/out）。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
const OUT = process.env.KCSIM_NATIVE_DIR || path.join(ROOT, 'out');
const NODE_FILE = path.join(OUT, 'kcsim.node');
const addon = require(NODE_FILE);
const KERNEL_SRC = path.join(ROOT, 'kernel', 'kernel.h');
const CUDA_IMAGE = path.join(OUT, 'kcsim_kernel.fatbin');
const QUAL_SET = path.join(ROOT, 'kernel', 'qual_set.bin');
const QUAL_MAGIC = 0x5351434b;   // "KCQS"
const QUAL_LOCK_WAIT_MS = 180000;   // 别的进程正在做资格核对时最多等多久
const QUAL_KEY_VERSION = 'qk3';     // 9c-3 的缓存键格式（加了设备标识 devId；9c 的键没有前缀、9c-2 的是 'qk2'，都不会命中）
const LOCK_STALE_MS = 15 * 60000, LOCK_TOUCH_MS = 60000;
// 本进程持有的资格核对锁（锁文件 -> token），'exit' 时删掉。这张表每个 JS 环境（主线程 / 各个 worker）一份
const heldLocks = new Map();
// 9c-3：全进程（主线程与各 worker）共用的锁持有表在原生模块里（addon.lockRegister / lockHeld / lockUnregister）。配对的 kcsim.node 太旧、没有这几个入口时不用这条规则
const HAS_LOCK_TABLE = typeof addon.lockHeld === 'function' && typeof addon.lockRegister === 'function' && typeof addon.lockUnregister === 'function';
const THREAD_ID = (() => { try { return require('worker_threads').threadId; } catch (e) { return 0; } })();
// process.exit() 时叫停正在等显卡 / 在 CPU 上回退的调用与线程池里的打开 / 核对：Node 退出前要等 libuv 线程池的线程结束（见 addon.cpp 的 shutdown）
process.once('exit', () => {
  try { addon.shutdown(); } catch (e) { /* 退出时不再报错 */ }
  for (const [lock, token] of heldLocks) dropLock(lock, token);
});

function devices() { return addon.devices(); }
function layout() { return addon.layout(); }
const nowMs = () => Number(process.hrtime.bigint()) / 1e6;
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
// 内核源码的哈希：CRLF 统一成 LF 再算（发布仓库被 git 转成 CRLF 时与核对集照样对得上）
function kernelSha(file) { return sha256(Buffer.from(fs.readFileSync(file).toString('latin1').replace(/\r\n/g, '\n'), 'latin1')); }
// 文件的 SHA-256（按路径 + 大小 + 修改时间缓存）：CUDA 的 fatbin、kcsim.node 进核对缓存键
const fileShas = new Map();
function fileSha(file) {
  const st = fs.statSync(file); const k = `${file}|${st.size}|${st.mtimeMs}`;
  if (!fileShas.has(k)) fileShas.set(k, sha256(fs.readFileSync(file)));
  return fileShas.get(k);
}

// ---- 选项 / 环境变量里的数：不是有限的数、负数（或该为正的给了 0）-> 忽略用默认值；超出范围 -> 钳到范围内。各给一次警告
const warned = new Set();
function warnOnce(key, msg) { if (warned.has(key)) return; warned.add(key); console.warn(`[kcsim/native] ${msg}`); }
function numOpt(src, name, v, lo, hi, { int = false, def } = {}) {
  if (v == null || v === '') return def;
  let n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN;
  const dflt = def == null ? '默认值' : `默认值 ${def}`;
  if (!Number.isFinite(n) || n < 0 || (n === 0 && lo > 0)) { warnOnce(`${src}:${name}:bad`, `${src} ${name} = ${JSON.stringify(v)} 不能用（要 ${lo} ~ ${hi} 的数），忽略，用${dflt}`); return def; }
  if (int) n = Math.floor(n);
  if (n < lo || n > hi) { const c = Math.min(hi, Math.max(lo, n)); warnOnce(`${src}:${name}:range`, `${src} ${name} = ${v} 超出 ${lo} ~ ${hi}，按 ${c}`); return c; }
  return n;
}
const NUM_OPTS = {   // 名字 -> [下限, 上限, 整数, 对应的环境变量]
  timeoutBaseMs: [0, 86400000, false, 'KCSIM_TIMEOUT_BASE_MS'], timeoutPerSortieUs: [0, 1e6, false, 'KCSIM_TIMEOUT_PER_SORTIE_US'],
  threads: [1, 256, true], maxOutBytes: [4096, 1073741824, true], selfTestTrials: [1, 65536, true], sampleLoad: [1, 4294967295, true],
};

// ---- 核对集（kernel/qual_set.bin）：'KCQS'、版本、头的长度、JSON 头、deflate 压缩的 float32 数据（各批的 MP 与 FP）
const qualSets = new Map();
function loadQualSet(file) {
  const st = fs.statSync(file); const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (qualSets.has(key)) return qualSets.get(key);
  const raw = fs.readFileSync(file);
  if (raw.length < 12 || raw.readUInt32LE(0) !== QUAL_MAGIC || raw.readUInt32LE(4) !== 1) throw new Error(`${file} 不是核对集文件（或版本不对）`);
  const hl = raw.readUInt32LE(8), head = JSON.parse(raw.subarray(12, 12 + hl).toString('utf8'));
  let items = null;
  const q = { file, head, sha: sha256(raw),
    get items() {   // 数据（解压后约 60 MB）只在真要做核对时才解开；只查缓存时用不到
      if (!items) {
        const body = zlib.inflateSync(raw.subarray(12 + hl)), f32 = new Float32Array(body.buffer, body.byteOffset, body.byteLength / 4);
        items = head.items.map((it) => ({ name: it.name, nLoad: it.nLoad, seed: it.seed, trial0: it.trial0, nTrials: it.nTrials, wantFull: it.wantFull, wantFlags: it.wantFlags, ...(typeof it.wantRep === 'string' ? { wantRep: it.wantRep } : {}),
          MP: f32.subarray(it.mpOff, it.mpOff + it.mpLen), FP: f32.subarray(it.fpOff, it.fpOff + it.nLoad * head.layout.L_N) }));
      }
      return items;
    } };
  qualSets.clear(); qualSets.set(key, q);
  return q;
}
// 这次核对用的条目：布局对不上 / 条目缺期望摘要 -> 抛错（「做不了」）；内核源码的哈希对不上 -> 不带期望值（computeRef）
function qualPlan(o, names) {
  // 2026-12-21：发布包不带核对集（应用现场生成）。文件不存在时给一句明白的话（status 'error'：核显换下一个，独显照自检的结果用）
  if (!fs.existsSync(o.qualSet)) throw Object.assign(new Error(`核对集 ${o.qualSet} 不存在（发布版由应用用 js/qualset.js 现场生成），核对做不了`), { missing: true });
  const L = layout(), q = loadQualSet(o.qualSet);
  const hl = q.head.layout;
  if (hl.L_N !== L.L_N || hl.S_N !== L.S_N || hl.C_N !== L.C_N || hl.K_OUT !== L.K_OUT || (hl.K_REP != null && hl.K_REP !== L.K_REP)) throw Object.assign(new Error(`核对集 ${o.qualSet} 的布局与内核不符（重新生成核对集：js/qualset.js）`), { layoutMismatch: true });
  const ksha = kernelSha(o.kernelSrc);
  const stale = q.head.kernelSha !== ksha;
  if (!stale) {
    const miss = q.head.items.filter((it) => (!names || names.includes(it.name)) && (typeof it.wantFull !== 'string' || typeof it.wantFlags !== 'string')).map((it) => it.name);
    if (miss.length) throw Object.assign(new Error(`核对集 ${o.qualSet} 的条目缺期望摘要（${miss.slice(0, 3).join('、')}${miss.length > 3 ? ' 等' : ''}）：核对做不了（重新生成核对集：js/qualset.js）`), { incomplete: true });
  }
  return { q, kernelSha: ksha, stale,
    get items() {
      let items = q.items; if (names) items = items.filter((it) => names.includes(it.name));
      return stale ? items.map((it) => ({ ...it, wantFull: undefined, wantFlags: undefined, wantRep: undefined })) : items;
    } };
}
function qualOpts(o, extra) {   // 交给 addon.qualify 的选项（不带 fault：资格核对不做故障注入）
  const r = { kernelSrc: o.kernelSrc, cudaImage: o.cudaImage };
  for (const k of ['cacheDir', 'cache', 'threads', 'maxOutBytes', 'timeoutBaseMs', 'timeoutPerSortieUs', 'clOptions']) if (o[k] != null) r[k] = o[k];
  return { ...r, ...extra };
}

// ---- 核对结果的缓存（JSON：{ version: 1, entries: { 键: { device, driver, kernelSha, qualSetSha, fatbinSha, nodeSha, result, why, ms, failed, date } } }）
function readQualCache(file) {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return j && j.version === 1 && j.entries ? j : { version: 1, entries: {} }; } catch (e) { return { version: 1, entries: {} }; }
}
function writeQualCache(file, key, entry) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const j = readQualCache(file); j.entries[key] = entry;
  const tmp = `${file}.tmp${process.pid}_${Date.now()}`;
  try { fs.writeFileSync(tmp, JSON.stringify(j, null, 1)); fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch (e2) { /* 没写出来 */ } throw e; }
}

// ---- 资格核对的锁（qualCache 旁边的 .lock）。内容 { pid, token, time }；见文件头
const lockSleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms) { Atomics.wait(lockSleepCell, 0, 0, ms); }
function readLock(lock) {
  let txt; try { txt = fs.readFileSync(lock, 'utf8'); } catch (e) { return null; }
  let pid = NaN, token = null, threadId = null, j = null; try { j = JSON.parse(txt); } catch (e) { /* 不是 JSON */ }
  if (j && typeof j === 'object') { pid = Number(j.pid); token = j.token || null; threadId = j.threadId == null ? null : Number(j.threadId); } else pid = Number(String(txt).trim());   // 9c 的锁只写了 pid
  return { txt, pid, token, threadId };
}
function pidAlive(pid) {   // true / false；pid 不认识（旧格式写坏了之类）返回 null
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM' ? true : e.code === 'ESRCH' ? false : null; }
}
function dropLock(lock, token) {   // 只删自己的锁（先读后删、比对 token）；删完再从全进程的持有表里撤（顺序见 addon.cpp 的 lockEnvCleanup）
  const cur = readLock(lock); if (cur && cur.token === token) { try { fs.unlinkSync(lock); } catch (e) { /* 已经没了 */ } }
  heldLocks.delete(lock);
  if (HAS_LOCK_TABLE) try { addon.lockUnregister(token); } catch (e) { /* 退出时不再报错 */ }
}
// 删掉判成残留的锁：先独占地建 <锁>.takeover（同一时刻只有一个进程在接管），再读一次锁、内容与刚才判成残留的那份相同才删——
// 别的进程刚建的新锁（token 不同）不会被删。.takeover 自己 30 秒以上没删（接管的进程正好在这几毫秒里崩了）就当作残留删掉。返回 false = 别的进程正在接管
function stealLock(lock, seen) {
  const tk = lock + '.takeover';
  try { fs.writeFileSync(tk, String(process.pid), { flag: 'wx' }); } catch (e) {
    if (e.code === 'EEXIST') { try { if (Date.now() - fs.statSync(tk).mtimeMs > 30000) fs.unlinkSync(tk); } catch (e2) { /* 已经没了 */ } }
    return false;
  }
  try { const cur = readLock(lock); if (cur && cur.txt === seen) fs.unlinkSync(lock); } catch (e) { /* 已经没了 */ } finally { try { fs.unlinkSync(tk); } catch (e) { /* 已经没了 */ } }
  return true;
}
// 拿锁：成功返回 unlock 函数（带 .touch() 刷新 mtime），锁被活着的进程占着返回 null；锁文件写不了（目录只读之类）返回不加锁的 unlock
function takeLock(file) {
  const lock = file + '.lock';
  try { fs.mkdirSync(path.dirname(lock), { recursive: true }); } catch (e) { /* 建不了目录：下面写锁失败，按写不了锁处理 */ }
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  let transient = 0;
  for (let i = 0; i < 4; i++) {
    try {
      // 9c-3：先在全进程的持有表里登记、再建文件——同进程别的 worker 看到这把锁时它一定已经在表里（不会被误判成残留）
      if (HAS_LOCK_TABLE) addon.lockRegister(lock, token);
      try { fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, threadId: THREAD_ID, token, time: new Date().toISOString() }), { flag: 'wx' }); } catch (e) { if (HAS_LOCK_TABLE) addon.lockUnregister(token); throw e; }
      heldLocks.set(lock, token);
      let timer = setInterval(() => { touch(); }, LOCK_TOUCH_MS); if (timer.unref) timer.unref();
      const touch = () => { const cur = readLock(lock); if (cur && cur.token === token) { const t = new Date(); try { fs.utimesSync(lock, t, t); } catch (e) { /* 刷新不了 */ } } };
      const unlock = () => { if (timer) { clearInterval(timer); timer = null; } dropLock(lock, token); };
      unlock.touch = touch; unlock.lockFile = lock;
      return unlock;
    } catch (e) {
      // Windows：锁文件刚被别的进程删掉、还有句柄开着（「待删除」）时，wx 新建同名文件报 EPERM / EACCES 而不是 EEXIST——
      // 这是暂时的（另一个进程正在接管 / 放锁），稍等再试；不能当成「写不了锁」不加锁照做（主线验收时 6 进程抢残留锁偶发 2 个都「拿到」，就是这一条）
      if ((e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY') && transient < 50) { transient++; i--; sleepMs(20); continue; }
      if (e.code !== 'EEXIST') {
        // 重试到底仍然报错：目录本身可写（探测文件写得进）就按「锁被占着」处理，返回 null；目录写不进才是真的写不了锁，不加锁照做
        if (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY') {
          const probe = `${lock}.probe-${token}`;
          try { fs.writeFileSync(probe, ''); fs.unlinkSync(probe); return null; } catch (e2) { /* 目录写不进 */ }
        }
        const u = () => {}; u.touch = () => {}; u.unlocked = e.code || String(e); return u;   // 写不了锁文件：不加锁照做
      }
      const cur = readLock(lock); if (!cur) continue;   // 刚被删掉：再试
      let stale = pidAlive(cur.pid) === false;           // 持有者进程已经不在了：立即接管
      // 9c-3：锁是本进程写的、token 却不在本进程（任何一个 JS 环境）的持有表里 = 持有它的 worker 已经没了（被 worker.terminate() 之类，'exit' 不触发、刷新定时器也没了）：立即接管
      if (!stale && HAS_LOCK_TABLE && cur.pid === process.pid && !(cur.token && addon.lockHeld(cur.token))) stale = true;
      if (!stale) { try { stale = Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS; } catch (e2) { continue; } }
      if (!stale) return null;
      stealLock(lock, cur.txt);
    }
  }
  return null;
}

// ---- 选项整理
function normOpts(opts) {
  const L = layout();
  const o = { backend: opts.backend || 'auto', kernelSrc: opts.kernelSrc || KERNEL_SRC, cudaImage: opts.cudaImage || CUDA_IMAGE };
  for (const k of ['cacheDir', 'cache', 'sampleFP', 'selfTest', 'fallback', 'fault', 'clOptions']) if (opts[k] != null) o[k] = opts[k];
  for (const [k, [lo, hi, int, env]] of Object.entries(NUM_OPTS)) {
    let v = numOpt('选项', k, opts[k], lo, hi, { int });
    if (v == null && env) v = numOpt('环境变量', env, process.env[env], lo, hi, { int });
    if (v != null) o[k] = v;
  }
  const ex = opts.exclude == null ? [] : Array.isArray(opts.exclude) ? opts.exclude.slice() : [String(opts.exclude)];
  if (process.env.KCSIM_EXCLUDE) ex.push(...process.env.KCSIM_EXCLUDE.split(',').map((s) => s.trim()).filter(Boolean));
  o.exclude = ex;
  // （2026-12-21，用户定）核显默认不进 auto：allowIntegrated: true（或环境变量 KCSIM_ALLOW_INTEGRATED=1）才试；没有独显就用 CPU
  o.allowIntegrated = opts.allowIntegrated != null ? !!opts.allowIntegrated : process.env.KCSIM_ALLOW_INTEGRATED === '1';
  const envChoice = (name, allowed, def) => { const v = process.env[name]; if (!v) return def; if (allowed.includes(v)) return v; warnOnce(`env:${name}`, `环境变量 ${name} = ${JSON.stringify(v)} 不认识（可用 ${allowed.join(' / ')}），忽略，用 ${def}`); return def; };
  o.qualify = opts.qualify || envChoice('KCSIM_QUALIFY', ['igpu', 'all', 'none'], 'all');
  o.qualMode = opts.qualMode || envChoice('KCSIM_QUAL_MODE', ['auto', 'cached-only', 'rerun'], 'auto');
  o.qualSet = opts.qualSet || process.env.KCSIM_QUAL_SET || QUAL_SET;
  o.qualCache = opts.qualCache === false ? null : (opts.qualCache || process.env.KCSIM_QUAL_CACHE || path.join(path.dirname(L.defaultCacheDir), 'igpu_qual.json'));
  o.qualLockWaitMs = numOpt('选项', 'qualLockWaitMs', opts.qualLockWaitMs, 0, 86400000, { def: QUAL_LOCK_WAIT_MS });
  if (!['igpu', 'all', 'none'].includes(o.qualify)) throw new Error(`qualify 只能是 'igpu' / 'all' / 'none'（给的是 ${o.qualify}）`);
  if (!['auto', 'cached-only', 'rerun'].includes(o.qualMode)) throw new Error(`qualMode 只能是 'auto' / 'cached-only' / 'rerun'（给的是 ${o.qualMode}）`);
  return o;
}
// 交给 addon.open 的选项（一个候选）
function openOpts(o, spec) {
  const r = { backend: spec, kernelSrc: o.kernelSrc, cudaImage: o.cudaImage, returnFailure: true };
  for (const k of ['cacheDir', 'cache', 'threads', 'maxOutBytes', 'sampleFP', 'sampleLoad', 'selfTestTrials', 'selfTest', 'fallback', 'timeoutBaseMs', 'timeoutPerSortieUs', 'fault', 'clOptions']) if (o[k] != null) r[k] = o[k];
  return r;
}
const lower = (s) => String(s).toLowerCase();

// ---- 打开的流程（生成器：同步 / 异步两种驱动共用，见 drive / driveAsync）。yield { op: 'open' | 'qualify' | 'sleep', ... }，拿回原生层的结果
function* openFlow(MP, opts) {
  const T0 = nowMs(), o = normOpts(opts);
  if (o.backend !== 'auto') {   // 指定后端：一次打开，失败就抛错（与第 9 块之前相同）
    const r = yield { op: 'open', MP, o: { ...openOpts(o, o.backend), returnFailure: false } };
    return { ...r, qualification: null, nativeOpenMs: r.openMs, openMs: nowMs() - T0 };
  }
  if (o.selfTest !== false && !o.sampleFP) throw new Error("backend 'auto' 要用一小批配装做自检：请给 sampleFP / sampleLoad（或明确写 selfTest: false 跳过自检）");
  const cands = devices().filter((d) => d.auto);
  if (o.threads != null) for (const c of cands) if (c.kind === 'cpu') { c.backend = `cpu:${o.threads}`; }
  const tried = []; let chosen = null, chosenQual = null;
  const entry = (c, extra) => ({ backend: c.backend, kind: c.kind, name: c.name, ok: false, chosen: false, reason: '', selfTest: 'skipped', openMs: 0, selfTestMs: 0, cache: null, cudaLoadMs: null, qual: null, ...extra });
  for (const c of cands) {
    if (chosen) { tried.push(entry(c, { reason: '排在已选中的后端之后，没有尝试' })); continue; }
    if (o.exclude.some((x) => x && (lower(c.backend).includes(lower(x)) || lower(c.name).includes(lower(x))))) { tried.push(entry(c, { reason: '被 exclude 排除' })); continue; }
    if (c.kind === 'cl' && c.integrated && !o.allowIntegrated) { tried.push(entry(c, { reason: '核显默认不用（allowIntegrated: true 才试）' })); continue; }
    const needQual = c.gpu && (o.qualify === 'all' || (o.qualify === 'igpu' && c.kind === 'cl' && c.integrated));
    const r = yield { op: 'open', MP, o: openOpts(o, c.backend) };
    const t = r.tried && r.tried.length ? { ...r.tried[r.tried.length - 1], qual: null } : entry(c, { reason: r.error || '打开失败' });
    if (!r.ok) { t.chosen = false; t.ok = false; if (!t.reason) t.reason = r.error; tried.push(t); continue; }
    if (needQual) {
      let q;
      // 9c-2（L1）：核对的流程抛异常（原生层的参数错误之类）时关掉已打开的句柄、换下一个候选，不让整个打开失败
      try { q = yield* qualifyCandidate(c, o); } catch (e) {
        try { addon.close(r.handle); } catch (e2) { /* 已经关了 */ }
        t.ok = false; t.chosen = false; t.qual = { status: 'exception', cached: false, ms: 0, why: e.message, key: null };
        t.reason = `资格核对出错（${e.message}），这次不用它`; tried.push(t); continue;
      }
      t.qual = q;
      // 「核对不过」「核对中途出错（重试一次仍出错）」：不用。核对做不了（核对集缺失 / 布局不符 / 缺期望摘要、别的进程一直占着锁、cached-only 没有缓存）：
      // 核显不用；独显照自检的结果用（资格核对对独显是自检之外多加的一层，不能因为核对集出了问题就把有独显的机器推到 CPU 上）
      const integ = c.kind === 'cl' && c.integrated;
      if (q.status === 'failed' || q.status === 'run-error' || (q.status !== 'passed' && integ)) {
        addon.close(r.handle);
        t.ok = false; t.chosen = false;
        t.reason = q.status === 'failed' ? `资格核对不过${q.cached ? '（缓存的结果）' : ''}: ${q.why}`
          : q.status === 'run-error' ? `资格核对中途出错（当场重试了一次，仍出错；没有缓存，下次打开再核对），这次不用它: ${q.why}`
          : q.status === 'busy' ? '别的进程正在对这块显卡做资格核对，这次不用它'
          : q.status === 'skipped' ? '没有资格核对的缓存结果（qualMode = cached-only），这次不用它' : `资格核对没能做: ${q.why}`;
        tried.push(t); continue;
      }
      chosenQual = { status: q.status, cached: q.cached, key: q.key, ms: q.ms, file: o.qualCache, why: q.why || '', ...(q.cacheError ? { cacheError: q.cacheError } : {}) };
    }
    t.chosen = true; t.ok = true; tried.push(t); chosen = r;
  }
  if (!chosen) throw new Error('没有可用的后端 | ' + tried.map((t) => `${t.backend}: ${t.reason}`).join(' | '));
  // openMs = 整个打开过程（含没选中的候选、资格核对）；nativeOpenMs = 选中的那个后端自己的打开时间
  return { ...chosen, tried, qualification: chosenQual, nativeOpenMs: chosen.openMs, openMs: nowMs() - T0 };
}
// 一次核对的结果归类（9c-2）：passed / failed（摘要不同：唯一缓存的「不过」）/ error（核对集条目不完整：做不了）/ run-error（打不开、中途出错、超时、被取消）
function classifyQual(r) {
  if (r.ok) return 'passed';
  if (r.mismatch) return 'failed';
  if (r.incomplete) return 'error';
  return 'run-error';
}
// 资格核对缓存的键（9c-2：'qk2' + 设备、真正的驱动版本、CUDA 的 fatbin、内核源码（LF）、核对集；期望值当场在 CPU 上算时加 kcsim.node；OpenCL 的 clOptions）
// 9c-3：'qk3'，设备名之后加设备标识 devId（同型号的两块卡不再共用一个键；见 addon.cpp 的 devices()）
function qualKey(c, o, plan) {
  const parts = [QUAL_KEY_VERSION, c.name, 'dev ' + (c.devId || '?'), c.driver];
  if (c.kind === 'cuda') parts.push('fatbin ' + fileSha(o.cudaImage));
  if (c.kind === 'cl' && o.clOptions) parts.push('clOptions ' + o.clOptions);
  parts.push(plan.kernelSha, plan.q.sha);
  if (plan.stale) parts.push('ref cpu, kcsim.node ' + fileSha(NODE_FILE));
  return parts.join(' | ');
}
// 一个候选的资格核对：先看缓存，没有（或 rerun）就当场做、写缓存
function* qualifyCandidate(c, o) {
  let plan;
  try { plan = qualPlan(o); } catch (e) { return { status: 'error', cached: false, ms: 0, why: e.message, key: null }; }
  const key = qualKey(c, o, plan);
  const fromCache = (hit, extra) => ({ status: hit.result === 'pass' ? 'passed' : 'failed', cached: true, ms: hit.ms, why: hit.why || '', key, failed: hit.failed || [], ...extra });
  if (o.qualCache && o.qualMode !== 'rerun') {
    const hit = readQualCache(o.qualCache).entries[key];
    if (hit) return fromCache(hit);
  }
  if (o.qualMode === 'cached-only') return { status: 'skipped', cached: false, ms: 0, why: '没有缓存', key };
  // 同一时刻只有一个进程做核对：锁被占着就每 250 ms 看一次缓存，等到别的进程做完（最多 qualLockWaitMs）
  let unlock = o.qualCache ? takeLock(o.qualCache) : Object.assign(() => {}, { touch: () => {} }), waited = 0;
  while (!unlock && waited < o.qualLockWaitMs) {
    yield { op: 'sleep', ms: 250 }; waited += 250;
    const hit = readQualCache(o.qualCache).entries[key];
    if (hit) return fromCache(hit, { waitedMs: waited });
    unlock = takeLock(o.qualCache);
  }
  if (!unlock) return { status: 'busy', cached: false, ms: 0, why: `锁文件 ${o.qualCache}.lock 被别的进程占着（等了 ${waited / 1000} 秒）`, key };
  try {
    const items = plan.items, qo = qualOpts(o, { computeRef: plan.stale, stopOnFail: true });
    let r = null, status = null, attempts = 0, firstWhy = '';
    for (attempts = 1; attempts <= 2; attempts++) {   // 中途出错 / 超时：当场重试一次（9c-2，M3）
      unlock.touch();
      r = yield { op: 'qualify', spec: c.backend, items, o: qo };
      status = classifyQual(r);
      if (status !== 'run-error' || r.cancelled) break;
      if (attempts === 1) firstWhy = r.why + (r.hung ? '（显卡上的调用超时）' : '');
    }
    if (attempts > 2) attempts = 2;
    unlock.touch();
    const failed = r.items.filter((it) => it.okFull === false || it.okFlags === false || it.okRep === false || it.okRepMain === false || it.err).map((it) => it.name);   // （9h：报告记录 / 报告模式的主记录不同也算）
    let why = r.ok ? '' : r.why + (r.hung ? '（显卡上的调用超时）' : '');
    if (status === 'run-error' && firstWhy && attempts === 2) why = `第 1 次: ${firstWhy}；第 2 次: ${why}`;
    let cacheError;
    // 只缓存「通过」和「摘要不同」；出错 / 超时 / 打不开 / 做不了都不缓存
    if (o.qualCache && (status === 'passed' || status === 'failed')) {
      try {
        writeQualCache(o.qualCache, key, { device: c.name, devId: c.devId || '', driver: c.driver, kernelSha: plan.kernelSha, qualSetSha: plan.q.sha, qualSet: path.basename(o.qualSet),
          ...(c.kind === 'cuda' ? { fatbinSha: fileSha(o.cudaImage) } : {}), ...(plan.stale ? { nodeSha: fileSha(NODE_FILE) } : {}), result: status === 'passed' ? 'pass' : 'fail',
          why, failed, items: r.items.length, ref: plan.stale ? 'cpu' : 'stored', ms: Math.round(r.totalMs), gpuMs: Math.round(r.gpuMs), refMs: Math.round(r.refMs), attempts, date: new Date().toISOString() });
      } catch (e) { cacheError = `写不了核对缓存 ${o.qualCache}: ${e.message}`; }   // 结论照用，只是这次没缓存下来（L1）
    }
    return { status, cached: false, ms: r.totalMs, gpuMs: r.gpuMs, refMs: r.refMs, why, key, failed, ref: plan.stale ? 'cpu' : 'stored', hung: r.hung, attempts, ...(cacheError ? { cacheError } : {}) };
  } finally { unlock(); }
}
// 输出方式（第 9 块之七）：false / 0 = 只取标志，true / 1 = 完整记录，'report' / 2 = 报告模式（不给 = false）。
// 第 9 块之八（9h，9g 审查 Q3）：别的值（'Report'、'2'、3、null、'full' ……）一律抛 TypeError——原来按真假静默当成完整记录
function outMode(full) {
  if (full === false || full === 0) return 0;
  if (full === true || full === 1) return 1;
  if (full === 'report' || full === 2) return 2;
  throw new TypeError(`run 的输出方式只能是 false / 0（只取标志）、true / 1（完整记录）、'report' / 2（报告模式），收到 ${typeof full === 'string' ? `'${full}'` : String(full)}`);
}
// 引擎对象（open 的结果 -> 方法）
function wrap(info) {
  const h = info.handle;
  return {
    ...info,
    run(FP, nLoad, seed, nTrials, trial0 = 0, full = false) {
      // 参数错 / 引擎已关闭时原生层是同步抛错；这里统一成被拒绝的 Promise，调用方只需要处理一种失败方式
      try { return addon.run(h, FP, nLoad, seed >>> 0, nTrials, trial0, outMode(full)); } catch (e) { return Promise.reject(e); }
    },
    runSync(FP, nLoad, seed, nTrials, trial0 = 0, full = false) { return addon.runSync(h, FP, nLoad, seed >>> 0, nTrials, trial0, outMode(full)); },
    // 第 9 块之七（9g）：报告模式的便捷写法（= run(…, 'report')）
    runReport(FP, nLoad, seed, nTrials, trial0 = 0) { try { return addon.run(h, FP, nLoad, seed >>> 0, nTrials, trial0, 2); } catch (e) { return Promise.reject(e); } },
    runReportSync(FP, nLoad, seed, nTrials, trial0 = 0) { return addon.runSync(h, FP, nLoad, seed >>> 0, nTrials, trial0, 2); },
    selfTest(FP, nLoad, nTrials = 2000) { return addon.selfTest(h, FP, nLoad, nTrials); },
    stats() { return addon.stats(h); },
    lastMs() { return addon.stats(h).lastMs; },
    close() { return addon.close(h); },
  };
}
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function stepSync(s) {
  if (s.op === 'open') return addon.open(s.MP, s.o);
  if (s.op === 'sleep') { Atomics.wait(sleepCell, 0, 0, s.ms); return null; }
  return addon.qualify(s.spec, s.items, s.o);
}
function stepAsync(s) {
  if (s.op === 'open') return addon.openAsync(s.MP, s.o);
  if (s.op === 'sleep') return new Promise((resolve) => setTimeout(resolve, s.ms));
  return addon.qualifyAsync(s.spec, s.items, s.o);
}
// 两个驱动：原生层的一步出错时把异常抛回生成器里（让它的 finally——比如放掉资格核对的锁——照常执行）
function openEngine(MP, opts = {}) {
  if (!(MP instanceof Float32Array)) throw new TypeError('openEngine(MP, opts): MP 必须是 Float32Array');
  const g = openFlow(MP, opts); let x = g.next();
  while (!x.done) { let v; try { v = stepSync(x.value); } catch (e) { x = g.throw(e); continue; } x = g.next(v); }
  return wrap(x.value);
}
async function openEngineAsync(MP, opts = {}) {
  if (!(MP instanceof Float32Array)) throw new TypeError('openEngineAsync(MP, opts): MP 必须是 Float32Array');
  const g = openFlow(MP, opts); let x = g.next();
  while (!x.done) { let v; try { v = await stepAsync(x.value); } catch (e) { x = g.throw(e); continue; } x = g.next(v); }
  return wrap(x.value);
}
// 对一个后端做一次资格核对（不看、不写缓存）
function qualifyArgs(spec, opts) {
  const o = normOpts({ ...opts, backend: spec });
  const plan = qualPlan(o, opts.items);
  if (!plan.items.length) throw new Error('核对集里没有要核对的批');
  return [spec, plan.items, qualOpts(o, { computeRef: !!opts.computeRef || plan.stale, stopOnFail: opts.stopOnFail !== false, ...(opts.refThreads ? { refThreads: opts.refThreads } : {}) })];
}
function qualify(spec, opts = {}) { return addon.qualify(...qualifyArgs(spec, opts)); }
function qualifyAsync(spec, opts = {}) { try { return addon.qualifyAsync(...qualifyArgs(spec, opts)); } catch (e) { return Promise.reject(e); } }

module.exports = { openEngine, openEngineAsync, devices, layout, qualify, qualifyAsync, loadQualSet, kernelSha, addon, KERNEL_SRC, CUDA_IMAGE, QUAL_SET,
  // 测试用（test_native.js）：不是正式接口
  _test: { takeLock, readLock, pidAlive, normOpts, classifyQual, qualKey, heldLocks, QUAL_KEY_VERSION } };

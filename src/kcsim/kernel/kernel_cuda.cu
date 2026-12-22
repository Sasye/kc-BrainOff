// CUDA 目标：同一份 kernel.h 加一个入口，nvcc 预编译成 .fatbin / .ptx，运行时由驱动自带的 nvcuda.dll 加载。
// full：0 = 只写第 0 个字，1 = 完整记录（步长 K_OUT），2 = 报告模式（第 9 块之七：完整记录 + 报告记录，步长 K_OUT + K_REP）
#include "kernel.h"
extern "C" __global__ void run(unsigned int* out, const float* FPall, const float* MP, unsigned int seed, unsigned int nTrials, unsigned int nLoad, unsigned int trial0, unsigned int full) {
  unsigned int g = blockIdx.x * blockDim.x + threadIdx.x;
  if (g >= nTrials * nLoad) return;
  unsigned int l = g / nTrials; unsigned int t = g - l * nTrials;
  u32 o[K_OUT];
  unsigned int st = full == 2u ? (unsigned int)(K_OUT + K_REP) : (unsigned int)K_OUT;
  k_sim_rep(FPall + l * L_N, MP, seed, trial0 + t, o, full == 2u ? out + g * st + K_OUT : (u32*)0);
  if (full) { for (int k = 0; k < K_OUT; k++) out[g * st + k] = o[k]; } else out[g] = o[0];
}

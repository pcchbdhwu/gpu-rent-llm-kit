#!/usr/bin/env bash
# ==============================================================================
# One-Click AutoDL Fail-Closed Bootstrap & Smoke-Test Launcher
# Target:   Ubuntu 20.04/22.04/24.04 + NVIDIA CUDA (AutoDL / HengYuanYun / Cloud)
# Model:    SC117/Qwen4-35B-A3B-abliterated-GSQ-RCO-IQ2_S (Shard 1 + Official PLE Shard 2 + mmproj)
# Engine:   llama.cpp llama-server (b13065+ with CUDA, draft-mtp, lazy-mode PLE, GBNF JSON)
#
# Fail-Closed Guarantees:
#   1. Preflight checks:
#      - NVIDIA GPU VRAM >= 11,500 MiB (and free VRAM >= 10,800 MiB; skipped ONLY in --download-only)
#      - Effective System RAM (min of /proc/meminfo & container cgroup limit) >= 28 GiB (28,672 MiB)
#      - Data disk (/root/autodl-tmp) effective free space >= 45 GiB (46,080 MiB; >= 65 GiB for bf16 PLE)
#      - Redirects HF_HOME / TMPDIR / PIP_CACHE_DIR off 30 GB /root system disk onto data disk
#      - Sources /etc/network_turbo safely on AutoDL + sets HF_ENDPOINT=https://hf-mirror.com
#        + forces NO_PROXY=127.0.0.1,localhost,::1 so proxy never hijacks local llama-server HTTP
#   2. Engine bootstrap:
#      - Installs prebuilt llama-server (b13098 / b13065+ Ubuntu CUDA) OR compiles from source via CMake+nvcc
#      - Verifies build >= 13065 and active CUDA0 device (aborts on silent CPU fallback)
#   3. Resumable download & 3-stage integrity gate (Exact Byte Size + GGUF v3 Binary KV Header + SHA-256):
#      - Shard 1: Qwen4-35B-A3B-GSQ-RCO-IQ2_S-abliterated-00001-of-00002.gguf (13,386,391,840 B)
#      - Shard 2: Official PLE table renamed to Qwen4-35B-A3B-GSQ-RCO-IQ2_S-abliterated-00002-of-00002.gguf
#        * iq4_nl (default, Single-Quantization Lock with local workstation): 11,520,258,240 B
#        * q8_0   (upstream ISTA-DASLab ngram-Q8_0.gguf):                     21,760,487,616 B
#        * bf16   (upstream ISTA-DASLab ngram-BF16.gguf):                     40,960,917,696 B
#      - Vision:  mmproj-Qwen4-35B-A3B-BF16.gguf (902,822,048 B)
#   4. Hardware-tier auto-tuning (>= 22 GiB VRAM 4090/3090/L4 vs 12-16 GiB VRAM), clean daemon launch,
#      GPU VRAM allocation check, and live GBNF json_schema inference canary before printing READY.
# ==============================================================================

set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_VERSION="1.0.0"
SCRIPT_PATH="$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || realpath "${BASH_SOURCE[0]}" 2>/dev/null || echo "${BASH_SOURCE[0]}")"

# -------------------------- Configurable Defaults -----------------------------
WORK_ROOT="${AUTODL_TMP:-}"
if [[ -z "$WORK_ROOT" ]]; then
    if [[ -d "/root/autodl-tmp" ]]; then
        WORK_ROOT="/root/autodl-tmp"
    elif [[ -d "/hy-tmp" ]]; then
        WORK_ROOT="/hy-tmp"
    else
        WORK_ROOT="/root/autodl-tmp"
    fi
fi
HOST="${LLAMA_HOST:-127.0.0.1}"
PORT="${LLAMA_PORT:-18080}"
QUANT_TIER="${QUANT_TIER:-IQ2_S}"          # IQ2_S (default locked across 12G/24G) | IQ3_XXS (>=16G optional)
PLE_VARIANT="${PLE_VARIANT:-iq4_nl}"       # iq4_nl (11.52 GB default) | q8_0 (21.76 GB) | bf16 (40.96 GB)
LLAMA_MIN_BUILD=13065
LLAMA_PREFERRED_TAG="${LLAMA_RELEASE_TAG:-b13065}"
LLAMA_FALLBACK_TAG="b13065"
CTX_OVERRIDE="${CTX_SIZE:-}"
SKIP_MMPROJ=0
DOWNLOAD_ONLY=0
RESTART_ONLY=0
BUILD_FROM_SOURCE=0
FORCE_SHA256=0
ALLOW_SLOW_CANARY=0

MIN_VRAM_MIB_IQ2_S=11500
MIN_FREE_VRAM_MIB_IQ2_S=10600
MIN_VRAM_MIB_IQ3_XXS=15500
MIN_FREE_VRAM_MIB_IQ3_XXS=14300
ULTRA_VRAM_THRESHOLD_MIB=45000             # >= 45 GiB VRAM (G4 96G / A100 80G / H100 80G): 100% GPU PLE, no CPU offload
HIGH_VRAM_THRESHOLD_MIB=22000
MID_16G_VRAM_THRESHOLD_MIB=15500
MIN_RAM_MIB=28672                          # 28 GiB strict cgroup/host floor for -lzm on PLE mmap cache
MIN_DISK_MIB_DEFAULT=46080                 # 45 GiB strict floor on /root/autodl-tmp
MIN_DISK_MIB_BF16=66560                    # 65 GiB floor if user explicitly selects 40.96 GB BF16 PLE
MIN_RUNTIME_FREE_HEADROOM_MIB=4096         # 4 GiB minimum unallocated disk headroom on idempotent restarts

# -------------------------- Logging & Fail-Closed Trap ------------------------
ts_utc() { date -u +"%Y-%m-%dT%H:%M:%SZ"; }
log_info() { printf '[%s] [INFO]  %s\n' "$(ts_utc)" "$*"; }
log_ok()   { printf '[%s] [PASS]  %s\n' "$(ts_utc)" "$*"; }
log_warn() { printf '[%s] [WARN]  %s\n' "$(ts_utc)" "$*" >&2; }
die() {
    local code="${2:-1}"
    printf '[%s] [FAIL-CLOSED] %s (exit=%s)\n' "$(ts_utc)" "$1" "$code" >&2
    exit "$code"
}

on_err_trap() {
    local exit_code=$?
    local line_no="${1:-unknown}"
    printf '[%s] [FAIL-CLOSED] Unhandled error at %s:%s (exit=%s)\n' \
        "$(ts_utc)" "${BASH_SOURCE[0]}" "$line_no" "$exit_code" >&2
    exit "$exit_code"
}
trap 'on_err_trap $LINENO' ERR

usage() {
    cat <<'EOF'
Usage: bash autodl_oneclick_setup.sh [OPTIONS]

Options:
  --work-root PATH         Data disk root (default: /root/autodl-tmp or $AUTODL_TMP)
  --port PORT              Localhost port for llama-server (default: 18080)
  --quant-tier TIER        IQ2_S (default, Single-Quantization Lock) or IQ3_XXS (>=16 GiB VRAM)
  --ple-variant VARIANT    iq4_nl (default, 11.52 GB), q8_0 (21.76 GB ISTA-DASLab), or bf16 (40.96 GB)
  --ctx-size TOKENS        Override context window (default: 16384 on >=16G/24G, 8192 on 12G)
  --skip-mmproj            Do not download/mount mmproj vision tower (pure-text batch savings)
  --download-only          AutoDL Cardless Mode (无卡模式 ¥0.1/h): download & SHA-256 verify only, skip GPU launch
  --restart-only           Skip downloads if verified; restart llama-server & run GBNF smoke test
  --build-from-source      Force CMake + nvcc CUDA source compilation of llama-server (>= b13065)
  --force-sha256           Force full streaming SHA-256 re-hash even if .sha256.ok stamp matches
  --allow-slow-canary      Do not abort if smoke test throughput is < 8 tok/s
  -h, --help               Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --work-root)         WORK_ROOT="$2"; shift 2 ;;
        --port)              PORT="$2"; shift 2 ;;
        --quant-tier)        QUANT_TIER="${2^^}"; shift 2 ;;
        --ple-variant)       PLE_VARIANT="${2,,}"; shift 2 ;;
        --ctx-size)          CTX_OVERRIDE="$2"; shift 2 ;;
        --skip-mmproj)       SKIP_MMPROJ=1; shift ;;
        --download-only)     DOWNLOAD_ONLY=1; shift ;;
        --restart-only)      RESTART_ONLY=1; shift ;;
        --build-from-source) BUILD_FROM_SOURCE=1; shift ;;
        --force-sha256)      FORCE_SHA256=1; shift ;;
        --allow-slow-canary) ALLOW_SLOW_CANARY=1; shift ;;
        -h|--help)           usage; exit 0 ;;
        *)                   die "Unknown CLI option: $1" 2 ;;
    esac
done

if [[ "$HOST" != 127.0.0.1 ]]; then
    die "Bind the model server to loopback and use SSH forwarding." 2
fi

# -------------------------- Exact Pinned Model Catalog ------------------------
case "$QUANT_TIER" in
    IQ2_S)
        SHARD1_NAME="Qwen4-35B-A3B-GSQ-RCO-IQ2_S-abliterated-00001-of-00002.gguf"
        SHARD2_NAME="Qwen4-35B-A3B-GSQ-RCO-IQ2_S-abliterated-00002-of-00002.gguf"
        SHARD1_REPO_PATH="SC117/Qwen4-35B-A3B-abliterated-GSQ-RCO-GGUF/resolve/main/${SHARD1_NAME}"
        SHARD1_BYTES=13386391840
        SHARD1_SHA256="e3a5937bda38d3fed42c6897b32abb40c56faf837e9403c5be98881319bd0c38"
        MIN_VRAM_MIB="$MIN_VRAM_MIB_IQ2_S"
        MIN_FREE_VRAM_MIB="$MIN_FREE_VRAM_MIB_IQ2_S"
        ;;
    IQ3_XXS)
        log_warn "QUANT_TIER=IQ3_XXS selected. Stamp quant_id in downstream outputs (do not mix silently with IQ2_S)."
        SHARD1_NAME="Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-abliterated-00001-of-00002.gguf"
        SHARD2_NAME="Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-abliterated-00002-of-00002.gguf"
        SHARD1_REPO_PATH="SC117/Qwen4-35B-A3B-abliterated-GSQ-RCO-GGUF/resolve/main/${SHARD1_NAME}"
        SHARD1_BYTES=15537914144
        SHARD1_SHA256="8c10000e08a4c97def0fdddf0aeda3bb9c801c832eb256d56aee03c0b5e4b4f3"
        MIN_VRAM_MIB="$MIN_VRAM_MIB_IQ3_XXS"
        MIN_FREE_VRAM_MIB="$MIN_FREE_VRAM_MIB_IQ3_XXS"
        ;;
    *)
        die "Unsupported --quant-tier '${QUANT_TIER}'. Allowed: IQ2_S, IQ3_XXS" 2
        ;;
esac

MIN_DISK_MIB="$MIN_DISK_MIB_DEFAULT"
case "$PLE_VARIANT" in
    iq4_nl)
        # Official Unsloth / SC117 UD IQ4_NL Shard 2 (11.52 GB), split.no=1/split.count=2
        SHARD2_PRIMARY_REPO_PATH="SC117/Qwen4-35B-A3B-abliterated-UD-GGUF/resolve/main/UD-Q4_K_M/Qwen4-35B-A3B-abliterated-UD-Q4_K_M-00002-of-00002.gguf"
        SHARD2_FALLBACK_REPO_PATH="unsloth/Qwen4-35B-A3B-GGUF/resolve/main/UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf"
        SHARD2_BYTES=11520258240
        SHARD2_SHA256="419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4"
        ;;
    q8_0)
        # Upstream Official ISTA-DASLab Q8_0 n-gram PLE table (21.76 GB), split.no=1/split.count=2
        SHARD2_PRIMARY_REPO_PATH="ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF/resolve/main/ngram/Qwen4-35B-A3B-ngram-Q8_0.gguf"
        SHARD2_FALLBACK_REPO_PATH="unsloth/Qwen4-35B-A3B-GGUF/resolve/main/Q8_0/Qwen4-35B-A3B-Q8_0-00002-of-00002.gguf"
        SHARD2_BYTES=21760487616
        SHARD2_SHA256="537fac733dd303202d4d13e517fd27eb0726b4e6452a45ae6540fa5db067ba0e"
        ;;
    bf16)
        # Upstream Official ISTA-DASLab BF16 n-gram PLE table (40.96 GB), split.no=1/split.count=2
        SHARD2_PRIMARY_REPO_PATH="ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF/resolve/main/ngram/Qwen4-35B-A3B-ngram-BF16.gguf"
        SHARD2_FALLBACK_REPO_PATH=""
        SHARD2_BYTES=40960917696
        SHARD2_SHA256="7acac59cc1bc60d702b85cb99bee81f9912a011b91e6051f836af5d45f70ad49"
        MIN_DISK_MIB="$MIN_DISK_MIB_BF16"
        ;;
    *)
        die "Unsupported --ple-variant '${PLE_VARIANT}'. Allowed: iq4_nl, q8_0, bf16" 2
        ;;
esac

MMPROJ_NAME="mmproj-Qwen4-35B-A3B-BF16.gguf"
MMPROJ_REPO_PATH="ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF/resolve/main/${MMPROJ_NAME}"
MMPROJ_BYTES=902822048
MMPROJ_SHA256="93d26db1c905ea7fe0635cd85ff7622c477b94dc5d6fbe3f9926a14ad123d69a"

QUANT_ID="SC117/Qwen4-35B-A3B-abliterated-GSQ-RCO-${QUANT_TIER}+PLE-${PLE_VARIANT}"

# ==============================================================================
# PHASE 1: FAIL-CLOSED PREFLIGHT (DISK, CACHE REDIRECT, RAM/CGROUP, GPU, NETWORK)
# ==============================================================================
log_info "=== Phase 1/5: Fail-Closed Preflight Verification (${QUANT_ID}) ==="

command -v python3 >/dev/null 2>&1 || die "python3 (>= 3.10) is required but not found in PATH" 10
command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required but not found in PATH" 10
if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
    die "Neither curl nor wget is installed; cannot perform resumable downloads" 10
fi

# 1.1 Data Disk Check (/root/autodl-tmp >= 45 GiB) & System-Disk Overflow Prevention
if [[ ! -d "$WORK_ROOT" ]]; then
    die "Data disk directory '${WORK_ROOT}' does not exist! On AutoDL ensure /root/autodl-tmp is mounted (or pass --work-root)." 11
fi

LLAMA_DIR="${WORK_ROOT}/llama-cpp"
MODEL_DIR="${WORK_ROOT}/models/Qwen4-35B-A3B-GSQ-RCO-Abliterated"
RUNTIME_DIR="${WORK_ROOT}/cloud_kit_runtime"
CACHE_DIR="${WORK_ROOT}/.cache"
mkdir -p "$LLAMA_DIR" "$MODEL_DIR" "$RUNTIME_DIR" "${CACHE_DIR}/hf" "${CACHE_DIR}/tmp" "${CACHE_DIR}/pip"

# Redirect all temp/cache directories off the 30 GB /root system disk onto /root/autodl-tmp
export TMPDIR="${CACHE_DIR}/tmp"
export XDG_CACHE_HOME="${CACHE_DIR}"
export HF_HOME="${CACHE_DIR}/hf"
export HF_HUB_CACHE="${CACHE_DIR}/hf/hub"
export PIP_CACHE_DIR="${CACHE_DIR}/pip"
export HF_HUB_ENABLE_HF_TRANSFER=0

SHARD1_PATH="${MODEL_DIR}/${SHARD1_NAME}"
SHARD2_PATH="${MODEL_DIR}/${SHARD2_NAME}"
MMPROJ_PATH="${MODEL_DIR}/${MMPROJ_NAME}"

# Compute free MiB on WORK_ROOT + credit already-downloaded target bytes so idempotent re-runs on 50 GB AutoDL disks succeed
FREE_DISK_MIB="$(df -Pm "$WORK_ROOT" | awk 'NR==2 {print $4}')"
[[ "$FREE_DISK_MIB" =~ ^[0-9]+$ ]] || die "Failed to parse free disk space on '${WORK_ROOT}'" 11

EXISTING_MODEL_BYTES=0
for f in "$SHARD1_PATH" "${SHARD1_PATH}.part" "$SHARD2_PATH" "${SHARD2_PATH}.part" "$MMPROJ_PATH" "${MMPROJ_PATH}.part"; do
    if [[ -f "$f" ]]; then
        fsize="$(stat -c '%s' "$f" 2>/dev/null || echo 0)"
        EXISTING_MODEL_BYTES=$((EXISTING_MODEL_BYTES + fsize))
    fi
done
EXISTING_MODEL_MIB=$((EXISTING_MODEL_BYTES / 1048576))
EFFECTIVE_DISK_MIB=$((FREE_DISK_MIB + EXISTING_MODEL_MIB))

if (( EFFECTIVE_DISK_MIB < MIN_DISK_MIB )); then
    die "Insufficient disk space on '${WORK_ROOT}': free=${FREE_DISK_MIB} MiB (+existing_models=${EXISTING_MODEL_MIB} MiB => ${EFFECTIVE_DISK_MIB} MiB), required >= ${MIN_DISK_MIB} MiB ($((MIN_DISK_MIB / 1024)) GiB)." 12
fi
if (( FREE_DISK_MIB < MIN_RUNTIME_FREE_HEADROOM_MIB )); then
    die "Critically low unallocated disk headroom on '${WORK_ROOT}': free=${FREE_DISK_MIB} MiB < ${MIN_RUNTIME_FREE_HEADROOM_MIB} MiB required for logs/checkpoints." 12
fi
log_ok "Disk check passed on ${WORK_ROOT}: free=${FREE_DISK_MIB} MiB, effective_budget=${EFFECTIVE_DISK_MIB} MiB (>= ${MIN_DISK_MIB} MiB)."

# 1.2 System RAM & Container Cgroup Memory Ceiling Check (>= 28 GiB for -lzm on PLE; explicit IFS=' ' required!)
IFS=' ' read -r HOST_RAM_MIB CGROUP_RAM_MIB EFFECTIVE_RAM_MIB < <(python3 - <<'PY'
import pathlib

meminfo = pathlib.Path("/proc/meminfo").read_text(encoding="utf-8", errors="replace")
host_kib = 0
for line in meminfo.splitlines():
    if line.startswith("MemTotal:"):
        host_kib = int(line.split()[1])
        break
host_mib = host_kib // 1024

cg_paths = [
    pathlib.Path("/sys/fs/cgroup/memory.max"),
    pathlib.Path("/sys/fs/cgroup/memory/memory.limit_in_bytes"),
]
# Also inspect /proc/self/cgroup for process-scoped cgroup v1/v2 subpaths
proc_cg = pathlib.Path("/proc/self/cgroup")
if proc_cg.is_file():
    for ln in proc_cg.read_text(encoding="utf-8", errors="replace").splitlines():
        parts = ln.split(":", 2)
        if len(parts) == 3 and parts[2].startswith("/"):
            sub = parts[2].lstrip("/")
            if sub:
                cg_paths.append(pathlib.Path("/sys/fs/cgroup") / sub / "memory.max")
                cg_paths.append(pathlib.Path("/sys/fs/cgroup/memory") / sub / "memory.limit_in_bytes")

cgroup_bytes = None
saw_cgroup_file = False
for cg_path in cg_paths:
    if cg_path.is_file():
        saw_cgroup_file = True
        raw = cg_path.read_text(encoding="utf-8", errors="replace").strip()
        if raw == "max":
            continue
        if raw and raw.isdigit():
            val = int(raw)
            # Ignore kernel unconfigured sentinel values (> 1 PiB)
            if 0 < val < (1 << 50):
                cgroup_bytes = val if cgroup_bytes is None else min(cgroup_bytes, val)

if cgroup_bytes is not None:
    cg_mib = cgroup_bytes // (1024 * 1024)
    eff_mib = min(host_mib, cg_mib)
elif saw_cgroup_file and host_mib > 0:
    cg_mib = host_mib
    eff_mib = host_mib
else:
    cg_mib = 0
    eff_mib = 0

print(f"{host_mib} {cg_mib} {eff_mib}")
PY
)
[[ "${HOST_RAM_MIB:-}" =~ ^[0-9]+$ && "${CGROUP_RAM_MIB:-}" =~ ^[0-9]+$ && "${EFFECTIVE_RAM_MIB:-}" =~ ^[0-9]+$ ]] \
    || die "Failed to parse numeric RAM/cgroup bounds (got host='${HOST_RAM_MIB:-}' cgroup='${CGROUP_RAM_MIB:-}' eff='${EFFECTIVE_RAM_MIB:-}')" 13

if (( DOWNLOAD_ONLY == 0 )); then
    if (( EFFECTIVE_RAM_MIB < MIN_RAM_MIB )); then
        die "System/Container RAM too small for Qwen4 PLE (-lzm on mmap page cache): effective=${EFFECTIVE_RAM_MIB} MiB (host=${HOST_RAM_MIB} MiB, cgroup=${CGROUP_RAM_MIB} MiB), required >= ${MIN_RAM_MIB} MiB (28 GiB). Container OOM-killer (SIGKILL 137) would terminate inference." 13
    fi
    log_ok "RAM & Cgroup check passed: effective=${EFFECTIVE_RAM_MIB} MiB (host=${HOST_RAM_MIB} MiB, cgroup=${CGROUP_RAM_MIB} MiB >= ${MIN_RAM_MIB} MiB)."
else
    log_info "Cardless --download-only mode: host=${HOST_RAM_MIB} MiB, cgroup=${CGROUP_RAM_MIB} MiB (RAM gate deferred to GPU boot)."
fi

# 1.3 NVIDIA GPU & VRAM Check (>= 11,500 MiB)
GPU_NAME="NONE_DOWNLOAD_ONLY"
GPU_TOTAL_MIB=0
GPU_FREE_MIB=0
GPU_DRIVER="N/A"
GPU_COMPUTE_CAP="89"

if (( DOWNLOAD_ONLY == 0 )); then
    command -v nvidia-smi >/dev/null 2>&1 || die "nvidia-smi not found! Are you in AutoDL Cardless Mode (无卡模式)? Use --download-only to pre-stage weights, then boot with GPU." 14
    GPU_LINE="$(nvidia-smi --query-gpu=index,name,memory.total,memory.free,driver_version,compute_cap --format=csv,noheader,nounits 2>/dev/null | head -n 1 || true)"
    [[ -n "$GPU_LINE" ]] || die "nvidia-smi returned no active NVIDIA GPUs!" 14

    IFS=',' read -r GPU_IDX GPU_NAME GPU_TOTAL_MIB GPU_FREE_MIB GPU_DRIVER GPU_COMPUTE_CAP <<<"$GPU_LINE"
    GPU_IDX="${GPU_IDX// /}"
    GPU_NAME="$(echo "$GPU_NAME" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    GPU_TOTAL_MIB="${GPU_TOTAL_MIB// /}"
    GPU_FREE_MIB="${GPU_FREE_MIB// /}"
    GPU_DRIVER="${GPU_DRIVER// /}"
    GPU_COMPUTE_CAP="${GPU_COMPUTE_CAP// /}"

    [[ "$GPU_TOTAL_MIB" =~ ^[0-9]+$ ]] || die "Could not parse GPU total VRAM from nvidia-smi: '${GPU_LINE}'" 14
    if (( GPU_TOTAL_MIB < MIN_VRAM_MIB )); then
        die "GPU VRAM insufficient on '${GPU_NAME}': total=${GPU_TOTAL_MIB} MiB < required ${MIN_VRAM_MIB} MiB for ${QUANT_TIER}." 15
    fi

    # Check if our own previously started llama-server is already holding VRAM before failing free-VRAM check
    PID_FILE="${RUNTIME_DIR}/llama_server.pid"
    if [[ -f "$PID_FILE" ]]; then
        OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
        if [[ "$OLD_PID" =~ ^[0-9]+$ ]] && kill -0 "$OLD_PID" 2>/dev/null; then
            OLD_CMD="$(tr '\0' ' ' < "/proc/${OLD_PID}/cmdline" 2>/dev/null || true)"
            if [[ "$OLD_CMD" == *"llama-server"* ]]; then
                log_info "Stopping previous managed llama-server (PID=${OLD_PID}) to reclaim VRAM cleanly..."
                kill -TERM "$OLD_PID" 2>/dev/null || true
                for _ in {1..15}; do
                    kill -0 "$OLD_PID" 2>/dev/null || break
                    sleep 1
                done
                kill -KILL "$OLD_PID" 2>/dev/null || true
                rm -f "$PID_FILE"
                sleep 1
                GPU_FREE_MIB="$(nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits | head -n 1 | tr -d ' ')"
            fi
        fi
    fi

    if (( GPU_FREE_MIB < MIN_FREE_VRAM_MIB )); then
        OCCUPYING="$(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader 2>/dev/null || echo 'unknown')"
        die "GPU '${GPU_NAME}' has ${GPU_TOTAL_MIB} MiB total VRAM, but only ${GPU_FREE_MIB} MiB is free (< ${MIN_FREE_VRAM_MIB} MiB required). Occupying processes: ${OCCUPYING}" 15
    fi
    log_ok "GPU check passed: ${GPU_NAME} (total=${GPU_TOTAL_MIB} MiB, free=${GPU_FREE_MIB} MiB, driver=${GPU_DRIVER}, sm=${GPU_COMPUTE_CAP})."
fi

# 1.4 Port Atomic Ownership Probe (never blindly kill non-llama processes)
if (( DOWNLOAD_ONLY == 0 )); then
    PORT_BUSY="$(python3 - "$HOST" "$PORT" <<'PY'
import socket, sys
host, port = sys.argv[1], int(sys.argv[2])
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.settimeout(0.5)
try:
    s.connect((host, port))
    print("BUSY")
except OSError:
    print("FREE")
finally:
    s.close()
PY
)"
    if [[ "$PORT_BUSY" == "BUSY" ]]; then
        die "Port ${HOST}:${PORT} is already occupied by another process! Refusing to kill unknown process; stop it or pass --port <PORT>." 16
    fi
    log_ok "TCP port ${HOST}:${PORT} is free."
fi

# 1.5 AutoDL Academic Network Turbo + HuggingFace Mirror + Localhost Proxy Bypass
if [[ -f /etc/network_turbo ]]; then
    log_info "AutoDL /etc/network_turbo detected; enabling GitHub acceleration..."
    set +u
    # shellcheck disable=SC1091
    source /etc/network_turbo || log_warn "/etc/network_turbo returned non-zero; continuing with fallback mirrors"
    set -u
fi
export HF_ENDPOINT="${HF_ENDPOINT:-https://hf-mirror.com}"
export NO_PROXY="127.0.0.1,localhost,::1${NO_PROXY:+,${NO_PROXY}}"
export no_proxy="127.0.0.1,localhost,::1${no_proxy:+,${no_proxy}}"
log_ok "Network configured: HF_ENDPOINT=${HF_ENDPOINT} | NO_PROXY=${NO_PROXY}"

# ==============================================================================
# PHASE 2: INSTALL OR BUILD LLAMA-SERVER (b13065+ WITH CUDA VERIFICATION)
# ==============================================================================
verify_llama_binary() {
    local bin="${LLAMA_DIR}/llama-server"
    [[ -x "$bin" ]] || return 1
    local ver_out build_num
    ver_out="$(LD_LIBRARY_PATH="${LLAMA_DIR}:${LD_LIBRARY_PATH:-}" "$bin" --version 2>&1 || true)"
    build_num="$(python3 - "$ver_out" <<'PY'
import re, sys
txt = sys.argv[1]
m = re.search(r"build\s+(\d+)", txt) or re.search(r"\bb(\d{4,6})\b", txt)
print(m.group(1) if m else "0")
PY
)"
    if (( build_num < LLAMA_MIN_BUILD )); then
        log_warn "Existing llama-server build=${build_num} < required ${LLAMA_MIN_BUILD}"
        return 1
    fi
    if (( DOWNLOAD_ONLY == 0 )); then
        local dev_out
        dev_out="$(LD_LIBRARY_PATH="${LLAMA_DIR}:${LD_LIBRARY_PATH:-}" "$bin" --list-devices 2>&1 || true)"
        if [[ "$dev_out" != *"CUDA0"* ]]; then
            log_warn "llama-server (build ${build_num}) did NOT detect CUDA0! Output: ${dev_out}"
            return 1
        fi
    fi
    LLAMA_DETECTED_BUILD="$build_num"
    return 0
}

resumable_fetch() {
    local url="$1"
    local dest_part="$2"
    mkdir -p "$(dirname "$dest_part")"
    (
        # Critical AutoDL anti-throttle rule: hf-mirror.com is a domestic CDN; routing it via /etc/network_turbo overseas proxy drops 100 MB/s -> 2 MB/s!
        if [[ "$url" == https://hf-mirror.com/* ]]; then
            unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY
        fi
        if command -v aria2c >/dev/null 2>&1 && [[ ! -f "$dest_part" || -f "${dest_part}.aria2" ]]; then
            aria2c --continue=true --auto-file-renaming=false --max-connection-per-server=8 --split=8 --min-split-size=16M \
                --retry-wait=3 --max-tries=5 --console-log-level=warn \
                --dir="$(dirname "$dest_part")" --out="$(basename "$dest_part")" "$url"
        elif command -v curl >/dev/null 2>&1; then
            curl -fL -C - --retry 5 --retry-delay 3 --connect-timeout 20 "$url" -o "$dest_part"
        else
            wget -c --tries=5 --waitretry=3 --timeout=30 -O "$dest_part" "$url"
        fi
    )
}

install_prebuilt_llama() {
    local tag="$1"
    local main_tar="llama-${tag}-bin-ubuntu-cuda-12.8-x64.tar.gz"
    local cudart_tar="cudart-llama-${tag}-bin-ubuntu-cuda-12.8-x64.tar.gz"
    local base_url="https://github.com/ggml-org/llama.cpp/releases/download/${tag}"
    local dl_dir="${CACHE_DIR}/llama_tarballs"
    local stage_dir="${LLAMA_DIR}/_extract_${tag}"

    mkdir -p "$dl_dir"
    rm -rf "$stage_dir"
    mkdir -p "$stage_dir"

    log_info "Downloading prebuilt llama.cpp ${tag} Ubuntu CUDA 12.8 binaries..."
    resumable_fetch "${base_url}/${main_tar}" "${dl_dir}/${main_tar}" || return 1
    if ! resumable_fetch "${base_url}/${cudart_tar}" "${dl_dir}/${cudart_tar}"; then
        log_warn "Optional cudart bundle download failed for ${tag}; proceeding if container CUDA runtime satisfies .so deps."
    fi

    tar -xzf "${dl_dir}/${main_tar}" -C "$stage_dir" || return 1
    if [[ -f "${dl_dir}/${cudart_tar}" ]]; then
        tar -xzf "${dl_dir}/${cudart_tar}" -C "$stage_dir" || log_warn "cudart tarball extraction skipped"
    fi

    local found_srv
    found_srv="$(find "$stage_dir" -type f -name 'llama-server' | head -n 1 || true)"
    [[ -n "$found_srv" ]] || return 1
    local bin_parent
    bin_parent="$(dirname "$found_srv")"
    cp -af "${bin_parent}/." "${LLAMA_DIR}/"
    find "$stage_dir" \( -type f -o -type l \) -name 'lib*.so*' -exec cp -af {} "${LLAMA_DIR}/" \; 2>/dev/null || true
    chmod +x "${LLAMA_DIR}/llama-server"
    rm -rf "$stage_dir"
    return 0
}

build_llama_from_source() {
    log_info "Compiling llama-server from source with CUDA (CMake + nvcc) inside ${WORK_ROOT}/build-llama-cpp..."
    command -v nvcc >/dev/null 2>&1 || {
        [[ -x /usr/local/cuda/bin/nvcc ]] && export PATH="/usr/local/cuda/bin:${PATH}"
    }
    command -v nvcc >/dev/null 2>&1 || die "nvcc not found; cannot compile CUDA llama-server from source" 21

    if ! command -v cmake >/dev/null 2>&1 || ! command -v git >/dev/null 2>&1 || ! command -v g++ >/dev/null 2>&1; then
        if command -v apt-get >/dev/null 2>&1 && [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
            log_info "Installing cmake, build-essential, git via apt-get..."
            apt-get update -y && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends cmake build-essential git ca-certificates
        else
            die "cmake/git/g++ missing and non-root cannot apt-get install" 21
        fi
    fi

    local src_dir="${WORK_ROOT}/build-llama-cpp/llama.cpp"
    mkdir -p "$(dirname "$src_dir")"
    if [[ ! -d "${src_dir}/.git" ]]; then
        git clone --depth 1 --branch "${LLAMA_PREFERRED_TAG}" https://github.com/ggml-org/llama.cpp.git "$src_dir" \
            || git clone --depth 1 https://github.com/ggml-org/llama.cpp.git "$src_dir" \
            || die "Failed to git clone ggml-org/llama.cpp" 22
    fi

    local cuda_arch="${GPU_COMPUTE_CAP//./}"
    [[ "$cuda_arch" =~ ^[0-9]+$ ]] || cuda_arch="80;86;89"

    cmake -S "$src_dir" -B "${src_dir}/build" \
        -DGGML_CUDA=ON \
        -DCMAKE_CUDA_ARCHITECTURES="${cuda_arch}" \
        -DLLAMA_CURL=OFF \
        -DCMAKE_BUILD_TYPE=Release
    cmake --build "${src_dir}/build" --config Release --target llama-server -j"$(nproc)"

    cp -af "${src_dir}/build/bin/llama-server" "${LLAMA_DIR}/llama-server"
    find "${src_dir}/build" \( -type f -o -type l \) -name 'lib*.so*' -exec cp -af {} "${LLAMA_DIR}/" \; 2>/dev/null || true
    chmod +x "${LLAMA_DIR}/llama-server"
}

log_info "=== Phase 2/5: Ensuring llama-server (build >= ${LLAMA_MIN_BUILD} + CUDA) ==="
LLAMA_DETECTED_BUILD=0
if (( DOWNLOAD_ONLY == 1 )); then
    log_info "Cardless --download-only mode (0.5 vCPU / 2 GB RAM safe): deferring CUDA llama-server installation/compilation until GPU boot."
elif (( BUILD_FROM_SOURCE == 1 )); then
    build_llama_from_source
    verify_llama_binary || die "Source-built llama-server failed version/CUDA0 verification!" 23
elif verify_llama_binary; then
    log_ok "Reusing verified llama-server (build ${LLAMA_DETECTED_BUILD}) at ${LLAMA_DIR}/llama-server"
else
    if install_prebuilt_llama "$LLAMA_PREFERRED_TAG" && verify_llama_binary; then
        log_ok "Installed prebuilt llama-server (${LLAMA_PREFERRED_TAG}, build ${LLAMA_DETECTED_BUILD})"
    elif install_prebuilt_llama "$LLAMA_FALLBACK_TAG" && verify_llama_binary; then
        log_ok "Installed fallback prebuilt llama-server (${LLAMA_FALLBACK_TAG}, build ${LLAMA_DETECTED_BUILD})"
    else
        log_warn "Prebuilt binary unavailable or incompatible with container glibc/CUDA driver; falling back to source build..."
        build_llama_from_source
        verify_llama_binary || die "llama-server failed version (>=${LLAMA_MIN_BUILD}) or CUDA0 verification after source build!" 23
        log_ok "Compiled & verified CUDA llama-server (build ${LLAMA_DETECTED_BUILD})"
    fi
fi

# ==============================================================================
# PHASE 3: RESUMABLE MODEL DOWNLOAD, SHARD-2 PAIRING & 3-STAGE INTEGRITY GATE
# ==============================================================================
verify_gguf_header_and_split() {
    local fpath="$1"
    local expected_bytes="$2"
    local expected_split_no="$3"     # -1 if single file (mmproj), else 0 or 1
    local expected_split_cnt="$4"    # 0 if single file, else 2

    python3 - "$fpath" "$expected_bytes" "$expected_split_no" "$expected_split_cnt" <<'PY'
import os, struct, sys

path = sys.argv[1]
exp_bytes = int(sys.argv[2])
exp_split_no = int(sys.argv[3])
exp_split_cnt = int(sys.argv[4])

actual_bytes = os.path.getsize(path)
if actual_bytes != exp_bytes:
    raise SystemExit(f"SIZE_MISMATCH: actual={actual_bytes} != expected={exp_bytes} ({path})")

# GGUF v3 metadata parser
SCALAR_FMT = {
    0: ("<B", 1),   # UINT8
    1: ("<b", 1),   # INT8
    2: ("<H", 2),   # UINT16
    3: ("<h", 2),   # INT16
    4: ("<I", 4),   # UINT32
    5: ("<i", 4),   # INT32
    6: ("<f", 4),   # FLOAT32
    7: ("<?", 1),   # BOOL
    10: ("<Q", 8),  # UINT64
    11: ("<q", 8),  # INT64
    12: ("<d", 8),  # FLOAT64
}

def read_exact(fh, n: int) -> bytes:
    b = fh.read(n)
    if len(b) != n:
        raise SystemExit(f"GGUF_EOF_IN_HEADER: needed {n} bytes, got {len(b)}")
    return b

def read_str(fh) -> str:
    (slen,) = struct.unpack("<Q", read_exact(fh, 8))
    if slen > 64 * 1024 * 1024:
        raise SystemExit(f"GGUF_CORRUPT_STRING_LEN: {slen}")
    return read_exact(fh, slen).decode("utf-8", errors="replace")

def skip_or_read_val(fh, vtype: int, capture_scalar: bool = True):
    if vtype in SCALAR_FMT:
        fmt, sz = SCALAR_FMT[vtype]
        raw = read_exact(fh, sz)
        return struct.unpack(fmt, raw)[0] if capture_scalar else None
    if vtype == 8:  # STRING
        (slen,) = struct.unpack("<Q", read_exact(fh, 8))
        if slen > 128 * 1024 * 1024:
            raise SystemExit(f"GGUF_CORRUPT_VAL_STRING_LEN: {slen}")
        if capture_scalar and slen <= 256:
            return read_exact(fh, slen).decode("utf-8", errors="replace")
        fh.seek(slen, os.SEEK_CUR)
        return None
    if vtype == 9:  # ARRAY
        elem_type, arr_len = struct.unpack("<IQ", read_exact(fh, 12))
        if elem_type in SCALAR_FMT:
            _, sz = SCALAR_FMT[elem_type]
            fh.seek(sz * arr_len, os.SEEK_CUR)
        else:
            for _ in range(arr_len):
                skip_or_read_val(fh, elem_type, capture_scalar=False)
        return None
    raise SystemExit(f"GGUF_UNKNOWN_KV_TYPE: {vtype}")

with open(path, "rb") as fh:
    magic = read_exact(fh, 4)
    if magic != b"GGUF":
        raise SystemExit(f"BAD_GGUF_MAGIC: {magic!r} (likely HTML error page or corrupt file)")
    version, n_tensors, n_kv = struct.unpack("<IQQ", read_exact(fh, 20))
    if version != 3:
        raise SystemExit(f"UNSUPPORTED_GGUF_VERSION: {version} (expected GGUF v3)")
    if n_tensors < 1 or n_kv < 1:
        raise SystemExit(f"EMPTY_GGUF_HEADER: tensors={n_tensors}, kv={n_kv}")

    kv_small = {}
    for _ in range(n_kv):
        k = read_str(fh)
        (vtype,) = struct.unpack("<I", read_exact(fh, 4))
        val = skip_or_read_val(fh, vtype, capture_scalar=(k.startswith("split.") or k == "general.architecture"))
        if val is not None:
            kv_small[k] = val

    if exp_split_no >= 0:
        actual_no = kv_small.get("split.no")
        actual_cnt = kv_small.get("split.count")
        if actual_no != exp_split_no or actual_cnt != exp_split_cnt:
            raise SystemExit(
                f"SPLIT_METADATA_MISMATCH: got split.no={actual_no}, split.count={actual_cnt}; "
                f"expected split.no={exp_split_no}, split.count={exp_split_cnt} (never use raw .gguf_file without split KV!)"
            )
PY
}

verify_sha256_stamped() {
    local fpath="$1"
    local expected_bytes="$2"
    local expected_sha="$3"
    local stamp_file="${fpath}.sha256.ok"
    local cur_mtime
    cur_mtime="$(stat -c '%Y' "$fpath")"
    local expected_stamp="${expected_bytes}:${cur_mtime}:${expected_sha}"

    if (( FORCE_SHA256 == 0 )) && [[ -f "$stamp_file" ]]; then
        local recorded
        recorded="$(cat "$stamp_file" 2>/dev/null || true)"
        if [[ "$recorded" == "$expected_stamp" ]]; then
            log_ok "SHA-256 stamp valid (fast-path): $(basename "$fpath") [${expected_sha:0:16}...]"
            return 0
        fi
    fi

    log_info "Computing streaming SHA-256 for $(basename "$fpath") (${expected_bytes} bytes)..."
    local actual_sha
    actual_sha="$(sha256sum "$fpath" | awk '{print tolower($1)}')"
    if [[ "$actual_sha" != "${expected_sha,,}" ]]; then
        rm -f "$stamp_file"
        die "SHA-256 MISMATCH on $(basename "$fpath")! actual=${actual_sha} != expected=${expected_sha}" 31
    fi
    cur_mtime="$(stat -c '%Y' "$fpath")"
    printf '%s\n' "${expected_bytes}:${cur_mtime}:${expected_sha}" > "$stamp_file"
    log_ok "SHA-256 verified: $(basename "$fpath") == ${actual_sha}"
}

ensure_verified_gguf() {
    local label="$1"
    local dest_path="$2"
    local primary_repo_path="$3"
    local fallback_repo_path="$4"
    local expected_bytes="$5"
    local expected_sha="$6"
    local split_no="$7"
    local split_cnt="$8"

    if [[ -f "$dest_path" ]]; then
        local cur_size
        cur_size="$(stat -c '%s' "$dest_path")"
        if [[ "$cur_size" == "$expected_bytes" ]]; then
            verify_gguf_header_and_split "$dest_path" "$expected_bytes" "$split_no" "$split_cnt"
            verify_sha256_stamped "$dest_path" "$expected_bytes" "$expected_sha"
            return 0
        fi
        if (( RESTART_ONLY == 1 )); then
            die "--restart-only set, but ${dest_path} size (${cur_size}) != expected (${expected_bytes})" 30
        fi
        log_warn "Existing ${dest_path} has partial/mismatched size (${cur_size} != ${expected_bytes}); moving to .part for resume..."
        if (( cur_size < expected_bytes )); then
            mv -f "$dest_path" "${dest_path}.part"
        else
            rm -f "$dest_path" "${dest_path}.part"
        fi
    elif (( RESTART_ONLY == 1 )); then
        die "--restart-only set, but required model file is missing: ${dest_path}" 30
    fi

    local part_path="${dest_path}.part"
    if [[ -f "$part_path" ]]; then
        local psize
        psize="$(stat -c '%s' "$part_path")"
        if (( psize > expected_bytes )); then
            log_warn "Removing oversized corrupt partial file ${part_path} (${psize} > ${expected_bytes})"
            rm -f "$part_path"
        fi
    fi

    local urls=("${HF_ENDPOINT%/}/${primary_repo_path}")
    [[ -n "$fallback_repo_path" ]] && urls+=("${HF_ENDPOINT%/}/${fallback_repo_path}")
    if [[ "${HF_ENDPOINT%/}" != "https://huggingface.co" ]]; then
        urls+=("https://huggingface.co/${primary_repo_path}")
        [[ -n "$fallback_repo_path" ]] && urls+=("https://huggingface.co/${fallback_repo_path}")
    fi

    local fetched_ok=0
    for u in "${urls[@]}"; do
        log_info "Downloading ${label} -> $(basename "$dest_path") from ${u}"
        if resumable_fetch "$u" "$part_path"; then
            local got_size
            got_size="$(stat -c '%s' "$part_path" 2>/dev/null || echo 0)"
            if [[ "$got_size" == "$expected_bytes" ]]; then
                fetched_ok=1
                break
            fi
            log_warn "Download exited 0 from ${u} but size=${got_size} != ${expected_bytes}; retrying next mirror..."
            (( got_size > expected_bytes )) && rm -f "$part_path"
        else
            log_warn "Download interrupted/failed from ${u}; trying next mirror with resume..."
        fi
    done

    (( fetched_ok == 1 )) || die "Failed to download ${label} ($(basename "$dest_path")) across all configured mirrors!" 32

    log_info "Running GGUF v3 binary header & split pairing audit on $(basename "$dest_path")..."
    verify_gguf_header_and_split "$part_path" "$expected_bytes" "$split_no" "$split_cnt"
    mv -f "$part_path" "$dest_path"
    verify_sha256_stamped "$dest_path" "$expected_bytes" "$expected_sha"
}

log_info "=== Phase 3/5: Downloading & Verifying GGUF Shards (Paired 00001-of-00002 & 00002-of-00002) ==="

ensure_verified_gguf \
    "Shard-1 (${QUANT_TIER} Abliterated Core + MTP)" \
    "$SHARD1_PATH" "$SHARD1_REPO_PATH" "" \
    "$SHARD1_BYTES" "$SHARD1_SHA256" 0 2

ensure_verified_gguf \
    "Shard-2 (Official PLE ${PLE_VARIANT} Paired as 00002-of-00002)" \
    "$SHARD2_PATH" "$SHARD2_PRIMARY_REPO_PATH" "$SHARD2_FALLBACK_REPO_PATH" \
    "$SHARD2_BYTES" "$SHARD2_SHA256" 1 2

if (( SKIP_MMPROJ == 0 )); then
    ensure_verified_gguf \
        "Vision Projector (mmproj-Qwen4-35B-A3B-BF16)" \
        "$MMPROJ_PATH" "$MMPROJ_REPO_PATH" "" \
        "$MMPROJ_BYTES" "$MMPROJ_SHA256" -1 0
fi

# Verify contiguous prefix pairing invariant required by llama.cpp multi-shard loader
EXPECTED_PAIR_CHECK="${SHARD1_NAME/-00001-of-00002.gguf/-00002-of-00002.gguf}"
if [[ "$SHARD2_NAME" != "$EXPECTED_PAIR_CHECK" ]] || [[ ! -f "$SHARD1_PATH" ]] || [[ ! -f "$SHARD2_PATH" ]]; then
    die "Shard pairing invariant violated: ${SHARD1_NAME} vs ${SHARD2_NAME}" 33
fi

# Emit standard sha256sum manifest for external audits
MANIFEST_SHA_FILE="${MODEL_DIR}/MODEL_MANIFEST.sha256"
{
    printf '%s  %s\n' "$SHARD1_SHA256" "$SHARD1_NAME"
    printf '%s  %s\n' "$SHARD2_SHA256" "$SHARD2_NAME"
    if (( SKIP_MMPROJ == 0 )); then
        printf '%s  %s\n' "$MMPROJ_SHA256" "$MMPROJ_NAME"
    fi
} > "${MANIFEST_SHA_FILE}.tmp"
mv -f "${MANIFEST_SHA_FILE}.tmp" "$MANIFEST_SHA_FILE"
log_ok "All GGUF files verified & paired cleanly (manifest: ${MANIFEST_SHA_FILE})."

if (( DOWNLOAD_ONLY == 1 )); then
    log_ok "Cardless --download-only pre-staging complete! Switch AutoDL instance to GPU mode and re-run without --download-only."
    printf 'DOWNLOAD_READY\n'
    exit 0
fi

# ==============================================================================
# PHASE 4: AUTO-SELECT HARDWARE PROFILE & START LLAMA-SERVER DAEMON
# ==============================================================================
log_info "=== Phase 4/5: Auto-Selecting Hardware Flags & Launching llama-server ==="

SERVER_ARGS=(
    -m "$SHARD1_PATH"
    --load-mode mmap
    -ctk q8_0
    -ctv q8_0
    --cache-ram 0
    --spec-type draft-mtp
    --spec-draft-n-max 3
    --reasoning-budget 0
    --no-webui
    --parallel 1
    --host "$HOST"
    --port "$PORT"
)

if (( GPU_TOTAL_MIB >= ULTRA_VRAM_THRESHOLD_MIB )); then
    # >= 45 GiB VRAM (Colab G4 96G / A100 80G / H100 80G):
    # Full GPU offload including 11.52 GB PLE table (no CPU offload, no lazy mmap thrash) + Flash Attention + 16K ctx
    VRAM_PROFILE="ULTRA_VRAM_48G_PLUS"
    SELECTED_CTX="${CTX_OVERRIDE:-16384}"
    SERVER_ARGS+=( -ngl 99 -fa on -c "$SELECTED_CTX" )
    if (( SKIP_MMPROJ == 0 )); then
        SERVER_ARGS+=( --mmproj "$MMPROJ_PATH" )
    fi
elif (( GPU_TOTAL_MIB >= HIGH_VRAM_THRESHOLD_MIB )); then
    # >= 22 GiB VRAM (RTX 4090 / 4090D / 3090 / L4 / L20 / 5090):
    # 100% transformer layers on GPU + CPU PLE mmap + GPU mmproj + Flash Attention + 16K context
    VRAM_PROFILE="HIGH_VRAM_24G_PLUS"
    SELECTED_CTX="${CTX_OVERRIDE:-16384}"
    SERVER_ARGS+=( -ot "per_layer_token_embd=CPU" -lzm on -ngl 99 -fa on -fit on -fitt 1024 -c "$SELECTED_CTX" )
    if (( SKIP_MMPROJ == 0 )); then
        SERVER_ARGS+=( --mmproj "$MMPROJ_PATH" )
    fi
elif (( GPU_TOTAL_MIB >= MID_16G_VRAM_THRESHOLD_MIB )); then
    # 15.5 - 21.9 GiB VRAM (RTX 4080 16G / 4060 Ti 16G / T4 16G / V100 16G):
    # All transformer layers on GPU, keep 902 MB mmproj in CPU RAM, 16K context
    VRAM_PROFILE="MID_VRAM_16G"
    SELECTED_CTX="${CTX_OVERRIDE:-16384}"
    SERVER_ARGS+=( -ot "per_layer_token_embd=CPU" -lzm on -ngl 99 -fa on -fit on -fitt 1200 -c "$SELECTED_CTX" )
    if (( SKIP_MMPROJ == 0 )); then
        SERVER_ARGS+=( --mmproj "$MMPROJ_PATH" --no-mmproj-offload )
    fi
else
    # 11.5 - 15.4 GiB VRAM (RTX 3060 12G / 4070 12G / 4070 Ti 12G):
    # Dynamic --fit with 1400 MiB safety margin, mmproj on CPU RAM, 8192 context
    VRAM_PROFILE="LOW_VRAM_12G"
    SELECTED_CTX="${CTX_OVERRIDE:-8192}"
    SERVER_ARGS+=( -ot "per_layer_token_embd=CPU" -lzm on -fit on -fitt 1400 -c "$SELECTED_CTX" )
    if (( SKIP_MMPROJ == 0 )); then
        SERVER_ARGS+=( --mmproj "$MMPROJ_PATH" --no-mmproj-offload )
    fi
fi

log_info "Selected profile=${VRAM_PROFILE} (GPU=${GPU_NAME}, VRAM=${GPU_TOTAL_MIB} MiB, ctx=${SELECTED_CTX})"

# Persist self-contained launcher script so cloud_batch_runner.py watchdog can auto-restart deterministically
LAUNCHER_SH="${RUNTIME_DIR}/launch_llama_server.sh"
LOG_FILE="${RUNTIME_DIR}/llama_server.log"
PID_FILE="${RUNTIME_DIR}/llama_server.pid"
ENV_JSON="${RUNTIME_DIR}/server_env.json"

{
    printf '#!/usr/bin/env bash\nset -Eeuo pipefail\n'
    printf 'export MALLOC_ARENA_MAX=2\n'
    printf 'export LD_LIBRARY_PATH=%q:"${LD_LIBRARY_PATH:-}"\n' "$LLAMA_DIR"
    printf 'export TMPDIR=%q\n' "$TMPDIR"
    printf 'export NO_PROXY="127.0.0.1,localhost,::1"\nexport no_proxy="127.0.0.1,localhost,::1"\n'
    printf 'exec %q' "${LLAMA_DIR}/llama-server"
    for arg in "${SERVER_ARGS[@]}"; do
        printf ' %q' "$arg"
    done
    printf '\n'
} > "${LAUNCHER_SH}.tmp"
chmod +x "${LAUNCHER_SH}.tmp"
mv -f "${LAUNCHER_SH}.tmp" "$LAUNCHER_SH"

: > "$LOG_FILE"
setsid "$LAUNCHER_SH" >>"$LOG_FILE" 2>&1 < /dev/null &
SERVER_PID=$!
printf '%s\n' "$SERVER_PID" > "$PID_FILE"
log_info "Spawned llama-server daemon (PID=${SERVER_PID}, log=${LOG_FILE}); waiting for readiness..."

READY_HTTP=0
for elapsed in $(seq 1 180); do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
        log_warn "llama-server exited prematurely! Last 50 log lines:"
        tail -n 50 "$LOG_FILE" >&2 || true
        die "llama-server crashed during model load (see ${LOG_FILE})" 41
    fi
    STATUS_PROBE="$(python3 - "http://${HOST}:${PORT}/health" <<'PY'
import json, sys, urllib.request
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
try:
    with opener.open(sys.argv[1], timeout=1.5) as r:
        if r.status == 200:
            body = json.loads(r.read().decode("utf-8", errors="replace"))
            if body.get("status") == "ok":
                print("OK")
except Exception:
    pass
PY
)"
    if [[ "$STATUS_PROBE" == "OK" ]]; then
        READY_HTTP=1
        log_ok "llama-server HTTP /health became ready in ${elapsed}s (PID=${SERVER_PID})."
        break
    fi
    sleep 1
done

if (( READY_HTTP == 0 )); then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    tail -n 50 "$LOG_FILE" >&2 || true
    die "Timed out (180s) waiting for llama-server /health on http://${HOST}:${PORT}" 42
fi

# Verify actual GPU VRAM allocation (abort on silent CPU fallback!)
POST_LOAD_USED_MIB="$(nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits | head -n 1 | tr -d ' ')"
if [[ "$POST_LOAD_USED_MIB" =~ ^[0-9]+$ ]] && (( POST_LOAD_USED_MIB < 7500 )); then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    die "Silent CPU fallback detected! GPU memory.used is only ${POST_LOAD_USED_MIB} MiB (< 7500 MiB expected for 35B GSQ-RCO)." 43
fi
log_ok "GPU offload verified: active GPU VRAM usage = ${POST_LOAD_USED_MIB} MiB."

# ==============================================================================
# PHASE 5: LIVE GBNF JSON_SCHEMA SMOKE TEST & THROUGHPUT CANARY
# ==============================================================================
log_info "=== Phase 5/5: Running Live GBNF json_schema Smoke Test ==="

SMOKE_JSON="$(python3 - "http://${HOST}:${PORT}" "$ALLOW_SLOW_CANARY" <<'PY'
import json, sys, time, urllib.request

base_url = sys.argv[1].rstrip("/")
allow_slow = int(sys.argv[2]) == 1
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

schema = {
    "type": "object",
    "properties": {
        "canonical_event_title_zh": {"type": "string"},
        "pla_hull": {"type": "string"},
        "side": {"type": "string", "enum": ["PLA", "CCG", "FOREIGN", "GEO"]},
        "epistemic_modality": {
            "type": "string",
            "enum": ["OBSERVED_EVENT", "DOCTRINAL_CAPABILITY", "HYPOTHETICAL_SCENARIO", "UNVERIFIED_CLAIM"],
        },
    },
    "required": ["canonical_event_title_zh", "pla_hull", "side", "epistemic_modality"],
    "additionalProperties": False,
}

payload = {
    "model": "qwen4-35b-a3b-gsq-rco",
    "messages": [
        {
            "role": "system",
            "content": "Extract structured military event facts strictly matching the JSON schema. Output JSON only.",
        },
        {
            "role": "user",
            "content": "On 2026-05-12, PLA Navy Type 055 destroyer Nanchang (hull 101) transited the Miyako Strait into the Philippine Sea.",
        },
    ],
    "temperature": 0.0,
    "max_tokens": 192,
    "response_format": {
        "type": "json_schema",
        "json_schema": {"name": "smoke_test_schema", "strict": True, "schema": schema},
    },
    "chat_template_kwargs": {"enable_thinking": False},
}

t0 = time.perf_counter()
req = urllib.request.Request(
    f"{base_url}/v1/chat/completions",
    data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
    headers={"Content-Type": "application/json"},
    method="POST",
)
with opener.open(req, timeout=60) as resp:
    if resp.status != 200:
        raise SystemExit(f"HTTP_{resp.status}")
    body = json.loads(resp.read().decode("utf-8"))
elapsed = max(0.001, time.perf_counter() - t0)

choice = (body.get("choices") or [{}])[0]
content = ((choice.get("message") or {}).get("content") or "").strip()
parsed = json.loads(content)

for req_k in ("canonical_event_title_zh", "pla_hull", "side", "epistemic_modality"):
    if req_k not in parsed or not isinstance(parsed[req_k], str) or not parsed[req_k].strip():
        raise SystemExit(f"MISSING_OR_EMPTY_KEY:{req_k}:{content}")
if parsed["side"] != "PLA":
    raise SystemExit(f"UNEXPECTED_ENUM_SIDE:{parsed['side']}")
if "101" not in parsed["pla_hull"]:
    raise SystemExit(f"HULL_EXTRACTION_SANITY_FAILED:{parsed['pla_hull']}")

usage = body.get("usage") or {}
comp_toks = int(usage.get("completion_tokens") or max(1, len(content) // 3))
tok_per_s = round(comp_toks / elapsed, 2)
if not allow_slow and tok_per_s < 8.0:
    raise SystemExit(f"CANARY_THROUGHPUT_TOO_LOW:{tok_per_s} tok/s (< 8.0 tok/s threshold)")

print(json.dumps({"ok": True, "elapsed_s": round(elapsed, 3), "completion_tokens": comp_toks, "tok_per_s": tok_per_s, "sample": parsed}, ensure_ascii=False))
PY
)" || {
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    die "Live GBNF JSON smoke test FAILED! Aborting before READY." 51
}

log_ok "Live GBNF JSON smoke test passed: ${SMOKE_JSON}"

# Write atomic runtime metadata receipt for cloud_batch_runner.py
python3 - "$ENV_JSON" "$SMOKE_JSON" <<PY
import json, pathlib, sys
env_data = {
    "schema": "gpu_kit_cloud_kit_server_env_v1",
    "created_at_utc": "$(ts_utc)",
    "script_version": "${SCRIPT_VERSION}",
    "base_url": "http://${HOST}:${PORT}",
    "host": "${HOST}",
    "port": int("${PORT}"),
    "pid": int("${SERVER_PID}"),
    "pid_file": "${PID_FILE}",
    "log_file": "${LOG_FILE}",
    "launcher_script": "${LAUNCHER_SH}",
    "llama_build": int("${LLAMA_DETECTED_BUILD}"),
    "quant_id": "${QUANT_ID}",
    "quant_tier": "${QUANT_TIER}",
    "ple_variant": "${PLE_VARIANT}",
    "shard1_path": "${SHARD1_PATH}",
    "shard1_sha256": "${SHARD1_SHA256}",
    "shard2_path": "${SHARD2_PATH}",
    "shard2_sha256": "${SHARD2_SHA256}",
    "mmproj_path": "" if int("${SKIP_MMPROJ}") == 1 else "${MMPROJ_PATH}",
    "mmproj_sha256": "" if int("${SKIP_MMPROJ}") == 1 else "${MMPROJ_SHA256}",
    "vram_profile": "${VRAM_PROFILE}",
    "ctx_size": int("${SELECTED_CTX}"),
    "gpu_name": "${GPU_NAME}",
    "gpu_total_mib": int("${GPU_TOTAL_MIB}"),
    "gpu_used_mib_post_load": int("${POST_LOAD_USED_MIB}"),
    "effective_ram_mib": int("${EFFECTIVE_RAM_MIB}"),
    "smoke_test": json.loads(sys.argv[2]),
}
p = pathlib.Path(sys.argv[1])
tmp = p.with_suffix(".json.tmp")
tmp.write_text(json.dumps(env_data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
tmp.replace(p)
PY

log_ok "Runtime receipt persisted to ${ENV_JSON}"
printf 'READY\n'

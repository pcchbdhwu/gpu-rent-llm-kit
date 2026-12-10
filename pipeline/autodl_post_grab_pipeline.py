"""Verify a GPU receipt and run a restartable batch over OpenSSH."""
import argparse
import hashlib
import json
import math
import os
import re
import shlex
import subprocess
import tempfile
from pathlib import Path
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
PRESETS = {
    "qwen4-35b-iq2s": ("llama.cpp", "Qwen4-35B-A3B"),
    "qwen2.5-7b-vllm": ("vllm", "Qwen/Qwen2.5-7B-Instruct"),
    "qwen3-30b-a3b-llamacpp": ("llama.cpp", "Qwen3-30B-A3B"),
    "ollama-generic": ("ollama", "qwen2.5:7b"),
}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def watcher_receipt(config):
    url = config["watcher_url"]
    if not re.fullmatch(r"http://127\.0\.0\.1:[1-9]\d{0,4}", url):
        raise ValueError("watcher_url must be an explicit loopback HTTP origin")
    opener = build_opener(ProxyHandler({}), NoRedirect())
    with opener.open(url + "/", timeout=5) as response:
        dashboard = response.read(1024 * 1024).decode("utf-8")
    token = re.search(r'<meta name="local-token" content="([a-zA-Z0-9_-]+)">', dashboard)
    if not token:
        raise ValueError("Watcher dashboard did not provide its local access token")
    request = Request(url + "/api/receipts", headers={"X-Local-Token": token[1]})
    with opener.open(request, timeout=5) as response:
        receipts = json.load(response)["receipts"]
    matches = [item for item in receipts if item.get("instance_id") == config["instance_id"]]
    if len(matches) != 1 or matches[0].get("observed_state") != "running":
        raise ValueError("Expected one running receipt for the configured instance")
    for field, limit in (("hourly_price_cny", "max_hourly_cny"), ("storage_daily_cny", "max_storage_daily_cny")):
        price, ceiling = matches[0][field], config[limit]
        if any(type(n) not in (int, float) or not math.isfinite(n) or n < 0 for n in (price, ceiling)) or price > ceiling:
            raise ValueError(f"Receipt exceeds or has invalid {field} budget")
    return matches[0]


class SSH:
    def __init__(self, alias):
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}", alias):
            raise ValueError("Use an OpenSSH host alias")
        self.alias = alias
        self.options = ["-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=15",
                        "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
                        "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes"]

    def run(self, *args, timeout=60, check=True, capture=False):
        return subprocess.run(
            ["ssh", *self.options, "-T", self.alias, shlex.join(args)],
            timeout=timeout, check=check, stdout=subprocess.PIPE if capture else None, text=True,
        )

    def upload(self, path, remote):
        data = path.read_bytes()
        expected = hashlib.sha256(data).hexdigest()
        # Atomic writes and content addressing keep the checkpoint associated with the same input.
        script = ("import hashlib,os,pathlib,sys,tempfile;"
                  "p=pathlib.Path(sys.argv[1]); b=sys.stdin.buffer.read();"
                  "assert hashlib.sha256(b).hexdigest()==sys.argv[2];"
                  "f=tempfile.NamedTemporaryFile(dir=p.parent,delete=False);"
                  "f.write(b); f.flush(); os.fsync(f.fileno()); f.close(); os.replace(f.name,p)")
        subprocess.run(["ssh", *self.options, "-T", self.alias,
                        shlex.join(("python3", "-c", script, remote, expected))],
                       input=data, timeout=300, check=True)

    def download(self, remote, path):
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
            temporary = Path(output.name)
            try:
                subprocess.run(["ssh", *self.options, "-T", self.alias, shlex.join(("cat", "--", remote))],
                               stdout=output, timeout=300, check=True)
            except BaseException:
                output.close()
                temporary.unlink()
                raise
        os.replace(temporary, path)


HARDWARE = r"""
set -eu
test -d "$1"
test "$(python3 -c 'import sys; print(int(sys.version_info >= (3,10)))')" = 1
python3 - "$1" <<'PY'
import json, os, re, shutil, subprocess, sys
root = sys.argv[1]
gpu_out = subprocess.check_output(
    ["nvidia-smi", "--query-gpu=name,memory.total,compute_cap", "--format=csv,noheader,nounits"], text=True
).strip().splitlines()
gpus = []
for row in gpu_out:
    parts = [p.strip() for p in row.split(",")]
    if len(parts) >= 2:
        gpus.append({
            "name": parts[0],
            "vram_mib": int(float(parts[1])),
            "compute_cap": parts[2] if len(parts) >= 3 else "",
        })
smi_text = subprocess.check_output(["nvidia-smi"], text=True)
cuda_m = re.search(r"CUDA Version:\s*(\d+\.\d+)", smi_text)
mem_mib = 0
with open("/proc/meminfo", encoding="utf-8") as fh:
    for line in fh:
        if line.startswith("MemTotal:"):
            mem_mib = int(line.split()[1]) // 1024
            break
for cg in ("/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"):
    if os.path.exists(cg):
        raw = open(cg, encoding="utf-8").read().strip()
        if raw.isdigit():
            val = int(raw) // (1024 * 1024)
            if 0 < val < mem_mib:
                mem_mib = val
disk_mib = shutil.disk_usage(root).free // (1024 * 1024)
print(json.dumps({
    "hostname": os.uname().nodename,
    "autodl_instance_id": os.environ.get("AutoDL_INSTANCE_ID") or os.environ.get("AUTODL_INSTANCE_ID") or "",
    "gpus": gpus,
    "cuda_max": cuda_m.group(1) if cuda_m else "",
    "ram_mib": mem_mib,
    "disk_free_mib": disk_mib,
}))
PY
"""


def _cuda_tuple(value):
    m = re.fullmatch(r"(\d+)\.(\d+)", str(value or "").strip())
    return (int(m.group(1)), int(m.group(2))) if m else None


def run(args):
    config = json.loads(args.config.read_text(encoding="utf-8-sig"))
    preset = config.get("preset", "qwen4-35b-iq2s")
    if preset not in PRESETS:
        raise ValueError(f"Unsupported preset: {preset}")
    backend, expected_model = PRESETS[preset]
    input_path = args.input.resolve()
    if not input_path.is_file() or input_path.suffix.lower() not in {".txt", ".md", ".pdf", ".jsonl"}:
        raise ValueError("Input must be a TXT, Markdown, PDF or JSONL file")
    remote_root = config["remote_root"]
    if not re.fullmatch(r"/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+", remote_root):
        raise ValueError("remote_root must be an absolute Linux data directory")
    minutes = config["max_batch_minutes"]
    if type(minutes) is not int or not 1 <= minutes <= 1440:
        raise ValueError("max_batch_minutes must be between 1 and 1440")
    receipt = watcher_receipt(config)
    remote = SSH(config["ssh_alias"])
    probe_raw = remote.run("bash", "-c", HARDWARE, "check", remote_root, capture=True).stdout.strip().splitlines()[-1]
    hw = json.loads(probe_raw)
    # Bind the SSH target to the watcher receipt instance before any upload or shutdown.
    receipt_id = str(receipt["instance_id"]).strip().lower()
    remote_host = str(hw.get("hostname") or "").strip().lower()
    remote_autodl_id = str(hw.get("autodl_instance_id") or "").strip().lower()
    expected_host = str(config.get("expected_remote_hostname") or "").strip().lower()
    if remote_autodl_id:
        if remote_autodl_id != receipt_id:
            raise ValueError(
                "Remote AutoDL_INSTANCE_ID conflicts with watcher receipt instance_id; aborting before upload/shutdown."
            )
        id_bound = True
    else:
        id_bound = (
            (bool(remote_host) and remote_host == receipt_id)
            or (bool(expected_host) and expected_host != "replace-with-autodl-container-hostname" and remote_host == expected_host)
        )
    if not id_bound:
        raise ValueError(
            "SSH host identity could not be bound to watcher receipt instance_id; "
            "set expected_remote_hostname in config to the newly rented container hostname."
        )
    normalize = lambda value: re.sub(r"[^a-z0-9]", "", value.lower())
    gpus = hw.get("gpus") or []
    matched_gpus = [g for g in gpus if normalize(receipt["gpu_model"]) in normalize(g.get("name", ""))]
    if not matched_gpus:
        raise ValueError("SSH host GPU does not match the watcher receipt")
    min_vram_mib = int(config.get("min_vram_gib", 24 if preset != "qwen2.5-7b-vllm" else 16)) * 1024
    if max(int(g.get("vram_mib", 0)) for g in matched_gpus) < min_vram_mib:
        raise ValueError(f"Remote GPU VRAM is below required {min_vram_mib // 1024} GiB")
    min_ram_mib = int(config.get("min_ram_gib", 28 if preset == "qwen4-35b-iq2s" else 16)) * 1024
    if int(hw.get("ram_mib", 0)) < min_ram_mib:
        raise ValueError(f"Remote effective RAM is below required {min_ram_mib // 1024} GiB")
    is_blackwell = any(
        (_cuda_tuple(g.get("compute_cap")) or (0, 0)) >= (10, 0)
        for g in matched_gpus
    ) or bool(re.search(r"\b(?:rtx\s*50\d0(?:\s*d)?|blackwell|g?b[123]00|rtx\s*pro\s*[456]\d00)\b", receipt["gpu_model"], re.I))
    if is_blackwell:
        cuda_ver = _cuda_tuple(hw.get("cuda_max"))
        if not cuda_ver or cuda_ver < (12, 8):
            raise ValueError(f"Blackwell GPU requires driver CUDA >= 12.8 (observed: {hw.get('cuda_max') or 'unknown'})")
    min_disk_mib = int(config.get("min_free_disk_gib", 4)) * 1024
    if int(hw.get("disk_free_mib", 0)) < min_disk_mib:
        raise ValueError(f"Remote data disk has less than {min_disk_mib // 1024} GiB free")
    if args.preflight:
        print("PREFLIGHT=PASS (watcher receipt, instance binding, price caps, GPU/VRAM, RAM, CUDA driver, and free disk)")
        return 0

    runner = ROOT / "cloud_kit" / "cloud_batch_runner.py"
    identity = hashlib.sha256(input_path.read_bytes()).hexdigest()
    identity = hashlib.sha256(f"{identity}:{preset}:{receipt['instance_id']}:{hashlib.sha256(runner.read_bytes()).hexdigest()}".encode()).hexdigest()
    run = f"{remote_root}/gpu-rent-kit/jobs/{identity}"
    server_url = "http://127.0.0.1:18080"
    probe = "import json,sys; d=json.load(sys.stdin); sys.exit(not any(sys.argv[1] in x['id'] for x in d['data']))"
    remote.run("bash", "-o", "pipefail", "-c",
               'curl --noproxy "*" --fail --silent "$1/v1/models" | python3 -c "$2" "$3"',
               "model-check", server_url, probe, expected_model)
    remote.run("mkdir", "-p", "--", run)
    remote.upload(input_path, run + "/input" + input_path.suffix.lower())
    remote.upload(runner, run + "/runner.py")
    runtime = f"{remote_root}/cloud_kit_runtime" if preset == "qwen4-35b-iq2s" else run
    result = remote.run(
        "flock", "-n", run + "/batch.lock", "python3", run + "/runner.py",
        "--input", run + "/input" + input_path.suffix.lower(), "--output", run + "/results.jsonl",
        "--runtime-dir", runtime, "--server-url", server_url, "--backend", backend,
        "--retry-errors", "--max-wallclock-minutes", str(minutes),
        timeout=(minutes + 10) * 60, check=False,
    )
    if result.returncode not in (0, 2):
        return result.returncode
    out = ROOT / "runs" / identity
    out.mkdir(parents=True, exist_ok=True)
    remote_summary = run + "/results.jsonl.summary.json"
    local_summary = out / "results.jsonl.summary.json"
    remote.download(remote_summary, local_summary)
    summary_sha_remote = remote.run("sha256sum", remote_summary, capture=True).stdout.strip().split()[0].lower()
    summary_sha_local = hashlib.sha256(local_summary.read_bytes()).hexdigest().lower()
    if summary_sha_remote != summary_sha_local:
        raise ValueError("Downloaded summary SHA-256 mismatch")
    summary = json.loads(local_summary.read_text(encoding="utf-8"))
    results_sha_verified = False
    if summary.get("total_units", 0):
        remote_results = run + "/results.jsonl"
        local_results = out / "results.jsonl"
        remote.download(remote_results, local_results)
        res_sha_remote = remote.run("sha256sum", remote_results, capture=True).stdout.strip().split()[0].lower()
        res_sha_local = hashlib.sha256(local_results.read_bytes()).hexdigest().lower()
        if res_sha_remote != res_sha_local:
            raise ValueError("Downloaded results.jsonl SHA-256 mismatch")
        results_sha_verified = True
    complete = (
        result.returncode == 0 and summary.get("exit_code") == 0 and summary.get("total_units", 0) > 0
        and results_sha_verified
        and all(summary.get(field) == 0 for field in ("remaining_pending", "unresolved_errors", "accounting_residual"))
    )
    print(f"BATCH_COMPLETE={int(complete)}; output={out.relative_to(ROOT)}")
    if complete and args.auto_poweroff:
        remote.run("shutdown", "-h", "now")
    return 0 if complete else 2


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--auto-poweroff", action="store_true")
    try:
        return run(parser.parse_args())
    except (KeyError, TypeError, OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Pipeline failed: {type(error).__name__}")
        if type(error) is ValueError:
            print(str(error))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())

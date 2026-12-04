"""Measures the hardware of the machine it runs on. Only ever executed ON a remote
worker (inside worker_agent), never used to report the controller's own PC as capacity."""
import os, shutil, subprocess, platform, time

def _meminfo():
    out = {}
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                k, v = line.split(":", 1)
                out[k] = int(v.split()[0]) * 1024
    except OSError:
        pass
    return out

def _gpus():
    if not shutil.which("nvidia-smi"):
        return []
    try:
        r = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total,memory.used,utilization.gpu",
                            "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return []
    gpus = []
    for line in r.stdout.strip().splitlines():
        name, tot, used, util = [x.strip() for x in line.split(",")]
        gpus.append({"model": name, "vram_bytes": int(tot) * 2**20, "vram_used_bytes": int(used) * 2**20,
                     "util_pct": float(util)})
    return gpus

def _net():
    rx = tx = 0
    try:
        with open("/proc/net/dev") as f:
            for line in f.readlines()[2:]:
                name, data = line.split(":", 1)
                if name.strip() == "lo":
                    continue
                p = data.split()
                rx += int(p[0]); tx += int(p[8])
    except OSError:
        pass
    return {"rx_bytes": rx, "tx_bytes": tx}

def probe(storage_path="/"):
    m = _meminfo()
    du = shutil.disk_usage(storage_path)
    try:
        load = os.getloadavg()
    except OSError:
        load = (0.0, 0.0, 0.0)
    return {
        "measured_at": time.time(),
        "hostname": platform.node(),
        "os": platform.platform(),
        "arch": platform.machine(),
        "cpu_cores": os.cpu_count() or 0,
        "load_avg": list(load),
        "ram_total_bytes": m.get("MemTotal", 0),
        "ram_available_bytes": m.get("MemAvailable", 0),
        "disk_total_bytes": du.total,
        "disk_free_bytes": du.free,
        "gpus": _gpus(),
        "network": _net(),
    }

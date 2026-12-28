/**
 * Jetson AGX Thor (tegra264 / JetPack 7) telemetry helpers.
 *
 * Clean-room JavaScript implementation referencing the public Linux sysfs,
 * devfreq, hwmon (INA238 / INA3221), and tegrastats interfaces documented by
 * jetson-stats (https://github.com/rbonghi/jetson_stats).
 *
 * Key Thor hardware facts:
 * - Authoritative detection: `/sys/class/devfreq/gpu-gpc-0` exists.
 *   (Do NOT rely solely on L4T R38+/R39+ or kernel >= 6.8, because JetPack 7.2
 *   also ships on Orin, which keeps its `17000000.gpu` devfreq node.)
 * - `nvidia-smi` on Thor often reports `[N/A]` / Not Supported for `power.draw`,
 *   `power.limit`, `memory.used`, `memory.total`, clocks, and `dmon -s B`.
 * - Never call CUDA `cuMemGetInfo` for VRAM polling on Thor (creating a CUDA
 *   context causes host1x syncpoint issues); stick to NVML / `nvidia-smi`
 *   management queries and `/proc/meminfo` for unified memory.
 * - Carrier-board power uses an `INA238` (`VIN`) reporting `power1_input` in
 *   microwatts (µW), voltage in mV, and current in mA. `VIN` measures complete
 *   system-input power and REPLACES (must not be summed with) module rails.
 * - Module sub-rails use an `INA3221` exposing `in{N}_label`, `in{N}_input`
 *   (mV), `curr{N}_input` (mA), and optional `curr{N}_max` / `curr{N}_crit` (mA).
 *   Skip `NC` labels, channel 7 ("sum of shunt voltages"), and UCSI USB-PD
 *   power-supply nodes (negotiated status, not measured board power).
 */
import fs from "node:fs";
import path from "node:path";

export const THOR_GPC_DEVFREQ = "/sys/class/devfreq/gpu-gpc-0";
export const THOR_NVD_DEVFREQ = "/sys/class/devfreq/gpu-nvd-0";

/** Total system-power rail preference order (first match wins, never summed). */
export const THOR_TOTAL_RAIL_PRIORITY = Object.freeze(["VIN", "POM_5V_IN", "VDD_IN"]);

/** Known Jetson Thor module part-number labels from device tree / board docs. */
export const THOR_MODULE_NAMES = Object.freeze({
  "p3834-0008": "NVIDIA Jetson AGX Thor (Developer kit)",
});

const DEVFREQ_NAMES = Object.freeze(["gpu-gpc-0", "gpu-nvd-0"]);

/**
 * Convert a Linux devfreq frequency reading (Hz) to whole MHz.
 * Returns null when missing, non-numeric, or <= 0.
 * @param {unknown} raw
 * @returns {number | null}
 */
export function devfreqToMHz(raw) {
  const n = Number(String(raw ?? "").trim());
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n / 1_000_000);
}

/**
 * Convert a Jetson devfreq `load` value to a 0–100 percentage.
 * Many Jetson devfreq drivers emit tenths of a percent (e.g. `345` -> `34.5%`).
 * Returns null when missing or non-numeric.
 * @param {unknown} raw
 * @returns {number | null}
 */
export function devfreqLoadPct(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) return null;
  const pct = n > 100 ? n / 10 : n;
  return Math.round(Math.min(100, pct) * 10) / 10;
}

/**
 * Extract `{ l4tMajor, tegraRelease }` from `/etc/nv_tegra_release` first line.
 * Example: `# R39 (release), REVISION: 2.0, ...` -> `{ l4tMajor: 39, tegraRelease: "R39.2.0" }`.
 * @param {unknown} raw
 * @returns {{ l4tMajor: number | null, tegraRelease: string | null }}
 */
export function parseTegraRelease(raw) {
  const line = String(raw ?? "").split("\n")[0]?.trim() || "";
  if (!line) return { l4tMajor: null, tegraRelease: null };
  const majorMatch = /\bR(\d+)\b/.exec(line);
  const revMatch = /REVISION:\s*([0-9]+(?:\.[0-9]+)*)/i.exec(line);
  const l4tMajor = majorMatch ? Number.parseInt(majorMatch[1], 10) : null;
  const tegraRelease =
    l4tMajor != null ? (revMatch ? `R${l4tMajor}.${revMatch[1]}` : `R${l4tMajor}`) : line.slice(0, 80);
  return { l4tMajor: Number.isInteger(l4tMajor) ? l4tMajor : null, tegraRelease };
}

/**
 * Parse a single optional integer field from a `key=value` token list.
 * @param {string[]} tokens
 * @param {string} key
 * @returns {number | null}
 */
function parseKvNumber(tokens, key) {
  const prefix = `${key}=`;
  const hit = tokens.find((t) => t.startsWith(prefix));
  if (!hit) return null;
  const text = hit.slice(prefix.length).trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/** Round watts to 2 decimal places. */
function roundW(w) {
  return Math.round(w * 100) / 100;
}

/**
 * Build a POSIX-sh probe script safe for bash, zsh, and dash (no bare globs).
 * Outputs nothing on non-Thor hosts (checks `$sys/class/devfreq/gpu-gpc-0`).
 * @param {{ sysRoot?: string, procRoot?: string, etcRoot?: string }} [opts]
 * @returns {string}
 */
export function buildThorProbeScript({
  sysRoot = "/sys",
  procRoot = "/proc",
  etcRoot = "/etc",
} = {}) {
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const gpc = path.posix.join(sysRoot, "class/devfreq/gpu-gpc-0");
  const devfreqBase = path.posix.join(sysRoot, "class/devfreq");
  const i2cBase = path.posix.join(sysRoot, "bus/i2c/devices");
  const modelPath = path.posix.join(procRoot, "device-tree/model");
  const tegraPath = path.posix.join(etcRoot, "nv_tegra_release");

  // Single-line POSIX sh so it rides cleanly inside _getRemoteGpu's SSH round trip.
  // Never exits non-zero (sshExec treats non-zero exit as a hard failure).
  return (
    `if [ -d ${q(gpc)} ]; then ` +
    `printf '@thor 1\\n'; ` +
    `if [ -r ${q(modelPath)} ]; then m=$(tr -d '\\000\\r\\n' < ${q(modelPath)} 2>/dev/null); [ -n "$m" ] && printf 'model %s\\n' "$m"; fi; ` +
    `if [ -r ${q(tegraPath)} ]; then t=$(head -n 1 ${q(tegraPath)} 2>/dev/null | tr -d '\\r'); [ -n "$t" ] && printf 'tegra %s\\n' "$t"; fi; ` +
    `for df_name in gpu-gpc-0 gpu-nvd-0; do ` +
    `df_dir=${q(devfreqBase)}/"$df_name"; ` +
    `[ -d "$df_dir" ] || continue; ` +
    `df_cur=$(cat "$df_dir/cur_freq" 2>/dev/null); df_min=$(cat "$df_dir/min_freq" 2>/dev/null); df_max=$(cat "$df_dir/max_freq" 2>/dev/null); df_load=$(cat "$df_dir/load" 2>/dev/null); ` +
    `printf 'devfreq %s cur=%s min=%s max=%s load=%s\\n' "$df_name" "$df_cur" "$df_min" "$df_max" "$df_load"; ` +
    `done; ` +
    `for dev in $(find ${q(i2cBase)} -mindepth 1 -maxdepth 1 2>/dev/null | sort); do ` +
    `[ -r "$dev/name" ] || continue; ` +
    `drv=$(cat "$dev/name" 2>/dev/null | tr '[:upper:]' '[:lower:]'); ` +
    `case "$drv" in *ina238*|*ina3221*) ;; *) continue ;; esac; ` +
    `for hw in $(find "$dev/hwmon" -mindepth 1 -maxdepth 1 2>/dev/null | sort); do ` +
    `case "$drv" in ` +
    `*ina238*) ` +
    `v=$(cat "$hw/in1_input" 2>/dev/null); c=$(cat "$hw/curr1_input" 2>/dev/null); p=$(cat "$hw/power1_input" 2>/dev/null); ` +
    `[ -n "$p$v$c" ] && printf 'power ina238 VIN volt=%s curr=%s power=%s\\n' "$v" "$c" "$p"; ` +
    `;; ` +
    `*ina3221*) ` +
    `for lf in $(find "$hw" -mindepth 1 -maxdepth 1 -name 'in*_label' 2>/dev/null | sort); do ` +
    `bn=$(basename "$lf"); ch=$(printf '%s' "$bn" | sed 's/^in//; s/_label$//'); ` +
    `[ "$ch" = "7" ] && continue; ` +
    `lbl=$(cat "$lf" 2>/dev/null | tr -d '\\r\\n'); ` +
    `[ -z "$lbl" ] && continue; ` +
    `case "$lbl" in *NC*) continue ;; esac; ` +
    `v=$(cat "$hw/in\${ch}_input" 2>/dev/null); c=$(cat "$hw/curr\${ch}_input" 2>/dev/null); mx=$(cat "$hw/curr\${ch}_max" 2>/dev/null); cr=$(cat "$hw/curr\${ch}_crit" 2>/dev/null); ` +
    `[ -n "$v$c" ] && printf 'power ina3221 %s volt=%s curr=%s max=%s crit=%s\\n' "$lbl" "$v" "$c" "$mx" "$cr"; ` +
    `done; ` +
    `;; ` +
    `esac; ` +
    `done; ` +
    `done; ` +
    `fi; true`
  );
}

/**
 * Pick total system power, GPU rail power, and CPU rail power from parsed rails.
 * `VIN` (carrier-board INA238) replaces module sub-rails rather than summing.
 * @param {Array<{ chip: string, name: string, powerW: number | null }>} rails
 */
export function summarizeThorRails(rails) {
  let totalPowerW = null;
  let totalPowerSource = null;
  for (const preferred of THOR_TOTAL_RAIL_PRIORITY) {
    const match = rails.find((r) => r.name.toUpperCase() === preferred && r.powerW != null);
    if (match) {
      totalPowerW = match.powerW;
      totalPowerSource = match.name;
      break;
    }
  }

  const pickRail = (exactNames, fallbackRe) => {
    for (const exact of exactNames) {
      const m = rails.find((r) => r.name.toUpperCase() === exact && r.powerW != null);
      if (m) return m.powerW;
    }
    const fb = rails.find(
      (r) =>
        r.powerW != null &&
        !THOR_TOTAL_RAIL_PRIORITY.includes(r.name.toUpperCase()) &&
        fallbackRe.test(r.name)
    );
    return fb ? fb.powerW : null;
  };

  const gpuPowerW = pickRail(["VDD_GPU", "VDD_GPU_SOC"], /GPU/i);
  const cpuPowerW = pickRail(["VDD_CPU", "VDD_CPU_CV"], /CPU/i);

  return { totalPowerW, totalPowerSource, gpuPowerW, cpuPowerW };
}

/**
 * Parse output from `buildThorProbeScript()`.
 * Returns null when the host is not a Jetson Thor (no `@thor 1` marker).
 * @param {unknown} raw
 */
export function parseThorProbe(raw) {
  const text = String(raw ?? "");
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.some((l) => l === "@thor 1")) return null;

  let model = null;
  let tegraRaw = null;
  let gpc = null;
  let nvd = null;
  const rails = [];

  for (const line of lines) {
    if (line.startsWith("model ")) {
      model = line.slice(6).trim() || null;
      continue;
    }
    if (line.startsWith("tegra ")) {
      tegraRaw = line.slice(6).trim() || null;
      continue;
    }
    if (line.startsWith("devfreq ")) {
      const parts = line.split(/\s+/);
      const name = parts[1];
      const kv = parts.slice(2);
      const block = {
        curMHz: devfreqToMHz(parseKvNumber(kv, "cur")),
        minMHz: devfreqToMHz(parseKvNumber(kv, "min")),
        maxMHz: devfreqToMHz(parseKvNumber(kv, "max")),
        loadPct: devfreqLoadPct(kv.find((t) => t.startsWith("load="))?.slice(5)),
      };
      if (name === "gpu-gpc-0") gpc = block;
      else if (name === "gpu-nvd-0") nvd = block;
      continue;
    }
    if (line.startsWith("power ")) {
      const parts = line.split(/\s+/);
      const chip = parts[1];
      const name = parts[2];
      if (!name || (chip !== "ina238" && chip !== "ina3221")) continue;
      if (chip === "ina3221" && /NC/i.test(name)) continue;
      const kv = parts.slice(3);
      const voltMv = parseKvNumber(kv, "volt");
      const currMa = parseKvNumber(kv, "curr");
      const powerUw = chip === "ina238" ? parseKvNumber(kv, "power") : null;
      const warnMa = chip === "ina3221" ? parseKvNumber(kv, "max") : null;
      const critMa = chip === "ina3221" ? parseKvNumber(kv, "crit") : null;
      let powerW = null;
      if (powerUw != null && powerUw >= 0) {
        powerW = roundW(powerUw / 1_000_000);
      } else if (voltMv != null && currMa != null && voltMv >= 0 && currMa >= 0) {
        powerW = roundW((voltMv * currMa) / 1_000_000);
      }
      rails.push({ chip, name, voltMv, currMa, powerW, warnMa, critMa });
    }
  }

  const { l4tMajor, tegraRelease } = parseTegraRelease(tegraRaw);
  const { totalPowerW, totalPowerSource, gpuPowerW, cpuPowerW } = summarizeThorRails(rails);

  return {
    isThor: true,
    model,
    tegraRelease,
    l4tMajor,
    gpc,
    nvd,
    rails,
    totalPowerW,
    totalPowerSource,
    gpuPowerW,
    cpuPowerW,
  };
}

function readTrimmed(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").replace(/\0/g, "").trim();
  } catch {
    return "";
  }
}

/**
 * Read Jetson Thor telemetry directly from local sysfs/proc/etc (no shell spawn).
 * Returns null immediately when `gpu-gpc-0` does not exist.
 * @param {{ sysRoot?: string, procRoot?: string, etcRoot?: string }} [opts]
 */
export function readLocalThorProbe({
  sysRoot = "/sys",
  procRoot = "/proc",
  etcRoot = "/etc",
} = {}) {
  const gpcPath = path.join(sysRoot, "class/devfreq/gpu-gpc-0");
  if (!fs.existsSync(gpcPath)) return null;

  const lines = ["@thor 1"];
  const model = readTrimmed(path.join(procRoot, "device-tree/model"));
  if (model) lines.push(`model ${model}`);

  const tegra = readTrimmed(path.join(etcRoot, "nv_tegra_release")).split("\n")[0]?.trim();
  if (tegra) lines.push(`tegra ${tegra}`);

  for (const name of DEVFREQ_NAMES) {
    const dir = path.join(sysRoot, "class/devfreq", name);
    if (!fs.existsSync(dir)) continue;
    const cur = readTrimmed(path.join(dir, "cur_freq"));
    const min = readTrimmed(path.join(dir, "min_freq"));
    const max = readTrimmed(path.join(dir, "max_freq"));
    const load = readTrimmed(path.join(dir, "load"));
    lines.push(`devfreq ${name} cur=${cur} min=${min} max=${max} load=${load}`);
  }

  const i2cDir = path.join(sysRoot, "bus/i2c/devices");
  try {
    if (fs.existsSync(i2cDir)) {
      const entries = fs.readdirSync(i2cDir).sort();
      for (const entry of entries) {
        const dev = path.join(i2cDir, entry);
        const drv = readTrimmed(path.join(dev, "name")).toLowerCase();
        if (!drv.includes("ina238") && !drv.includes("ina3221")) continue;
        const hwmonParent = path.join(dev, "hwmon");
        if (!fs.existsSync(hwmonParent)) continue;
        const hwmons = fs.readdirSync(hwmonParent).sort();
        for (const hwName of hwmons) {
          const hw = path.join(hwmonParent, hwName);
          if (drv.includes("ina238")) {
            const v = readTrimmed(path.join(hw, "in1_input"));
            const c = readTrimmed(path.join(hw, "curr1_input"));
            const p = readTrimmed(path.join(hw, "power1_input"));
            if (v || c || p) lines.push(`power ina238 VIN volt=${v} curr=${c} power=${p}`);
          } else {
            const files = fs.readdirSync(hw).filter((f) => /^in\d+_label$/.test(f)).sort();
            for (const lf of files) {
              const ch = lf.replace(/^in/, "").replace(/_label$/, "");
              if (ch === "7") continue;
              const lbl = readTrimmed(path.join(hw, lf));
              if (!lbl || /NC/i.test(lbl)) continue;
              const v = readTrimmed(path.join(hw, `in${ch}_input`));
              const c = readTrimmed(path.join(hw, `curr${ch}_input`));
              const mx = readTrimmed(path.join(hw, `curr${ch}_max`));
              const cr = readTrimmed(path.join(hw, `curr${ch}_crit`));
              if (v || c) lines.push(`power ina3221 ${lbl} volt=${v} curr=${c} max=${mx} crit=${cr}`);
            }
          }
        }
      }
    }
  } catch {
    /* keep devfreq/model readings even if i2c hwmon is unreadable */
  }

  return parseThorProbe(lines.join("\n"));
}

/**
 * Parse a `tegrastats` line for Jetson Thor (and JetPack 7 Orin array forms).
 * Handles:
 * - `GR3D_FREQ @[1000,1000,1000]` (Thor: per-GPC clocks, no utilization)
 * - `GR3D_FREQ 12%@[1300,1300]` (JetPack 7 Orin: utilization + per-GPC clocks)
 * - `RAM X/YMB`
 * - `VIN 28500mW/28500mW` / `VDD_GPU_SOC 5139mW/5139mW`
 * - `cpu@52.968C` / `gpu@47.625C`
 * @param {unknown} raw
 */
export function parseTegrastatsThorLine(raw) {
  const line = String(raw ?? "").trim();
  if (!line) return null;

  const ramMatch = /\bRAM\s+(\d+)\/(\d+)MB\b/.exec(line);
  const ram = ramMatch
    ? { usedMB: Number.parseInt(ramMatch[1], 10), totalMB: Number.parseInt(ramMatch[2], 10) }
    : null;

  // Match array form first so plain regex never half-matches `0%@[...]`.
  const gr3dArr = /\bGR3D_FREQ\s+(?:(\d+)%)?@\[([0-9,\s]+)\]/.exec(line);
  let gr3d = null;
  if (gr3dArr) {
    const freqs = gr3dArr[2]
      .split(",")
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0);
    gr3d = {
      usagePct: gr3dArr[1] != null ? Number.parseInt(gr3dArr[1], 10) : null,
      gpcMHz: freqs,
      freqMHz: freqs.length ? freqs[0] : null,
    };
  } else {
    const gr3dPlain = /\bGR3D_FREQ\s+(\d+)%@(\d+)\b/.exec(line);
    if (gr3dPlain) {
      const f = Number.parseInt(gr3dPlain[2], 10);
      gr3d = {
        usagePct: Number.parseInt(gr3dPlain[1], 10),
        gpcMHz: [f],
        freqMHz: f,
      };
    }
  }

  const rails = {};
  for (const m of line.matchAll(/\b([A-Z][A-Z0-9_]*)\s+([0-9.]+)(m?)W\/([0-9.]+)(m?)W/g)) {
    const name = m[1];
    const scale = m[3] === "m" ? 1 / 1000 : 1;
    rails[name] = roundW(Number(m[2]) * scale);
  }

  const tempsC = {};
  for (const m of line.matchAll(/\b([A-Za-z][A-Za-z0-9_-]*)@(-?[0-9.]+)C\b/g)) {
    tempsC[m[1]] = Number(m[2]);
  }

  return { ram, gr3d, rails, tempsC };
}

/**
 * Enrich a collected GPU snapshot with Jetson Thor sysfs/hwmon readings.
 * Returns `result` untouched when `thor` is null or not Thor.
 *
 * Rules:
 * - Never overwrite a measured `nvidia-smi` value with a missing Thor value.
 * - Replace the hardcoded GB10 120 W `power.limit` fallback with unavailable
 *   (`0`, `metricAvailability.powerLimit: false`) when `nvidia-smi` did not
 *   report a real numeric limit (`rawPowerLimitMeasured === false`).
 * - Replace the hardcoded `+20 W` CX7 `systemDraw` estimate with the measured
 *   carrier-board INA238 `VIN` rail when available.
 * - Attach `jetson` metadata containing raw Thor devfreq and rail readings.
 *
 * @param {object} result
 * @param {ReturnType<typeof parseThorProbe>} thor
 * @param {{ rawPowerLimitMeasured?: boolean }} [opts]
 */
export function mergeThorIntoGpu(result, thor, { rawPowerLimitMeasured = false } = {}) {
  if (!result || !thor?.isThor) return result;

  const availability = { ...(result.metricAvailability ?? {}) };
  const power = { ...(result.power ?? { draw: 0, limit: 0, systemDraw: 0 }) };
  const gpus = Array.isArray(result.gpus) ? result.gpus.map((g) => ({ ...g })) : [];
  const primary = gpus[0] ?? null;
  const primaryAvail = primary ? { ...(primary.metricAvailability ?? {}) } : null;

  let usage = result.usage;
  // Clear GB10's hardcoded 120 W default when nvidia-smi reported [N/A] on Thor.
  if (!rawPowerLimitMeasured && availability.powerLimit !== false && (primary?.vendor ?? "nvidia") === "nvidia") {
    power.limit = 0;
    availability.powerLimit = false;
    if (primary && primaryAvail) {
      primary.powerLimit = 0;
      primary.power = { ...(primary.power ?? {}), limit: 0 };
      primaryAvail.powerLimit = false;
    }
  }

  const hadNvidiaPowerDraw = availability.powerDraw !== false;

  // Fill GPU power draw from INA3221 rail when nvidia-smi returned [N/A].
  if (!hadNvidiaPowerDraw && thor.gpuPowerW != null) {
    power.draw = thor.gpuPowerW;
    availability.powerDraw = true;
    if (primary && primaryAvail) {
      primary.powerDraw = thor.gpuPowerW;
      primary.power = { ...(primary.power ?? {}), draw: thor.gpuPowerW };
      primaryAvail.powerDraw = true;
    }
  }

  // Prefer measured carrier-board VIN (or POM_5V_IN / VDD_IN) over GB10's +20 W CX7 guess.
  if (thor.totalPowerW != null) {
    power.systemDraw = Math.round(thor.totalPowerW * 10) / 10;
    power.systemDrawSource = thor.totalPowerSource;
  } else if (!hadNvidiaPowerDraw) {
    // No measured system-input rail and no nvidia-smi GPU draw: avoid fake +20 W CX7 estimate.
    power.systemDraw = 0;
    power.systemDrawSource = null;
  }

  // Fill GPU utilization from devfreq load when nvidia-smi omitted it.
  if (availability.usage === false && thor.gpc?.loadPct != null) {
    usage = thor.gpc.loadPct;
    availability.usage = true;
    if (primary && primaryAvail) {
      primary.usage = thor.gpc.loadPct;
      primaryAvail.usage = true;
    }
  }

  // Fill missing SM clocks from Thor's gpu-gpc-0 devfreq node on both primary GPU and top-level aggregate.
  let topThrottle = result.throttle;
  if (thor.gpc) {
    if (topThrottle && typeof topThrottle === "object") {
      const next = { ...topThrottle };
      if (next.smClockMHz == null && thor.gpc.curMHz != null) next.smClockMHz = thor.gpc.curMHz;
      if (next.smClockMaxMHz == null && thor.gpc.maxMHz != null) next.smClockMaxMHz = thor.gpc.maxMHz;
      topThrottle = next;
    }
    if (primary) {
      const throttle = { ...(primary.throttle ?? {}) };
      if (throttle.smClockMHz == null && thor.gpc.curMHz != null) throttle.smClockMHz = thor.gpc.curMHz;
      if (throttle.smClockMaxMHz == null && thor.gpc.maxMHz != null) throttle.smClockMaxMHz = thor.gpc.maxMHz;
      primary.throttle = throttle;
    }
  }

  if (primary && primaryAvail) {
    primary.metricAvailability = primaryAvail;
    gpus[0] = primary;
  }

  return {
    ...result,
    usage,
    power,
    throttle: topThrottle,
    gpus,
    metricAvailability: availability,
    jetson: thor,
  };
}

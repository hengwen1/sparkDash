import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  buildThorProbeScript,
  devfreqLoadPct,
  devfreqToMHz,
  mergeThorIntoGpu,
  parseTegrastatsThorLine,
  parseTegraRelease,
  parseThorProbe,
  readLocalThorProbe,
} from "../jetsonThor.js";
import { SystemCollector, splitRemoteGpuSections } from "../SystemCollector.js";

const THOR_PROBE_SAMPLE = [
  "@thor 1",
  "model NVIDIA Jetson AGX Thor Developer Kit",
  "tegra # R39 (release), REVISION: 2.0, GCID: 123456, BOARD: generic, EABI: aarch64",
  "devfreq gpu-gpc-0 cur=1574000000 min=306000000 max=1980000000 load=345",
  "devfreq gpu-nvd-0 cur=816000000 min=115000000 max=1150000000 load=12",
  "power ina238 VIN volt=19800 curr=2500 power=49500000",
  "power ina3221 VDD_GPU volt=850 curr=18000 max=30000 crit=40000",
  "power ina3221 VDD_CPU volt=900 curr=6000 max=15000 crit=20000",
  "power ina3221 VDD_SYS_SOC volt=820 curr=7000",
  "power ina3221 NC volt=0 curr=0",
].join("\n");

const NVIDIA_THOR_NA_LINE =
  "51, [N/A], [N/A], [N/A], [N/A], [N/A], Not Active, Not Active, Not Active, Not Active, 0, NVIDIA Thor, GPU-00000000-0000-0000-0000-000000000009, [N/A], [N/A], [N/A], [N/A], [N/A]";
const MEMINFO_128 = "MemTotal:       128790528 kB\nMemAvailable:   110000000 kB";

function remoteCollector(kind = "spark") {
  const c = new SystemCollector({ id: "thor-test", kind, host: "10.0.0.5", lanIp: "10.0.0.5" });
  c._nvErrNoMemory = async () => 0;
  c._kernelErrors = async () => null;
  return c;
}

function makeFakeThorFs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-thor-fs-"));
  const write = (rel, content) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };
  write("proc/device-tree/model", "NVIDIA Jetson AGX Thor Developer Kit\0");
  write("etc/nv_tegra_release", "# R39 (release), REVISION: 2.0, BOARD: generic\n");
  write("sys/class/devfreq/gpu-gpc-0/cur_freq", "1574000000\n");
  write("sys/class/devfreq/gpu-gpc-0/min_freq", "306000000\n");
  write("sys/class/devfreq/gpu-gpc-0/max_freq", "1980000000\n");
  write("sys/class/devfreq/gpu-gpc-0/load", "510\n");
  write("sys/class/devfreq/gpu-nvd-0/cur_freq", "816000000\n");
  write("sys/class/devfreq/gpu-nvd-0/min_freq", "115000000\n");
  write("sys/class/devfreq/gpu-nvd-0/max_freq", "1150000000\n");
  write("sys/class/devfreq/gpu-nvd-0/load", "0\n");

  // Carrier-board INA238 (system input VIN in uW)
  write("sys/bus/i2c/devices/1-0040/name", "ina238\n");
  write("sys/bus/i2c/devices/1-0040/hwmon/hwmon3/in1_input", "19800\n");
  write("sys/bus/i2c/devices/1-0040/hwmon/hwmon3/curr1_input", "2000\n");
  write("sys/bus/i2c/devices/1-0040/hwmon/hwmon3/power1_input", "39600000\n");

  // Module INA3221 (sub-rails in mV / mA; skip NC and ch7)
  write("sys/bus/i2c/devices/1-0041/name", "ina3221\n");
  write("sys/bus/i2c/devices/1-0041/hwmon/hwmon4/in1_label", "VDD_GPU\n");
  write("sys/bus/i2c/devices/1-0041/hwmon/hwmon4/in1_input", "850\n");
  write("sys/bus/i2c/devices/1-0041/hwmon/hwmon4/curr1_input", "12000\n");
  write("sys/bus/i2c/devices/1-0041/hwmon/hwmon4/curr1_max", "30000\n");
  write("sys/bus/i2c/devices/1-0041/hwmon/hwmon4/curr1_crit", "40000\n");
  write("sys/bus/i2c/devices/1-0041/hwmon/hwmon4/in2_label", "VDD_CPU\n");
  write("sys/bus/i2c/devices/1-0041/hwmon/hwmon4/in2_input", "900\n");
  write("sys/bus/i2c/devices/1-0041/hwmon/hwmon4/curr2_input", "5000\n");
  write("sys/bus/i2c/devices/1-0041/hwmon/hwmon4/in3_label", "NC\n");
  write("sys/bus/i2c/devices/1-0041/hwmon/hwmon4/in3_input", "0\n");
  write("sys/bus/i2c/devices/1-0041/hwmon/hwmon4/curr3_input", "0\n");
  write("sys/bus/i2c/devices/1-0041/hwmon/hwmon4/in7_label", "SUM_OF_SHUNTS\n");
  write("sys/bus/i2c/devices/1-0041/hwmon/hwmon4/in7_input", "9999\n");
  write("sys/bus/i2c/devices/1-0041/hwmon/hwmon4/curr7_input", "9999\n");

  // Unrelated UCSI / i2c device must be ignored
  write("sys/bus/i2c/devices/1-0050/name", "ucsi-source-psy\n");
  write("sys/bus/i2c/devices/1-0050/hwmon/hwmon5/power1_input", "140000000\n");

  return root;
}

test("devfreqToMHz and devfreqLoadPct handle Hz, tenths-of-percent, and invalid inputs", () => {
  assert.equal(devfreqToMHz("1574000000"), 1574);
  assert.equal(devfreqToMHz(0), null);
  assert.equal(devfreqToMHz(""), null);
  assert.equal(devfreqLoadPct("345"), 34.5);
  assert.equal(devfreqLoadPct("42"), 42);
  assert.equal(devfreqLoadPct("0"), 0);
  assert.equal(devfreqLoadPct("1200"), 100);
  assert.equal(devfreqLoadPct(""), null);
});

test("parseTegraRelease extracts L4T major and revision", () => {
  assert.deepEqual(
    parseTegraRelease("# R39 (release), REVISION: 2.0, GCID: 123"),
    { l4tMajor: 39, tegraRelease: "R39.2.0" }
  );
  assert.deepEqual(parseTegraRelease("# R38 (release)"), { l4tMajor: 38, tegraRelease: "R38" });
  assert.deepEqual(parseTegraRelease(""), { l4tMajor: null, tegraRelease: null });
});

test("parseThorProbe returns null on non-Thor output and parses Thor rails/devfreq cleanly", () => {
  assert.equal(parseThorProbe(""), null);
  assert.equal(parseThorProbe("model Something Else\n"), null);

  const thor = parseThorProbe(THOR_PROBE_SAMPLE);
  assert.ok(thor);
  assert.equal(thor.isThor, true);
  assert.equal(thor.model, "NVIDIA Jetson AGX Thor Developer Kit");
  assert.equal(thor.l4tMajor, 39);
  assert.equal(thor.tegraRelease, "R39.2.0");
  assert.deepEqual(thor.gpc, { curMHz: 1574, minMHz: 306, maxMHz: 1980, loadPct: 34.5 });
  assert.deepEqual(thor.nvd, { curMHz: 816, minMHz: 115, maxMHz: 1150, loadPct: 12 });

  // NC rail skipped; INA238 VIN replaces module rails instead of summing them.
  assert.equal(thor.rails.some((r) => r.name === "NC"), false);
  assert.equal(thor.totalPowerW, 49.5);
  assert.equal(thor.totalPowerSource, "VIN");
  assert.equal(thor.gpuPowerW, 15.3);
  assert.equal(thor.cpuPowerW, 5.4);
});

test("buildThorProbeScript executes under POSIX sh and readLocalThorProbe matches it", () => {
  const root = makeFakeThorFs();
  try {
    const script = buildThorProbeScript({
      sysRoot: path.join(root, "sys"),
      procRoot: path.join(root, "proc"),
      etcRoot: path.join(root, "etc"),
    });
    const proc = spawnSync("sh", ["-c", script], { encoding: "utf8" });
    assert.equal(proc.status, 0);

    const fromShell = parseThorProbe(proc.stdout);
    const fromLocal = readLocalThorProbe({
      sysRoot: path.join(root, "sys"),
      procRoot: path.join(root, "proc"),
      etcRoot: path.join(root, "etc"),
    });

    assert.deepEqual(fromShell, fromLocal);
    assert.equal(fromLocal.totalPowerW, 39.6);
    assert.equal(fromLocal.totalPowerSource, "VIN");
    assert.equal(fromLocal.gpuPowerW, 10.2);
    assert.equal(fromLocal.cpuPowerW, 4.5);
    assert.equal(fromLocal.gpc.loadPct, 51);
    assert.equal(fromLocal.rails.some((r) => r.name === "NC" || r.name === "SUM_OF_SHUNTS"), false);
    assert.equal(fromLocal.rails.some((r) => /ucsi/i.test(r.name)), false);

    // Removing gpu-gpc-0 makes the host non-Thor (returns null / empty output).
    fs.rmSync(path.join(root, "sys/class/devfreq/gpu-gpc-0"), { recursive: true, force: true });
    assert.equal(
      readLocalThorProbe({
        sysRoot: path.join(root, "sys"),
        procRoot: path.join(root, "proc"),
        etcRoot: path.join(root, "etc"),
      }),
      null
    );
    const nonThorProc = spawnSync("sh", ["-c", script], { encoding: "utf8" });
    assert.equal(nonThorProc.status, 0);
    assert.equal(nonThorProc.stdout.trim(), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("parseTegrastatsThorLine handles Thor clock-only array and JetPack 7 Orin array forms", () => {
  const thorLine =
    "RAM 4722/125772MB (lfb 1x512kB) EMC_FREQ 2%@1866 GR3D_FREQ @[1574,1574,1574] VIN 48500mW/48500mW VDD_GPU_SOC 11200mW/11200mW cpu@52.5C gpu@48.0C";
  const thor = parseTegrastatsThorLine(thorLine);
  assert.deepEqual(thor.ram, { usedMB: 4722, totalMB: 125772 });
  assert.deepEqual(thor.gr3d, { usagePct: null, gpcMHz: [1574, 1574, 1574], freqMHz: 1574 });
  assert.equal(thor.rails.VIN, 48.5);
  assert.equal(thor.rails.VDD_GPU_SOC, 11.2);
  assert.equal(thor.tempsC.cpu, 52.5);
  assert.equal(thor.tempsC.gpu, 48);

  const orinJp7 =
    "RAM 20642/62817MB (lfb 1x2MB) GR3D_FREQ 12%@[1300,1300] VDD_GPU_SOC 5139mW/5139mW/5139mW";
  const orin = parseTegrastatsThorLine(orinJp7);
  assert.deepEqual(orin.gr3d, { usagePct: 12, gpcMHz: [1300, 1300], freqMHz: 1300 });
  assert.equal(orin.rails.VDD_GPU_SOC, 5.14);

  const zero = parseTegrastatsThorLine("GR3D_FREQ 0%@[1300,1300]");
  assert.deepEqual(zero.gr3d, { usagePct: 0, gpcMHz: [1300, 1300], freqMHz: 1300 });
});

test("mergeThorIntoGpu preserves measured nvidia-smi values and fills only missing ones", () => {
  const thor = parseThorProbe(THOR_PROBE_SAMPLE);
  const measured = {
    temperature: 55,
    usage: 88,
    power: { draw: 72.5, limit: 130, systemDraw: 92.5 },
    gpus: [
      {
        vendor: "nvidia",
        usage: 88,
        powerDraw: 72.5,
        powerLimit: 130,
        power: { draw: 72.5, limit: 130 },
        throttle: { smClockMHz: 1900, smClockMaxMHz: 1980 },
        metricAvailability: { temperature: true, usage: true, powerDraw: true, powerLimit: true },
      },
    ],
    metricAvailability: { temperature: true, usage: true, powerDraw: true, powerLimit: true },
  };
  const merged = mergeThorIntoGpu(measured, thor, { rawPowerLimitMeasured: true });
  assert.equal(merged.usage, 88);
  assert.equal(merged.power.draw, 72.5);
  assert.equal(merged.power.limit, 130);
  assert.equal(merged.power.systemDraw, 49.5);
  assert.equal(merged.power.systemDrawSource, "VIN");
  assert.equal(merged.gpus[0].throttle.smClockMHz, 1900);
  assert.equal(merged.jetson.isThor, true);
});

test("mergeThorIntoGpu clears fake 20 W CX7 estimate when neither nvidia-smi nor rails measure power", () => {
  const thorNoRails = parseThorProbe("@thor 1\ndevfreq gpu-gpc-0 cur=1000000000 min=300000000 max=1980000000 load=\n");
  const missing = {
    temperature: 50,
    usage: 0,
    power: { draw: 0, limit: 120, systemDraw: 20 },
    throttle: { smClockMHz: null, smClockMaxMHz: null },
    gpus: [
      {
        vendor: "nvidia",
        usage: 0,
        powerDraw: 0,
        powerLimit: 120,
        power: { draw: 0, limit: 120 },
        throttle: { smClockMHz: null, smClockMaxMHz: null },
        metricAvailability: { temperature: true, usage: false, powerDraw: false, powerLimit: true },
      },
    ],
    metricAvailability: { temperature: true, usage: false, powerDraw: false, powerLimit: true },
  };
  const merged = mergeThorIntoGpu(missing, thorNoRails, { rawPowerLimitMeasured: false });
  assert.equal(merged.power.limit, 0);
  assert.equal(merged.metricAvailability.powerLimit, false);
  assert.equal(merged.power.draw, 0);
  assert.equal(merged.metricAvailability.powerDraw, false);
  assert.equal(merged.power.systemDraw, 0);
  assert.equal(merged.power.systemDrawSource, null);
  assert.equal(merged.throttle.smClockMHz, 1000);
  assert.equal(merged.throttle.smClockMaxMHz, 1980);
  assert.equal(merged.gpus[0].throttle.smClockMHz, 1000);
  assert.equal(merged.gpus[0].throttle.smClockMaxMHz, 1980);
});

test("SystemCollector._getRemoteGpu integrates THOR section in one SSH round trip", async () => {
  const sections = splitRemoteGpuSections(`__NVIDIA__\n${NVIDIA_THOR_NA_LINE}\n__THOR__\n${THOR_PROBE_SAMPLE}\n__MEMINFO__\n${MEMINFO_128}`);
  assert.ok(sections.THOR.includes("@thor 1"));

  let calls = 0;
  let cmdSeen = "";
  const result = await remoteCollector("spark")._getRemoteGpu(async (_spark, cmd) => {
    calls += 1;
    cmdSeen = cmd;
    return [
      "__NVIDIA__",
      NVIDIA_THOR_NA_LINE,
      "__NVIDIA_VRAM__",
      "[N/A], [N/A]",
      "__NVIDIA_APPS__",
      "4242, vllm, 24576, GPU-00000000-0000-0000-0000-000000000009",
      "__THOR__",
      THOR_PROBE_SAMPLE,
      "__MEMINFO__",
      MEMINFO_128,
    ].join("\n");
  });

  assert.equal(calls, 1);
  assert.match(cmdSeen, /__THOR__/);
  assert.equal(result.temperature, 51);
  assert.equal(result.usage, 34.5);
  assert.equal(result.metricAvailability.usage, true);
  assert.equal(result.power.draw, 15.3);
  assert.equal(result.metricAvailability.powerDraw, true);
  assert.equal(result.power.limit, 0);
  assert.equal(result.metricAvailability.powerLimit, false);
  assert.equal(result.power.systemDraw, 49.5);
  assert.equal(result.power.systemDrawSource, "VIN");
  assert.equal(result.throttle.smClockMHz, 1574);
  assert.equal(result.throttle.smClockMaxMHz, 1980);
  assert.equal(result.gpus[0].throttle.smClockMHz, 1574);
  assert.equal(result.gpus[0].throttle.smClockMaxMHz, 1980);
  assert.equal(result.vram.used, 24576);
  assert.equal(result.vram.total, Math.round(128790528 / 1024));
  assert.equal(result.vram.available, Math.round(110000000 / 1024));
  assert.equal(result.jetson.cpuPowerW, 5.4);
});

test("SystemCollector.detectHardware reports Jetson Thor model and L4T release", async () => {
  const collector = remoteCollector("host");
  collector._sshExec = async () =>
    [
      "NVIDIA Thor, 580.95.01",
      "---",
      "model name\t: ARM Neoverse-V3AE",
      "---",
      "14",
      "---",
      "MemTotal:       128790528 kB",
      "---",
      THOR_PROBE_SAMPLE,
    ].join("\n");

  const hw = await collector.detectHardware();
  assert.equal(hw.device, "NVIDIA Jetson AGX Thor Developer Kit");
  assert.equal(hw.osVersion, "L4T R39.2.0");
  assert.equal(hw.gpuChip, "NVIDIA Thor");
  assert.equal(hw.cudaDriver, "580.95.01");
  assert.equal(hw.cpuCores, 14);
  assert.equal(hw.totalMemoryGB, 123);
});

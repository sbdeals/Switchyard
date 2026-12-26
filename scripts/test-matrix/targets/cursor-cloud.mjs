import { ensure, runTarget } from "../lib.mjs";
import { dashboardSmoke, dockerPlan } from "./docker.mjs";

const overlay = {
  async preflight({ preflight, step, command }, directory) {
    await preflight("Swarm manager", "Run inside a disposable nested VM with an active Swarm manager. For a fresh dedicated VM, run docker swarm init.", async () => {
      const swarm = JSON.parse(await command("docker", ["info", "--format", "{{json .Swarm}}"]));
      ensure(swarm.LocalNodeState === "active" && swarm.ControlAvailable === true, "An active manager is required.");
    });
    await step("Dokploy doctor", "Run bash scripts/doctor.sh and resolve failed prerequisites.", async () => {
      const output = await command("bash", ["scripts/doctor.sh"], { cwd: directory });
      ensure(!output.includes("FAIL"), "Doctor reported a failed prerequisite.");
      return output.includes("dokploy service deployed") ? "Dokploy deployed" : "Dokploy optional, prerequisites checked";
    });
  },
  async create({ step, command }, network, flags) {
    await step("Attachable Swarm overlay", "Check Swarm manager permissions and kernel VXLAN support.", async () => {
      await command("docker", ["network", "create", "--driver", "overlay", "--attachable", ...flags, network],
        { signal: undefined });
      return network;
    });
  },
  async verify({ step, command }, { network, name, image, flags, runId }) {
    await step("Container DNS and HTTP over overlay", "Check Docker DNS and overlay connectivity inside the nested VM.", async () => {
      // Standalone peers on the attachable overlay use DNS directly, without IPVS.
      const probe = `
        for (let n = 0; n < 15; n++) {
          try {
            const res = await fetch("http://${name}:3001/api/health", { redirect: "manual", signal: AbortSignal.timeout(2000) });
            const health = await res.json();
            if (res.status === 200 && health.ok === true && health.version === "${runId}") process.exit(0);
          } catch {}
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        process.exit(1);`;
      await command("docker", [
        "run", "--rm", "--pull=never", "--name", `${name}-peer`, ...flags, "--network", network, image,
        "node", "--input-type=module", "-e", probe,
      ]);
    });
  },
};

export function cursorCloud(options, deps = {}) {
  const plan = [
    "Check Linux, /dev/kvm, vxlan, overlay, ip_vs, Docker Swarm manager and Dokploy doctor",
    "Create an attachable overlay, verify peer DNS/HTTP and remove the network",
    ...dockerPlan({ ...options, runId: options.runId + "-cursor", keepArtifacts: false }),
  ];
  return runTarget("cursor-cloud", options, deps, plan, async ctx => {
    await ctx.preflight("Linux host", "Run this target in a Linux Cursor Cloud nested VM.", () => {
      ensure((deps.platform ?? process.platform) === "linux", "Linux is required.");
    });
    await ctx.preflight("/dev/kvm", "Enable nested virtualization and grant the agent read/write access to /dev/kvm.", async () => {
      for (const flag of ["-c", "-r", "-w"]) await ctx.command("test", [flag, "/dev/kvm"]);
    });
    await ctx.step("Kernel modules", "Check /sys/module inside the nested VM.", async () => {
      const modules = [];
      for (const mod of ["vxlan", "overlay", "ip_vs"]) {
        const loaded = await ctx.run("test", ["-d", `/sys/module/${mod}`], { signal: ctx.signal });
        modules.push(`${mod} ${loaded.code === 0 ? "present" : "not loaded"}`);
      }
      return modules.join(", ") + ". The overlay probe tests actual routing without IPVS.";
    });
    await dashboardSmoke(ctx, options, deps, overlay);
  });
}

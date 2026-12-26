import { runTarget } from "../lib.mjs";
import { dashboardSmoke, dockerPlan } from "./docker.mjs";

export function windowsDocker(options, deps = {}) {
  return runTarget("windows-docker", options, deps, dockerPlan(options),
    ctx => dashboardSmoke(ctx, options, deps));
}

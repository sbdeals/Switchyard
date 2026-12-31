// Local, opt-in setup for the paired PostgREST and inference drill. A new
// pairing always gets a separate directory and must be enrolled afresh.
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { ensure, isId, makeSecret, read, save } from "../cluster/core.mjs";

export function profileFor({pair,windows,connectTo,mirrors,withApps=true,preferred="remote"}) {
  ensure(isId(pair?.epoch)&&isId(pair.device.id)&&["local","remote"].includes(preferred));
  const apps=withApps?["windows","mac"].map((origin,index)=>({
    id:"postgres-"+origin,label:"PostgREST · "+(index?"Mac":"Windows"),
    port:49630+index, backendPort:49624+index, health:"/entries?limit=0",
    writerPort:(windows===(origin==="windows")?49624:49626)+index,writerHealth:"/rpc/writer_ready",
    preferred:windows===(origin==="windows")?"local":"remote",
    synchronous:true, token:makeSecret(),
  })):[];
  return {epoch:pair.epoch,peer:pair.device.id,apps,
    ...(windows&&withApps&&mirrors?{postgresMirrors:connectTo}:{}),
    inference:{model:"switchyard-small",port:49632,managed:true,preferred,token:makeSecret()}};
}

if (import.meta.main) {
  const windows=process.platform==="win32";
  ensure(process.platform==="darwin"||windows);
  const parent=join(windows?process.env.LOCALAPPDATA:join(homedir(),"Library","Application Support"),"Switchyard","Cluster");
  const {pair,paused}=read(join(parent,"pair.json"),{});
  ensure(pair && !paused && isId(pair.epoch),"Pair and resume sharing first.");
  const {connectTo}=read(join(parent,"device.json"),{});
  const [mode,match,...extra]=process.argv.slice(2);
  ensure(["model","trial","external-tunnels","upgrade-trial"].includes(mode)&&match===pair.device.name&&!extra.length,
    "Specify model, trial or external-tunnels and the exact paired computer name.");
  ensure(read(join(parent,"model-host.json"),{})?.model==="switchyard-small","Install the matching local model first.");
  const config=profileFor({pair,windows,connectTo,withApps:mode!=="model",mirrors:mode==="trial"});
  const dest=join(parent,"pairs",pair.epoch,"workloads.json");
  if (mode==="upgrade-trial") {
    const old=read(dest,null);
    ensure(old?.peer===config.peer && old.epoch===config.epoch && old.apps?.length===2);
    for(const [i,a] of old.apps.entries()) {
      const target=config.apps[i];
      ensure(a.synchronous===true && a.id===target.id && a.preferred===target.preferred &&
        a.backendPort===target.backendPort && a.port===target.port && a.writerPort===undefined);
      a.writerPort=target.writerPort;
      a.writerHealth=target.writerHealth;
    }
    save(dest,old);
  } else writeFileSync(dest,JSON.stringify(config),{encoding:"utf8",flag:"wx",mode:0o600,flush:true});
  console.log("Enrolled for this pairing. Restart the companion to activate.");
}

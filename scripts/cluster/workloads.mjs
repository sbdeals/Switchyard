// A local operator enrolls endpoints in the current pair directory. A peer
// cannot choose an address, model executable, port or Docker operation.
import { join } from "node:path";
import { ensure,read } from "./core.mjs";
import { createModels } from "./models.mjs";
import { createModelHost } from "./model-host.mjs";
import { createInference } from "./inference.mjs";
import { createAppRelay } from "./app-relay.mjs";
import { tunnel } from "./link.mjs";

export function createWorkloads({parent,pair,link,device,common}) {
  const warnings=new Set();
  let config,host,inference,apps;
  const forwards=[];
  try {
    config=read(join(common.root,"workloads.json"),null);
    if (config) {
      ensure(config.epoch===pair.epoch && config.peer===pair.device.id);
      const sites=config.apps??[];
      ensure(Array.isArray(sites) && sites.length<=16 && sites.every(a=>a.id!=="inference"));
      const ports=[...sites.flatMap(a=>a.writerPort!==undefined && a.writerPort!==a.backendPort
        ?[a.port,a.backendPort,a.writerPort]:[a.port,a.backendPort]),...(config.inference?[config.inference.port]:[])];
      ensure(ports.every(p=>Number.isInteger(p)&&p>=1024&&p<=65535&&![49560,49561,49562,19080].includes(p)));
      ensure(new Set(ports).size===ports.length);
      if (config.postgresMirrors) {
        ensure(device.connectTo && config.postgresMirrors===device.connectTo);
        for (const port of [49620,49622]) forwards.push(tunnel({alias:device.connectTo,port,forward:port+1,announce:true}));
      }
    }
  } catch {
    config=null;
    warnings.add("Check the apps approved for this pairing.");
  }
  let local=device.model;
  if (config?.inference?.managed) {
    try {
      const spec=read(join(parent,"model-host.json"),null);
      ensure(!local && spec?.model===config.inference.model);
      host=createModelHost(spec);
      local=spec;
    } catch { warnings.add("The enrolled local model could not be started."); }
  }
  const models=createModels({...common,local,owned:()=>!host||host.status().online});
  const appError=()=>warnings.add("Check the ports and settings for linked apps.");
  const modelError=()=>warnings.add("Check the local inference endpoint and enrolled model.");
  if (config?.apps?.length) {
    try {
      apps=createAppRelay({pair,link,apps:config.apps,remote:common.remote});
      apps.ready.catch(appError);
    } catch { appError(); }
  }
  if (config?.inference && (!config.inference.managed || host)) {
    try {
      inference=createInference({...config.inference,models,pair,link});
      inference.ready.catch(modelError);
    } catch { modelError(); }
  }
  function status() {
    const endpoints=apps?.status()??[];
    const model=models.status(), api=inference?.status();
    if (api) {
      const other=api.preferred==="local"?"remote":"local";
      api.selected=api.enabled&&[api.preferred,other].find(s=>model[s].online&&model[s].model===api.model)||null;
    }
    const serviceWarnings=[...warnings];
    if (host?.status().problem) serviceWarnings.push(host.status().problem);
    if (forwards.some(f=>f.trouble)) serviceWarnings.push("Waiting for database replication to reconnect.");
    return {models:model,inference:api,apps:endpoints.map((a,i)=>{
      const app=config.apps[i];
      const readOnly=app.writerPort!==undefined?!a.writable:(!a.local||!a.remote||a.selected!==a.preferred);
      return {...a,label:app.label,readOnly:!!app.synchronous && !!a.selected && readOnly};
    }),serviceWarnings};
  }
  function accessKey(id) {
    const current=status();
    if (id==="inference" && current.inference?.enabled) return {token:config.inference.token};
    ensure(current.apps.some(a=>a.id===id&&a.enabled),"Unavailable app.",404);
    return {token:config.apps.find(a=>a.id===id).token};
  }
  let probe=0;
  async function tick(online) {
    for (const f of forwards) f.tick(online);
    await Promise.all([host?.tick(),apps?.tick()]);
    if (Date.now()>=probe || (host && host.status().online!==models.status().local.online)) {
      probe=Date.now()+(host?5000:15000);
      await models.tick();
    }
  }
  function interrupt() {
    for (const f of forwards) f.tick(false);
    inference?.interrupt();
    apps?.interrupt();
  }
  async function close() {
    for (const f of forwards) f.close();
    await Promise.allSettled([inference?.close(),apps?.close()]);
    await Promise.allSettled([models.close(),host?.close()]);
  }
  return {models,apps,status,tick,accessKey,interrupt,close};
}

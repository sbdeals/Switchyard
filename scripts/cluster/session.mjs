import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import { existsSync, realpathSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { directory, read, save, ensure, isId, bad } from "./core.mjs";
import { expandProject } from "./sources.mjs";
import { captureSources, unpackProject } from "./export.mjs";
import { createBackup } from "./backup.mjs";
import { createJobs } from "./jobs.mjs";
import { createWorkspace } from "./workspace.mjs";
import { createWorkloads } from "./workloads.mjs";
import { createTakeover } from "./takeover.mjs";

const run=promisify(execFile);
async function chooseDirectory() {
  let result;
  try {
    if (process.platform==="win32") {
      result=await run("powershell.exe",["-NoProfile","-NonInteractive","-STA","-Command",
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='Protect this project on the linked computer. Files may contain private information.'; if($d.ShowDialog() -eq 'OK'){[Console]::WriteLine($d.SelectedPath)}"],{windowsHide:true});
    } else if (process.platform==="darwin") {
      result=await run("/usr/bin/osascript",["-e",'try','-e','POSIX path of (choose folder with prompt "Protect this project on the linked computer. Files may contain private information.")','-e','on error number -128','-e','return ""','-e','end try']);
    } else throw new Error();
  } catch { throw bad(500,"Couldn’t open the folder picker. Check your desktop session."); }
  return result.stdout.trim();
}

export async function openLocal(path) {
  if (process.platform==="win32") {
    const exe=join(process.env.SystemRoot,"explorer.exe");
    await run(exe,[path],{windowsHide:true}).catch(e=>{ if (e.code!==1) throw e; });
  } else await run("/usr/bin/open",[path]);
}

export function createSession({parent,pair,device,link,picker=chooseDirectory,opener=openLocal,intervalMs=300000,graceMs=8000}) {
  ensure(isId(pair.epoch));
  const root=directory(join(parent,"pairs",pair.epoch));
  const config=join(root,"sources.json");
  let prefs=read(config,{projects:[],includeDashboard:false}), excluded=0;
  const remote=link.remoteFor(pair.id);
  const common={root,selfId:device.id,peerId:pair.device.id,remote};
  const workspace=createWorkspace(common);
  const jobs=createJobs({...common,slots:device.slots,peerSlots:pair.device.slots});
  const workloads=createWorkloads({parent,pair,device,link,common});
  const {models,apps}=workloads;
  const sources=async()=>{
    const list=await captureSources({...prefs,root,tolerant:true});
    excluded=Number.isSafeInteger(list.excluded)?list.excluded:0;
    return list;
  };
  const isApproved=id=>id==="workspace" || (id==="dashboard"
    ? prefs.includeDashboard===true : prefs.projects.some(project=>project.id===id));
  const backup=createBackup({root,sources,remote,intervalMs,isApproved});
  const takeover=createTakeover({root,backup,expandProject,graceMs});
  const engines={jobs,workspace,backup,models};
  if (apps) engines.apps=apps;
  const tasks=new Map(), alerts=new Map(), streams=new Set();
  let stopped=false, wasOnline=false, bootId, nextAppCheck=0, dirty=true, picking=false, lastChange=0, full=false;
  const access=()=>{
    const current=link.current();
    ensure(!stopped && current?.epoch===pair.epoch,"The link changed. Reopen Linked computers.",409);
    return link.status();
  };
  function task(name,fn) {
    if (stopped || tasks.has(name)) return;
    const done=Promise.resolve().then(fn).then(()=>alerts.delete(name)).catch(e=>{
      if (stopped) return;
      // Connection outages already have their own indicator.
      if (name==="workspace" && !e.status) return;
      alerts.set(name,e.status===409?"This project has conflicting histories. Both versions have been kept.":"Check "+name+" on this computer.");
    }).finally(()=>tasks.delete(name));
    tasks.set(name,done);
  }
  function status() {
    const view=access(), info=backup.status();
    return {...view, backup:{...info,alerts:[...new Set([...(info.alerts||[]),...alerts.values()])]},
      takeover:takeover.status(), ...workloads.status(), jobs:jobs.status(),
      projects:prefs.projects.map(({id,label,kind})=>({id,label,kind})), excluded, includeDashboard:prefs.includeDashboard, notes:workspace.notes()};
  }
  function tick() {
    const view=access(), online=!!view.peer.online, paused=view.paused || view.peer.paused;
    task("recovery",()=>takeover.tick({online,paused:Boolean(paused)}));
    if (paused) {wasOnline=false;workloads.interrupt();return;}
    task("jobs",()=>jobs.tick());
    if (online) {
      task("workspace",async()=>{
        const before=workspace.notes().length;
        await workspace.tick();
        if (workspace.notes().length!==before) dirty=true;
      });
    }
    if (Date.now()>=nextAppCheck || wasOnline!==online) {
      nextAppCheck=Date.now()+3000;
      task("models",()=>workloads.tick(online));
    }
    // A brief service restart can fit between two heartbeats. Recheck any
    // pending receipts immediately even when the offline grace never elapsed.
    if (online && (!wasOnline || view.peer.bootId!==bootId)) {
      dirty=true;
      bootId=view.peer.bootId;
    }
    wasOnline=online;
    if (!tasks.has("backup")) {
      const force=dirty && Date.now()-lastChange>600;
      const scrub=force && full;
      if (force) { dirty=false;full=false; }
      task("backup",()=>backup.tick({force,full:scrub}));
    }
  }
  function savePrefs(data) {
    access();
    const before=prefs;
    save(config,data); prefs=data; dirty=true;
    if (before.includeDashboard && !isApproved("dashboard")) backup.revoke("dashboard");
    for (const {id} of before.projects) if (!isApproved(id)) backup.revoke(id);
  }
  async function local(action,input,signal) {
    const view=access();
    if (action==="openCopy") {
      const copy=await takeover.forOpen(input.id);
      access();
      ensure(copy,"The recovered folder isn’t available.",404);
      await opener(copy.directory); return {};
    }
    if (action==="restore") {
      const result=await backup.restore(input.id);
      const project=result.paths?.find(file=>file.endsWith(".project.tar"));
      if (project) await unpackProject(project,join(result.directory,"Project"));
      return {directory:result.directory};
    }
    if (action==="note") {
      ensure(typeof input.text==="string" && input.text.trim() && Buffer.byteLength(input.text)<=2048,"Use a shorter note.");
      const note=workspace.add(input.text.trim());
      dirty=true;lastChange=Date.now();return note;
    }
    if (action==="removeProject") {
      ensure(prefs.projects.some(item=>item.id===input.id),"Unknown project.",404);
      savePrefs({...prefs,projects:prefs.projects.filter(item=>item.id!==input.id)});return {};
    }
    if (action==="dashboard") {
      ensure(typeof input.includeDashboard==="boolean");
      savePrefs({...prefs,includeDashboard:input.includeDashboard});return {};
    }
    ensure(!view.paused && !view.peer.paused,"Resume sharing first.",423);
    if (action==="accessKey") return workloads.accessKey(input.id);
    if (action==="addProject") {
      ensure(!picking && prefs.projects.length<64,"A folder picker is open or the project limit was reached.",409);
      picking=true;
      try {
        const selected=await picker();
        if (!selected) return {};
        const path=realpathSync(resolve(selected));
        ensure(statSync(path).isDirectory() && path!==homedir() && !prefs.projects.some(p=>p.path===path),"Choose a new project directory.");
        const spec={id:randomUUID(),label:basename(path).slice(0,80),path,kind:existsSync(join(path,".git"))?"repository":"folder"};
        ensure(!path.toLowerCase().startsWith(parent.toLowerCase()),"Choose a project outside Switchyard’s private files.");
        // Reject an invalid source before enabling automatic copies.
        const test=await captureSources({root,projects:[spec]}).catch(()=>{throw bad(400,"Choose a readable project folder without links, live databases or private files.");});
        await test.cleanup();
        savePrefs({...prefs,projects:[...prefs.projects,spec]});return {id:spec.id};
      } finally {picking=false;}
    }
    if (action==="backup") {dirty=true;full=true;return {};}
    if (action==="check") return jobs.start({});
    if (action==="verify" && input.kind==="verify") return jobs.start(input);
    if (action==="ask") return models.chat(input,signal);
    throw bad(404,"Unknown action.");
  }
  async function handle(req,res,path) {
    const view=access();
    ensure(!view.paused && !view.peer.paused,"Sharing is paused.",423);
    const service=path.split("/")[1];
    ensure(Object.hasOwn(engines,service),"Unknown service.",404);
    const before=service==="workspace"?workspace.notes().length:0;
    streams.add(req);
    try {
      await engines[service].handle(req,res,path);
      if (!stopped && service==="workspace" && workspace.notes().length!==before) dirty=true;
    } finally {streams.delete(req);}
  }
  function interrupt() { workloads.interrupt(); for (const req of streams) req.destroy(); }
  async function close() {
    stopped=true;interrupt();
    await Promise.allSettled([jobs.close(),workloads.close(),...tasks.values()]);
    workspace.close();
  }
  return {status,tick,local,handle,close,interrupt,epoch:pair.epoch};
}

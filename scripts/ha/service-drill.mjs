// Run on Windows against the two dedicated trials only. No production names,
// SQL or shell fragments are accepted from the command line or the peer.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const windows=process.platform==="win32";
const root=join(windows?process.env.LOCALAPPDATA:join(homedir(),"Library","Application Support"),"Switchyard","Cluster");
const pair=JSON.parse(readFileSync(join(root,"pair.json"))).pair;
const config=JSON.parse(readFileSync(join(root,"pairs",pair.epoch,"workloads.json")));
assert(config.peer===pair.device.id&&config.epoch===pair.epoch);
const installer=join(root,"runtime","scripts","cluster","install.mjs");
const docker=windows?"docker.exe":"/Applications/Docker.app/Contents/Resources/bin/docker";
const names=["syha-web-w","syha-web-m",...(windows?["syha-pg-w","syha-pg-b-w","syha-writer-m"]:["syha-pg-b-m","syha-pg-m","syha-writer-w"])];
function command(file,args,input) {
  const child=spawnSync(file,args,{encoding:"utf8",windowsHide:true,timeout:100000,input});
  if (child.status!==0) throw Error("Trial control failed. "+String(child.stderr).slice(-390));
  return child.stdout.trim();
}
function container(...args) {return command(docker,["--context","desktop-linux",...args]);}
function identities(owner,running) {
  assert.match(owner,/^[a-f0-9-]{36}$/);
  return names.map(name=>{
    const raw=container("inspect","--type","container","--format",
      "{{.Id}} {{.State.Running}} {{index .Config.Labels \"dev.switchyard.trial\"}} {{index .Config.Labels \"dev.switchyard.pg-owner\"}}",name);
    const [id,state,label,key]=raw.split(" ");
    assert.match(id,/^[0-9a-f]{64}$/);
    assert.equal(label,"syha");assert.equal(key,owner);
    if (running) assert.equal(state,"true");
    return id;
  });
}
async function request(which,url,data) {
  const endpoint=which==="model"?config.inference:config.apps[which];
  assert.equal(endpoint.port,which==="model"?49632:49630+which);
  const response=await fetch("http://127.0.0.1:"+endpoint.port+url,{
    headers:{Authorization:"Bearer "+endpoint.token,"Content-Type":"application/json"},
    method:data?"POST":"GET",body:data?JSON.stringify(data):undefined,
    redirect:"error",signal:AbortSignal.timeout(33000),
  });
  const raw=await response.text();
  let body;
  if (raw) {try {body=JSON.parse(raw);}catch {throw Error("Unexpected response");}}
  return {status:response.status,side:response.headers.get("x-switchyard-computer"),body};
}
async function chat(expected) {
  const result=await request("model","/v1/chat/completions",{model:"switchyard-small",max_tokens:32,temperature:0,
    messages:[{role:"user",content:"What is the capital of France? Answer in one short sentence."}]});
  assert.equal(result.status,200);
  assert.equal(result.side,expected);
  assert.match(result.body.choices[0].message.content,/Paris/i);
  return result.side;
}
async function query(i,entry,expected) {
  const read=await request(i,"/entries?id=eq."+entry.id);
  assert.equal(read.status,200);
  assert.equal(read.side,expected);
  assert.deepEqual(read.body,[entry]);
}
async function write(i,entry,expected) {
  const put=await request(i,"/entries",entry);
  assert.equal(put.status,201);
  assert.equal(put.side,expected);
  await query(i,entry,expected);
}
async function directCopy(i,entry) {
  const r=await fetch("http://127.0.0.1:"+(49624+i)+"/entries?id=eq."+entry.id,{signal:AbortSignal.timeout(4000)});
  assert.equal(r.status,200);
  assert.deepEqual(await r.json(),[entry]);
}
async function poll(fn) {
  let failure;
  for(let i=0;i<45;i++) {
    try {return await fn();} catch (err) { failure=err; }
    await sleep(800);
  }
  throw failure;
}
const fresh=()=>({id:randomUUID(),body:"Switchyard isolated replication drill"});
async function step({action,owner,index,entries,ids,blocked,crash}) {
  const preferred=index===(windows?0:1)?"local":"remote";
  if (action==="preflight") {
    const checked=identities(owner,true);
    const policies=container("inspect","--format","{{.HostConfig.RestartPolicy.Name}}",...checked);
    assert(policies.split(/\s+/).length===checked.length&&policies.split(/\s+/).every(p=>p==="unless-stopped"));
    return checked;
  }
  if (action==="web-stop" || action==="web-start") {
    assert.equal(preferred,"local");
    assert.deepEqual(identities(owner,action==="web-stop"),ids);
    container(action==="web-stop"?"stop":"start",ids[index]);
    return true;
  }
  if (action==="web-takeover") {
    assert.equal(preferred,"remote");
    await write(index,entries[0],"local");
    return {write:"local",read:"local"};
  }
  if (action==="down"||action==="up") {
    assert.deepEqual(identities(owner,action==="down"),ids);
    if (action==="down") {
      if (crash) {
        container("update","--restart=no",...ids);
        container("kill","--signal=KILL",...ids);
      }
      command(process.execPath,[installer,"stop"]);
      if (!crash) container("stop","-t","10",...ids);
      const states=container("inspect","--format","{{.State.Running}} {{.State.ExitCode}}",...ids).split(/\r?\n/);
      assert.equal(states.length,ids.length);
      assert(states.every(s=>s.startsWith("false ")));
      if (crash) assert(states.slice(2,4).every(s=>s==="false 137"));
    } else {
      try {
        if (crash) container("update","--restart=unless-stopped",...ids);
        container("start",...ids.slice(2,4));container("start",...ids.slice(0,2),ids[4]);
      } finally {command(process.execPath,[installer,"restart"]);}
    }
    return true;
  }
  if (action==="ready") {
    await poll(async()=>{
      const listing=await request("model","/v1/models");
      assert.equal(listing.side,"remote");
      for (let i=0;i<2;i++) {
        const r=await request(i,"/entries?limit=0");
        assert.equal(r.status,200);assert.equal(r.side,i===(windows?0:1)?"local":"remote");
      }
      const sync=container("exec","-u","postgres",names[2],"psql","-At","-d","switchyard","-c",
        "SELECT count(*) FROM pg_stat_replication WHERE state='streaming' AND sync_state='sync' AND current_setting('synchronous_commit')='remote_apply'");
      assert.equal(sync,"1");
    });
    return true;
  }
  if (action==="write") {
    for (const e of entries) await write(index,e,preferred);
    return {acknowledged:entries.length,servedBy:preferred,model:await chat("remote")};
  }
  if (action==="copy") {
    for (const e of entries) await directCopy(index,e);
    if (blocked) {
      const r=await request(index,"/entries?id=eq."+blocked.id);
      assert.equal(r.status,200);assert.deepEqual(r.body,[]);
    }
    return {verified:entries.length};
  }
  assert.equal(action,"outage");
  const start=performance.now();
  for (const e of entries) await query(index,e,"local");
  const readMs=Math.round(performance.now()-start);
  const denied=await request(index,"/entries",blocked);
  assert.equal(denied.status,503);
  return {readBack:entries.length,readMs,writeStatus:denied.status,model:await chat("local")};
}
async function run(index,crash) {
  const owner=readFileSync(join(root,"ha-trial","pg-owner.txt"),"utf8");
  const source=readFileSync(new URL(import.meta.url),"utf8");
  function on(host,action,args={}) {
    const input={index,owner,action,crash,...args};
    if(host===0) return step(input);
    const payload=Buffer.from(JSON.stringify(input)).toString("base64url");
    const raw=command("ssh",["-T","-oBatchMode=yes","-oStrictHostKeyChecking=yes","-oForwardAgent=no",
      "-oConnectTimeout=7","macmini","/opt/homebrew/bin/node --input-type=module - "+payload],source);
    return JSON.parse(raw);
  }
  const survivor=1-index,entries=Array.from({length:10},fresh),blocked=fresh();
  const check=async()=>{await on(0,"ready");await on(1,"ready");};
  const ids=await on(index,"preflight");
  await on(survivor,"preflight");
  await check();
  const webEntry=fresh();
  let web;
  try {
    await on(index,"web-stop",{ids});
    web=await on(survivor,"web-takeover",{entries:[webEntry]});
  } finally {
    await on(index,"web-start",{ids});
    await check();
  }
  for (const host of [0,1]) await on(host,"copy",{entries:[webEntry]});
  const before=await on(survivor,"write",{entries});
  const standby=await on(survivor,"copy",{entries});
  let outage,downMs;
  try {
    const time=Date.now();
    await on(index,"down",{ids});
    downMs=Date.now()-time;
    outage=await on(survivor,"outage",{entries,blocked});
  } finally {await on(index,"up",{ids});await check();}
  const resumed=fresh();
  await on(survivor,"write",{entries:[resumed]});
  const after=[];
  for(const host of [0,1]) after.push(await on(host,"copy",{entries:[...entries,resumed],blocked}));
  await on(index,"preflight");
  return {stopped:index?"Mac":"Windows",crash,web,before,standby,downMs,outage,after,rejoined:true};
}
if (!windows) console.log(JSON.stringify(await step(JSON.parse(Buffer.from(process.argv[2],"base64url")))));
else {
  const choice=process.argv[2];
  if (choice==="check") console.log(await step({action:"ready"}));
  else {
    assert(["windows","mac","both","crash"].includes(choice));
    for(const index of ["both","crash"].includes(choice)?[0,1]:[Number(choice==="mac")]) {
      console.log(JSON.stringify(await run(index,choice==="crash")));
    }
  }
}

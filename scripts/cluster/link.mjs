// Long-lived per-user link, restricted to a preconfigured and verified OpenSSH alias.
// No command, network address or SSH option is ever taken from a pairing request.
import { spawn } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { rpc } from "./transport.mjs";
import { checkDevice, reading, same, save, read, body, json, ensure, isId, bad } from "./core.mjs";

export function tunnel({ alias, port, forward, spawnSsh = spawn, announce = false }) {
  let child, attempts=0, restart=0, closing=false, trouble="";
  const local = "127.0.0.1:" + forward + ":127.0.0.1:" + port;
  function start() {
    if (!alias || closing || child || restart>Date.now()) return;
    const marker="switchyard-ready-"+randomUUID();
    const args = ["-T","-x","-a","-o","BatchMode=yes","-o","StrictHostKeyChecking=yes",
      "-o","UpdateHostKeys=no","-o","ControlPath=none","-o","ClearAllForwardings=no","-o","ExitOnForwardFailure=yes",
      "-o","ServerAliveInterval=4","-o","ServerAliveCountMax=2","-o","ConnectTimeout=6",
      "-o","PermitLocalCommand=no","-L",local,"-R",local,alias,announce?"echo "+marker+" && cat >/dev/null":"cat >/dev/null"];
    const exe=process.platform==="win32" ? join(process.env.SystemRoot,"System32","OpenSSH","ssh.exe") : "/usr/bin/ssh";
    const connection = spawnSsh(exe,args,{windowsHide:true,stdio:["pipe",announce?"pipe":"ignore","pipe"]});
    const current=child={connection,life:new AbortController(),ready:false};
    const expired=()=>current.life.abort();
    // An occupied port must never receive a pairing code. Wait for the remote
    // command on this specific SSH process, not a listener or a login banner.
    let partial="";
    if (announce) connection.stdout.on("data",data=>{
      if (current!==child || current.life.signal.aborted || current.ready) return;
      const lines=(partial+data.toString()).split("\n");
      partial=lines.pop().slice(-128);
      if (!lines.some(line=>line.trim()===marker)) return;
      current.ready=true;
      attempts=0; trouble="";
      connection.emit("forwardReady");
    });
    let info = "";
    connection.stdin.on("error",()=>{});
    connection.stderr.on("data",data=>{if (info.length<4096) info+=data.toString()});
    connection.once("error",()=>{expired();if (child===current) trouble="OpenSSH is unavailable."});
    connection.once("exit",expired);
    connection.once("close",()=>{
      expired();
      if (child!==current) return;
      child=undefined;
      restart=Date.now()+Math.min(15,2**Math.min(4,attempts++))*1000;
      trouble=/host key|identification has changed/i.test(info) ? "The saved SSH identity changed. Recheck the other computer."
        : /permission denied/i.test(info) ? "The saved SSH connection needs attention."
        : /forwarding failed|cannot listen/i.test(info) ? "The connection port is busy. Retrying."
        : "Waiting for the other computer.";
    });
  }
  function stop() {
    if (!child) return;
    const {connection:c,life}=child;
    child=undefined;
    life.abort();
    c.stdin.end();
    const timer=setTimeout(()=>{if (c.exitCode===null) c.kill()},1500);
    c.once("close",()=>clearTimeout(timer));
  }
  return {
    tick(wanted) { if (wanted) start(); else stop(); },
    async ready(until) {
      const current=child;
      ensure(announce && current,"The SSH connection is unavailable.",503);
      const signal=AbortSignal.any([until,current.life.signal]);
      if (!current.ready) await once(current.connection,"forwardReady",{signal});
      signal.throwIfAborted();
      return signal;
    },
    connected() { attempts=0; trouble=""; },
    get trouble() { return trouble; },
    close() { closing=true; stop(); },
  };
}

export function createLink({root, device, identity, forward, connection, now=Date.now}) {
  const dataFile=join(root,"pair.json"), self=checkDevice(device), bootId=randomUUID();
  let state=read(dataFile,{}), observed, lastSeen=0, pendingUntil=0, attempts=0, invite, pending;
  let busy=false, stopped=false, fence=new AbortController(), retryRevoke=0;
  const persist = (s) => {save(dataFile,s);state=s;};
  const reset = () => {
    fence.abort(); fence=new AbortController();
    observed=undefined; lastSeen=0; invite=pending=undefined;
  };
  const current = () => {
    if (invite && invite.expiresAt<=now()) invite=pending=undefined;
    // The issuer enforces expiry. An accepted reply can arrive after sleep.
    return state.pair;
  };
  const active = () => !stopped && !state.paused && current();
  const options = (obj,signal) => ({method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify(obj),signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])});
  const post = (pin,path,data) => rpc(identity,forward,pin,path,options(data,fence.signal));
  const authorize = (pin,id) => {
    const pair=current();
    ensure(pair && id===pair.id && pin===pair.pin,"Device is not linked.",403);
    return pair;
  };
  const online = () => Boolean(observed && now() - lastSeen < 6500);
  const heartbeat = () => ({...reading(device),paused:!!state.paused,bootId});
  function status() {
    const pair=current();
    return {
      revision:pair?.epoch ?? pending?.id ?? state.request?.id ?? invite?.code ?? "unpaired",
      self:reading(device), canConnect:!!device.connectTo, paused:!!state.paused,
      peer:pair ? { ...pair.device, ...(observed??{}), online:online(), lastSeen:lastSeen||null } : null,
      invite:invite && !pending?invite:undefined,
      pending:pending?{name:pending.device.name,code:invite.code}:undefined,
      requesting:state.request?{name:state.request.device.name,expiresAt:state.request.expiresAt}:undefined,
      problem:!online() && (pair || state.request)?connection.trouble:undefined
    };
  }
  function begin() {
    ensure(!current() && !state.request && !pending, "A connection already exists.",409);
    ensure(now()>=pendingUntil,"Wait a moment before requesting another code.",429);
    attempts=0;
    invite={code:String(randomInt(10000000,100000000)),expiresAt:now()+300000};
    return invite;
  }
  async function pair(code) {
    ensure(device.connectTo && !current() && !state.request && !invite && !busy,"No connection is available.",409);
    ensure(typeof code==="string" && /^\d{8}$/.test(code),"Enter the eight digits shown on the other computer.");
    busy=true;
    try {
      const id=randomUUID(), until=AbortSignal.any([fence.signal,AbortSignal.timeout(12500)]);
      const unavailable=()=>bad(503,connection.trouble || "Couldn’t reach the other computer. Check that Linked computers is open there.");
      connection.tick(true);
      let signal;
      try { signal=await connection.ready(until); }
      catch { throw unavailable(); }
      while (true) {
        if (stopped || signal.aborted) throw unavailable();
        let response;
        try { response=await rpc(identity,forward,null,"/pair/request",options({code,id,device:self},signal)); }
        catch {
          await wait(350,undefined,{signal}).catch(()=>{});
          continue;
        }
        ensure(response.ok, "Use a fresh code from the other computer.",409);
        const other=checkDevice((await response.json()).device);
        if (stopped || signal.aborted) throw unavailable();
        ensure(other.id!==device.id && response.peerFingerprint && !current() && !state.request && !invite);
        persist({request:{id,device:other,pin:response.peerFingerprint,expiresAt:now()+300000}});
        connection.connected(); return;
      }
    } finally { busy=false; }
  }
  function approve() {
    ensure(!current() && pending && invite && !state.request, "The request expired.",409);
    persist({pair:{...pending,epoch:randomUUID()},paused:false});
    reset();
  }
  async function cancel() {
    ensure(!current(),"Already paired.",409);
    const outgoing=state.request;
    if (!outgoing) {persist({}); reset();return;}
    // A simultaneous approval or a sleeping peer cannot prevent cancellation.
    persist({revoked:{id:outgoing.id,pin:outgoing.pin,notify:true}});
    reset();
    await notifyRevoked(state.revoked);
  }
  function pause(value) {
    ensure(current() && typeof value==="boolean");
    persist({...state,paused:value});
    fence.abort(); fence=new AbortController();
  }
  async function unlink() {
    const pair=current();
    ensure(pair, "No paired computer.",409);
    // Local revocation is durable before notifications. Tombstones let an
    // offline partner distinguish an intentional unlink from a partition.
    persist({revoked:{id:pair.id,pin:pair.pin,notify:true}}); reset();
    await notifyRevoked(state.revoked);
  }
  async function notifyRevoked(revoked) {
    retryRevoke=now()+10000;
    const result=await post(revoked.pin,"/pair/revoke",{id:revoked.id}).catch(()=>null);
    if (!result) return;
    await result.body?.cancel();
    if ((result.ok || result.status===410 || result.status===403) && state.revoked===revoked)
      persist({revoked:{...revoked,notify:false}});
  }
  function see(value) {
    ensure(value?.id===state.pair.device.id && Number.isSafeInteger(value.cpus) &&
      value.cpus>=1 && value.cpus<=65536 && Number.isSafeInteger(value.memoryBytes) && value.memoryBytes>0 &&
      Number.isSafeInteger(value.freeBytes) && value.freeBytes>=0 && value.freeBytes<=value.memoryBytes);
    observed={cpus:value.cpus,memoryBytes:value.memoryBytes,freeBytes:value.freeBytes,paused:value.paused===true,
      bootId:isId(value.bootId) ? value.bootId : undefined};
    lastSeen=now(); connection.connected();
  }
  async function handle(req,res,pin,path) {
    ensure(req.method==="POST","Invalid method.",405);
    const input=await body(req,4096);
    const pair=current();
    if (path==="/pair/request") {
      ensure(!pair && !state.request && invite && now()>=pendingUntil,"No invitation.",403);
      if (!same(invite.code,input.code)) {
        if (++attempts>=5 && !pending) { invite=undefined; pendingUntil=now()+60000; }
        throw bad(403,"Incorrect code.");
      }
      ensure(isId(input.id) && (!pending || (pending.id===input.id && pending.pin===pin)), "Code already in use.",409);
      const other=checkDevice(input.device);
      ensure(other.id!==self.id);
      pending ??= {id:input.id,pin,device:other};
      return json(res,{device:self});
    }
    if ((path==="/pair/cancel" || path==="/pair/revoke") && !pair) {
      if (pending?.pin===pin && pending.id===input.id) pending=invite=undefined;
      return json(res,{});
    }
    if (path==="/pair/confirm" && pending?.pin===pin && pending.id===input.id) return json(res,{waiting:true});
    if (!pair && state.revoked?.pin===pin && state.revoked.id===input.id) return json(res,{revoked:true},410);
    authorize(pin,input.id);
    if (path==="/pair/revoke") {
      persist({revoked:{pin,id:input.id}}); reset(); return json(res,{});
    }
    if (path==="/pair/confirm") return json(res,{accepted:true});
    ensure(path==="/pair/ping");
    see(input.device);
    return json(res,heartbeat());
  }
  let tickBusy=false;
  async function tick() {
    if (stopped || tickBusy) return;
    tickBusy=true;
    try {
      const pair=current(), request=state.request;
      const revoke=state.revoked?.notify && device.connectTo && !request && !pair;
      connection.tick(!!(pair||request||busy||revoke));
      if (revoke && now()>=retryRevoke) await notifyRevoked(state.revoked);
      if (request) {
        const answer=await post(request.pin,"/pair/confirm",{id:request.id});
        if (state.request!==request) return;
        if (answer.status===403 || answer.status===410) { persist({}); return; }
        const result=await answer.json();
        if (answer.ok && result.accepted && state.request===request) {
          const {expiresAt,...approved}=request;
          persist({pair:{...approved,epoch:randomUUID()},paused:false}); reset();
        }
      } else if (pair) {
        const answer=await post(pair.pin,"/pair/ping",{id:pair.id,device:heartbeat()});
        const data=await answer.json();
        if (state.pair!==pair) return;
        if (answer.status===410 && data.revoked) { persist({}); reset(); return; }
        if (answer.ok) see(data);
      }
    } catch { /* Expire missed probes without discarding the saved pairing. */ }
    finally { tickBusy=false; }
  }
  function remoteFor(id) {
    const epoch=current()?.epoch;
    return async (path,opts={})=>{
      const pair=active();
      ensure(epoch && pair && pair.epoch===epoch && pair.id===id && !observed?.paused,"Sharing is paused.",423);
      const signals=[fence.signal,opts.signal,AbortSignal.timeout(path.startsWith("/backup/")? 600000:120000)].filter(Boolean);
      const headers=new Headers(opts.headers);
      headers.set("x-switchyard-pair",id);
      return rpc(identity,forward,pair.pin,path,{...opts,headers:Object.fromEntries(headers),signal:AbortSignal.any(signals)});
    };
  }
  return {begin,pair,approve,cancel,pause,unlink,current,status,handle,tick,authorize,remoteFor,
    close(){stopped=true;fence.abort();connection.close();}};
}

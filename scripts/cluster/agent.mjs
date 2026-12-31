// User-session service. Both the local recovery UI and its saved authorizations
// work when Docker, the main dashboard or the other computer is unavailable.
import { createServer } from "node:http";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { identity, serveRpc } from "./transport.mjs";
import { createLink,tunnel } from "./link.mjs";
import { createSession,openLocal } from "./session.mjs";
import { UI_PORT,RPC_PORT,FORWARD_PORT,directory,makeSecret,ensure,body,json,problem,profile,bad,save,read,same } from "./core.mjs";
import { page } from "./page.mjs";

const host="127.0.0.1";
const digest = value => createHash("sha256").update(value).digest("hex");
const asset = name => new URL("assets/"+name,import.meta.url);

// A title or an open TCP port alone cannot identify the current installation.
// The launch credential is only created once the service proves its identity.
const proof = (key,nonce) => createHmac("sha256",key).update("switchyard/ready/v1/"+nonce).digest("base64url");
export async function waitForInterface(root,{port=UI_PORT,rescue}={}) {
  const deadline=Date.now()+16000;
  const address="http://"+host+":"+port+"/";
  do {
    const nonce=makeSecret();
    let r;
    try {
      r=await fetch(address+"ready",{method:"HEAD",redirect:"manual",signal:AbortSignal.timeout(900),
        headers:{"X-Switchyard-Challenge":nonce}});
    } catch (e) {
      if (rescue && e.cause?.code==="ECONNREFUSED") {
        await rescue(root);
        rescue=null;
      }
      await wait(250);
      continue;
    }
    const key=read(join(root,"device.json"),null)?.key;
    ensure(key && r.status===204 && same(r.headers.get("x-switchyard-proof"),proof(key,nonce)),
      "Another service is using the Linked computers port.",409);
    return address;
  } while (Date.now()<deadline);
  throw bad(503,"The Linked computers interface did not start. Check the local ports and account permissions.");
}

// Only the signed-in OS user can issue a launch. Never send browser cookies,
// query credentials, keys from device.json, or a session token to the peer.
export function createTicket(root) {
  const dir=directory(join(root,"launches"));
  for (const file of readdirSync(dir)) {
    if (!/^[a-f0-9]{64}$/.test(file)) continue;
    const path=join(dir,file);
    try { if (read(path,{}).until<Date.now()) unlinkSync(path); } catch { /* A different launcher was opened. */ }
  }
  const token=makeSecret();
  save(join(dir,digest(token)),{until:Date.now()+60000,redeemed:false});
  return token;
}
function auth(root,req) {
  const match=/^Bearer ([\w-]{43})$/.exec(req.headers.authorization||"");
  const hint="Open Linked computers from Switchyard on this computer.";
  ensure(match,hint,401);
  const path=join(root,"launches",digest(match[1]));
  const record=read(path,null);
  ensure(record && record.until>Date.now(),hint,401);
  if (!record.redeemed) save(path,{redeemed:true,until:Date.now()+86400000});
}
function documentFor(nonce) {
  const script='<script nonce="'+nonce+'">'+ boot.toString() +';boot()</script>';
  return page(nonce).replace("<!--session-->",script);
}
function boot(){
  const key="switchyard.link";
  if (location.hash) {
    const ticket=location.hash.slice(1);
    history.replaceState(null,"","/");
    if (/^[\w-]{43}$/.test(ticket)) sessionStorage.setItem(key,ticket);
  }
  const native=window.fetch.bind(window);
  window.fetch=(url,options={})=>{
    const target=new URL(url,location.href);
    if (target.origin!==location.origin || !target.pathname.startsWith("/api/")) throw new Error("Unexpected request.");
    const headers=new Headers(options.headers);
    headers.set("authorization","Bearer "+(sessionStorage.getItem(key)||""));
    return native(target,{...options,credentials:"omit",redirect:"error",headers});
  };
}

export async function serve({root,uiPort=UI_PORT,rpcPort=RPC_PORT,forward=FORWARD_PORT,connection,
  picker,opener,intervalMs,graceMs,period=1000}) {
  const device=profile(root), credentials=await identity(root);
  const ssh=connection ?? tunnel({alias:device.connectTo,port:rpcPort,forward,announce:true});
  const link=createLink({root,device,forward,identity:credentials,connection:ssh});
  let session, stopped=false, task, lastProblem, timer;
  const shuttingDown=new Set();
  function settle() {
    const pair=link.current();
    if (session && session.epoch!==pair?.epoch) {
      const old=session;session=undefined;
      const done=old.close().finally(()=>shuttingDown.delete(done));
      shuttingDown.add(done);
    }
    if (!stopped && pair && !session) {
      session=createSession({parent:root,pair,device,link,picker,opener,intervalMs,graceMs});
      lastProblem=null;
    }
    return session;
  }
  const report = () => {
    if (lastProblem && !session) return {...link.status(),problem:lastProblem};
    return settle()?.status() ?? {...link.status(),projects:[]};
  };
  const rpcServer=await serveRpc(credentials,rpcPort,async(req,res,pin)=>{
    try {
      ensure(!stopped && !req.headers.origin && !req.headers["sec-fetch-site"],"Unauthorized.",403);
      if (req.url.startsWith("/pair/")) {
        await link.handle(req,res,pin,req.url);
        settle();return;
      }
      link.authorize(pin,req.headers["x-switchyard-pair"]);
      const pair=settle();
      ensure(pair,"Unlinked.",403);
      await pair.handle(req,res,req.url);
    } catch (e) {problem(res,e);}
  });
  const ui=createServer({requestTimeout:30000,headersTimeout:10000},async(req,res)=>{
    try {
      const address=host+":"+ui.address().port;
      ensure(!stopped && req.headers.host===address,"Open the local Switchyard address.",403);
      res.setHeader("referrer-policy","no-referrer");
      res.setHeader("cache-control","no-store");
      res.setHeader("cross-origin-resource-policy","same-origin");
      res.setHeader("x-frame-options","DENY");
      res.setHeader("x-content-type-options","nosniff");
      if (req.method==="HEAD" && req.url==="/ready") {
        const challenge=req.headers["x-switchyard-challenge"];
        ensure(!req.headers.origin && typeof challenge==="string" && /^[\w-]{43}$/.test(challenge),"Invalid launch.",403);
        res.writeHead(204,{"x-switchyard-proof":proof(device.key,challenge)});
        res.end();return;
      }
      if (req.method==="GET" && req.url==="/") {
        const nonce=makeSecret();
        res.setHeader("content-security-policy","default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; font-src 'self'; connect-src 'self'; img-src 'self' data:");
        res.setHeader("content-type","text/html; charset=utf-8");
        return res.end(documentFor(nonce));
      }
      if (req.method==="GET" && ["/geist.woff2","/bricolage.woff2"].includes(req.url)) {
        res.setHeader("content-type","font/woff2");
        return res.end(readFileSync(asset(req.url.slice(1))));
      }
      if (req.url==="/favicon.ico") {
        res.setHeader("content-type","image/x-icon");
        return res.end(readFileSync(asset("Switchyard.ico")));
      }
      ensure(req.headers["x-switchyard"]==="1" && /^\/api\/[a-zA-Z]+$/.test(req.url),"Not found.",404);
      ensure(!req.headers["sec-fetch-site"] || req.headers["sec-fetch-site"]==="same-origin","Invalid site.",403);
      ensure(!req.headers.origin || req.headers.origin==="http://"+address,"Invalid origin.",403);
      auth(root,req);
      if (req.method==="GET" && req.url==="/api/status") return json(res,report());
      ensure(req.method==="POST" && req.headers.origin==="http://"+address && req.headers["content-type"]?.split(";")[0]==="application/json","Invalid request.",403);
      const action=req.url.slice(5);
      const input=await body(req,action==="verify"?2*1024*1024:65536);
      ensure(req.headers["x-switchyard-revision"]===link.status().revision,"The link changed. Check the other computer and try again.",409);
      let result;
      switch (action) {
        case "invite": result=link.begin();break;
        case "pair": await link.pair(input.code);break;
        case "approve": link.approve();break;
        case "cancel": await link.cancel();break;
        case "pause": link.pause(input.paused);if (input.paused) session?.interrupt();break;
        case "unlink": await link.unlink();break;
        default: {
          const linked=settle();
          if (!linked) throw bad(409,"Pair a computer first.");
          const controller=new AbortController();
          res.once("close",()=>{if (!res.writableFinished) controller.abort()});
          result=await linked.local(action,input,controller.signal);
        }
      }
      settle();
      json(res,result??{ok:true});
    } catch (e) {problem(res,e);}
  });
  ui.listen({host,port:uiPort});
  try {await once(ui,"listening");} catch (e) {rpcServer.close();link.close();throw e;}
  async function poll() {
    if (stopped) return;
    if (!task) task=link.tick().finally(()=>{task=undefined});
    try {settle()?.tick();}
    catch {lastProblem="Check the saved connection and available storage. Your copies were kept.";}
  }
  void poll();
  timer=setInterval(poll,period);
  async function close() {
    if (stopped) return;
    stopped=true;clearInterval(timer);
    link.close();
    const finish=[ui,rpcServer].map(server=>new Promise(resolve=>{
      server.close(resolve);server.closeAllConnections();
    }));
    await Promise.allSettled([...finish,task,session?.close(),...shuttingDown]);
  }
  return {uiPort:ui.address().port,rpcPort:rpcServer.address().port,close};
}

async function main(args) {
  const {positionals,values}=parseArgs({args,allowPositionals:true,options:{root:{type:"string"}}});
  const root=values.root;
  ensure(root && isAbsolute(root) && positionals.length===1);
  if (positionals[0]==="open") {
    const address=await waitForInterface(root,{
      rescue:async path=>(await import("./install.mjs")).ensureRunning(path),
    });
    return openLocal(address+"#"+createTicket(root));
  }
  ensure(positionals[0]==="serve");
  const app=await serve({root});
  let stopping=false;
  const sentinel=join(root,"stop-request");
  const check=setInterval(()=>{if (existsSync(sentinel)) void stop();},300);
  async function stop() {
    if (stopping) return;
    stopping=true;clearInterval(check);
    if (existsSync(sentinel)) unlinkSync(sentinel);
    const timeout=setTimeout(()=>process.exit(1),10000);
    await app.close();
    clearTimeout(timeout);
    process.exit(0);
  }
  process.once("SIGTERM",stop);process.once("SIGINT",stop);
}
if (import.meta.main) {
  main(process.argv.slice(2)).catch(e=>{
    console.error(e.publicMessage ?? "Could not start Linked computers.",String(e.code??""));
    process.exitCode=1;
  });
}

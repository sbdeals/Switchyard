// Project walks and tar creation can be slow on synchronized storage. Keep
// heartbeats, local recovery and the settings page off the filesystem worker.
import { Worker, workerData, parentPort } from "node:worker_threads";
import { once } from "node:events";
import { approvedSources, cleanupSources, expandProject } from "./sources.mjs";

if (workerData?.type==="manual-recovery" && parentPort) {
  parentPort.postMessage(expandProject(workerData.file,workerData.directory));
}

export async function unpackProject(file,directory) {
  const thread=new Worker(new URL(import.meta.url),{
    workerData:{type:"manual-recovery",file,directory},execArgv:[],
  });
  let error,result;
  thread.once("error",e=>{error=e;});
  thread.once("message",value=>{result=value;});
  const code=await new Promise(resolve=>thread.once("exit",resolve));
  if (error || code!==0 || !result) throw error || new Error("Could not unpack project.");
  return result;
}

if (workerData?.type==="snapshot" && parentPort) {
  const list=await approvedSources(workerData.options);
  try {
    const cleanup=once(parentPort,"message");
    parentPort.postMessage({list:[...list],warnings:list.warnings,sourceErrors:list.sourceErrors,excluded:list.excluded});
    await cleanup;
  } finally {cleanupSources(list);}
}

export async function captureSources(options) {
  const thread=new Worker(new URL(import.meta.url),{
    workerData:{type:"snapshot",options},execArgv:[],
  });
  let error;
  thread.once("error",e=>{error=e});
  const done=new Promise(resolve=>thread.once("exit",resolve));
  const report=await new Promise((resolve,reject)=>{
    thread.once("message",resolve);
    thread.once("exit",()=>reject(error||new Error("Backup source worker stopped.")));
  });
  const {list,...meta}=report;
  return Object.assign(list,meta,{cleanup:async()=>{
    thread.postMessage("release");
    if ((await done)!==0) throw new Error("Snapshot staging cleanup failed.");
  }});
}

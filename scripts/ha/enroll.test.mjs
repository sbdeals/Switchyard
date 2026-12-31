import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { profileFor } from "./enroll.mjs";

const pair={epoch:randomUUID(),device:{id:randomUUID()}};
test("mirrored enrollment directs both copies to the same writer and separates access keys",()=>{
  const win=profileFor({pair,windows:true,connectTo:"macmini",mirrors:true});
  const mac=profileFor({pair,windows:false,mirrors:true});
  assert.equal(win.postgresMirrors,"macmini");
  assert.equal(mac.postgresMirrors,undefined);
  assert.deepEqual(win.apps.map(x=>x.writerPort),[49624,49627]);
  assert.deepEqual(mac.apps.map(x=>x.writerPort),[49626,49625]);
  for (let i=0;i<2;i++) {
    assert.equal(win.apps[i].id,mac.apps[i].id);
    assert.notEqual(win.apps[i].preferred,mac.apps[i].preferred);
    assert.equal(win.apps[i].synchronous,true);
    assert.equal(mac.apps[i].writerHealth,"/rpc/writer_ready");
  }
  const keys=[win.inference,mac.inference,...win.apps,...mac.apps].map(s=>s.token);
  assert.equal(new Set(keys).size,6);
  for(const key of keys) assert.match(key,/^[a-zA-Z0-9_-]{43}$/);
});
test("model-only enrollment cannot turn on database sharing",()=>{
  const only=profileFor({pair,windows:true,connectTo:"macmini",mirrors:true,withApps:false});
  assert.deepEqual(only.apps,[]);
  assert.equal(only.postgresMirrors,undefined);
  assert.equal(only.epoch,pair.epoch);
  assert.equal(only.peer,pair.device.id);
  assert.equal(only.inference.managed,true);
  assert.throws(()=>profileFor({pair:{...pair,epoch:"../"}}));
});

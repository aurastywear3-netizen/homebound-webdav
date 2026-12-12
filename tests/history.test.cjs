const test=require("node:test");
const assert=require("node:assert/strict");
const core=require("../src/core.cjs");
const {periods,day,maintain,setPeriod,revisionIndex,snapshot,restore,headIds}=require("../src/history.cjs");
const {blockSize,chunkName}=require("../src/transfer.cjs");
const bytes=s=>new TextEncoder().encode(s).buffer;
const missing=()=>Object.assign(Error("missing object"),{status:404});

async function fixture() {
    const files=new Map(), times=new Map(), commits=new Set();
    let policyDirectory=false;
    const dav={
        async read(k){if(!files.has(k))throw missing();return files.get(k);},
        async put(k,v){files.set(k,v);},
        async mkdir(k){
            if(k==="history-policy"){
                if(policyDirectory)throw Object.assign(Error("exists"),{status:405});
                policyDirectory=true;return;
            }
            commits.add(k.slice(8));
        },
        child(k){
            const dir=k+"/";
            return {put:(n,b)=>dav.put(dir+n,b),child:n=>({root:dir+n}),async call(m,n,accepted,opts){
                if(m==="DELETE"){files.delete(dir+n);return {status:204};}
                assert.equal(m,"MOVE");assert.equal(opts.headers.Overwrite,"F");
                const to=opts.headers.Destination;
                if(files.has(to))return {status:412};
                files.set(to,await dav.read(dir+n));files.delete(dir+n);return {status:201};
            }};
        },
        async list(k,dates){
            if(k==="history-policy"){
                if(!policyDirectory)throw missing();
                return [...files.keys()].filter(n=>n.startsWith(k+"/")).map(n=>n.slice(k.length+1));
            }
            if(k==="objects")return [...files.keys()].filter(n=>n.startsWith("objects/")).map(n=>n.slice(8));
            assert.equal(k,"commits");
            if(dates)for(const [id,time] of times)dates.set(id,time);
            return [...commits];
        },
        async call(method,k,accepted,options){
            if(method==="DELETE"){assert(k.startsWith("objects/b-"));files.delete(k);return {status:204};}
            throw Error("Unexpected method: "+method);
        }
    };
    const id=core.randomId(),key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
    const store=new core.Store(dav,id,key);
    // Manufacture old and pre-timestamp revisions while exercising encrypted metadata round trips.
    async function publish(path,parents,body,age=0,legacy=false){
        const r=await store.publish(path,parents,body===null?null:bytes(body));
        if(legacy)delete r.time;else r.time=Date.now()-age*day;
        await store.writeObject("r-"+r.id,core.jsonBytes(r));return r;
    }
    return {store,peer:new core.Store(dav,id,key),files,times,publish,dav};
}

const now=Date.UTC(2026,11,12,12,10), minute=60000, hour=60*minute;
function chain(path,times) {
    // Each time is the replacement of the previous revision, not its creation.
    const revisions=[];
    for (const time of [now-500*day,...times]) {
        const id=path+"-"+revisions.length;
        revisions.push({path,id,hash:id,time,parents:revisions.length?[revisions.at(-1).id]:[]});
    }
    return revisions;
}
const graph=revs=>new Map(revs.map(r=>[r.id,r]));
const unlimited={days:0,expired:[],dates:{}};

test("per-file tiers follow replacement time across UTC quarters, hours, days, Monday weeks and calendar months",()=>{
    const cases=[
        [[now-hour+1,now-minute,now],[]],
        [[now-hour-11*minute,now-hour-9*minute,now-hour],[1]],
        [[now-day-20*minute,now-day-5*minute,now-day],[1]],
        [[now-8*day,now-7*day-10*hour,now-7*day],[1]],
        [[Date.UTC(2026,10,1,23,59),Date.UTC(2026,10,2),Date.UTC(2026,10,7)],[1]],
        [[Date.UTC(2026,7,31,23,59),Date.UTC(2026,8,1),Date.UTC(2026,8,12)],[1]],
        [[now-30*day-2*day,now-30*day],[0]],
        [[now-90*day-8*day,now-90*day],[0]],
        [[now-day,now-day,now-day],[0,1]]
    ];
    for (const [times,removed] of cases) {
        const a=chain("a.md",times), b=chain("b.md",times);
        for (const history of [graph([...a,...b]),graph([...a,...b].reverse())]) {
            const index=revisionIndex(history,unlimited,now);
            for (const file of [a,b]) {
                assert.deepEqual(file.map((r,i)=>index.available(r)?-1:i).filter(i=>i>=0),removed);
                assert(index.available(file.at(-1)));
            }
        }
    }
});

test("period takes priority, retired bodies never win slots, and repeated thinning is stable",()=>{
    const times=Array.from({length:300},(_,i)=>now-(300-i)*4*minute);
    const revs=chain("daily.md",times), history=graph(revs);
    const ix=revisionIndex(history,unlimited,now);
    const kept=revs.filter(ix.available);
    assert(kept.length<100);
    assert(revs.slice(-15).every(ix.available));
    const retired=revs.filter(ix.due).map(r=>r.id);
    const again=revisionIndex(history,{...unlimited,expired:retired},now);
    assert.deepEqual(revs.filter(again.available),kept);
    assert(!kept.some(again.due));
    const subset=chain("old.md",[now-31*day,now-30*day,now-30*day+minute]);
    const limited=revisionIndex(graph(subset),{...unlimited,days:30},now);
    assert.deepEqual(subset.filter(limited.available),subset.slice(2));
    const expired=revisionIndex(graph(subset),{...unlimited,expired:[subset[2].id]},now);
    assert(expired.available(subset[1]));
});

test("tiering protects tombstones, pre-delete contents, merge inputs and unresolved branches",()=>{
    const times=[1,2,3,4,5].map(i=>now-2*hour+i*1000);
    const deleted=chain("deleted.md",times);
    deleted[2].hash=null;
    const merge=chain("merge.md",times);
    const peer={...merge[1],id:"other",hash:"other"};
    merge[2].parents.push(peer.id);
    const all=[...deleted,...merge,peer], ix=revisionIndex(graph(all),unlimited,now);
    for (const r of [deleted[1],deleted[2],merge[1],peer]) assert(ix.available(r));
    assert(ix.due(deleted[0]) && ix.due(merge[0]));
    merge[2].parents.pop();
    const split=revisionIndex(graph(all),unlimited,now);
    assert(split.conflicts.has("merge.md"));
    assert([...merge,peer].every(split.available));
});

test("tiering is mandatory with fresh, legacy and previously disabled policies, including Forever",async t=>{
    t.mock.timers.enable({apis:["Date"],now});
    for(const extra of [{},{tiered:false},{tiered:true}]){
        const {store,peer,files,publish}=await fixture();
        const first=await publish("auto.md",[],"first",4);
        const mid=await publish("auto.md",[first.id],"middle",2);
        const head=await publish("auto.md",[mid.id],"head",2);
        const history=await store.history(new Map());
        const fresh=await peer.readHistoryPolicy();
        assert.equal(fresh.generation,0);
        assert(revisionIndex(history,fresh).due(first));
        await setPeriod(store,0);
        const previous={days:0,dates:{},expired:[],pending:[],...extra};
        files.set("history-policy/v-1",await core.seal(store.key,store.id+"/history-policy/1",core.jsonBytes(previous)));
        const view=await snapshot(peer,new Map());
        assert(!view.index.available(first));
        assert(view.index.available(mid)&&view.index.available(head));
        assert.equal((await peer.readHistoryPolicy()).generation,1);
        await maintain(peer,history);
        const saved=await store.readHistoryPolicy();
        assert.deepEqual(saved.expired,[first.id]);
        assert.equal(saved.days,0);
        assert(!files.has("objects/b-"+first.id));
        assert(files.has("objects/b-"+mid.id)&&files.has("objects/b-"+head.id));
        const slot="history-policy/v-"+saved.generation;
        const body=await core.unseal(store.key,store.id+"/history-policy/"+saved.generation,files.get(slot));
        assert(!Object.hasOwn(core.parseBytes(body),"tiered"));
    }
});

test("tiered cleanup deletes only redundant bodies, a late offline edit with a pruned base opens a conflict",async t=>{
    t.mock.timers.enable({apis:["Date"],now});
    const {store,peer,files,publish}=await fixture(), path="offline.md";
    const base=await publish(path,[],"a\nb\nc\n",160);
    const mid=await publish(path,[base.id],"a\nb\nC\n",105);
    const head=await publish(path,[mid.id],"a\nb\nCC\n",104);
    await setPeriod(store,0);
    const history=await store.history(new Map());
    assert(files.has("objects/b-"+base.id));
    assert(!(await snapshot(peer,new Map())).index.available(base));
    await maintain(store,history);
    assert(!files.has("objects/b-"+base.id));
    assert(files.has("objects/b-"+mid.id) && files.has("objects/b-"+head.id));
    const seen=await peer.history(new Map());
    assert.deepEqual(seen.get(mid.id).parents,[base.id]);
    assert(seen.has(base.id));
    assert(!(await snapshot(store,new Map())).index.available(base));
    const offline=bytes("A\nb\nc\n"), copies=new Map();
    const result=await core.synchronize({store:peer,cache:new Map(),checkpoint(){},
        baseline:new Map([[path,{hash:base.hash,ids:[base.id]}]]),
        local:{paths:()=>new Set([path]),allowed:()=>true,read:async()=>offline,
            apply:()=>assert.fail("an offline edit must not be overwritten"),
            archive:async(r,read)=>copies.set(r.hash,await read())}});
    assert.deepEqual(result.conflicts,[path]);
    assert.deepEqual(copies.get(await core.sha(offline)),offline);
    assert.deepEqual(copies.get(head.hash),bytes("a\nb\nCC\n"));
    assert.equal(core.headsByPath(result.history).get(path).length,2);
});

test("300 historical versions over 24 hours keep 30 recent and 92 quarter-hour bodies plus the head",async t=>{
    t.mock.timers.enable({apis:["Date"],now:Date.UTC(2026,11,12,12)});
    const {store,peer,publish,files}=await fixture();
    const path="busy.md", revs=[await publish(path,[],"initial",300)];
    // 270 replacements spread across the older 23 hours and 30 in the last hour.
    for(let i=0;i<300;i++){
        const age=i<270 ? day-minute-Math.floor(i*(23*hour-2*minute)/269) : (59-2*(i-270))*minute;
        revs.push(await publish(path,[revs.at(-1).id],"version "+i,age/day));
    }
    const history=await store.history(new Map());
    const view=await snapshot(peer,new Map()), kept=revs.filter(view.index.available);
    assert.equal(kept.length,123);
    assert.deepEqual(kept.slice(-31),revs.slice(-31));
    for (let pass=1;pass<=8;pass++) {
        const policy=await maintain(pass%2?store:peer,history);
        assert.equal(policy.pending.length,Math.max(0,178-24*pass));
        assert.equal(policy.expired.length,178);
    }
    for (const r of revs) {
        assert.equal(files.has("objects/b-"+r.id),view.index.available(r));
        assert(files.has("objects/r-"+r.id));
    }
    const refreshed=await snapshot(peer,new Map());
    assert.equal(refreshed.history.size,301);
    assert.deepEqual(revs.filter(refreshed.index.available),kept);
});

test("a late conflicting commit protects a path even with mandatory tiering",async t=>{
    t.mock.timers.enable({apis:["Date"],now});
    const {store,peer,publish,files}=await fixture();
    const root=await publish("a.md",[],"one",5);
    const mid=await publish("a.md",[root.id],"two",2);
    await publish("a.md",[mid.id],"three",2);
    const old=await store.history(new Map());
    assert(revisionIndex(old,await peer.readHistoryPolicy()).due(root));
    await publish("a.md",[root.id],"other branch");
    await maintain(store,old);
    assert.deepEqual((await store.readHistoryPolicy()).expired,[]);
    assert(files.has("objects/b-"+root.id));
});

test("retention choices share an encrypted per-vault policy and retain the active version across every cutoff",async()=>{
    const {store,peer,publish,files}=await fixture();
    const old=await publish("daily.md",[],"old",400), head=await publish("daily.md",[old.id],"current",75);
    const whole=await store.history(new Map());
    assert.equal((await peer.readHistoryPolicy()).days,30);
    for(const days of periods){
        await setPeriod(store,days);const p=await peer.readHistoryPolicy();assert.equal(p.days,days);
        const ix=revisionIndex(whole,p);
        assert.equal(ix.available(old),days===0||days>75);assert(ix.available(head));
    }
    assert(!Buffer.from(files.get("history-policy/v-"+(await peer.readHistoryPolicy()).generation)).includes(Buffer.from('"days"')));
    await assert.rejects(setPeriod(store,7));
});

test("retention polling skips unchanged snapshots and falls back when HEAD is unsupported",async()=>{
    const {store,peer,dav,files}=await fixture();
    let headSupported=true, lists=0;
    const list=dav.list.bind(dav), probes=[];
    dav.list=async(...args)=>{lists++;return list(...args);};
    dav.call=async(method,path,accepted,opts)=>{
        assert.equal(method,"HEAD");
        assert.equal(opts.headers["Cache-Control"],"no-cache");
        probes.push(path);
        return {status:headSupported ? (files.has(path)?200:404) : 405};
    };
    assert.equal(await peer.readHistoryPolicy(0),null);
    assert.equal(lists,0);
    await setPeriod(store,60);
    await setPeriod(store,90);
    const policy=await peer.readHistoryPolicy(0);
    assert.deepEqual([policy.days,policy.generation],[90,2]);
    lists=0;
    assert.equal(await peer.readHistoryPolicy(2),null);
    assert.equal(lists,0);
    headSupported=false;
    assert.equal(await peer.readHistoryPolicy(2),null);
    assert.equal(lists,1);
    await setPeriod(store,180);
    assert.equal((await peer.readHistoryPolicy(2)).days,180);
    assert.deepEqual(probes,["history-policy/v-1","history-policy/v-1",...Array(3).fill("history-policy/v-3")]);
});

test("legacy dates, expiry boundary, incomplete cleanup and a late offline branch",async()=>{
    const {store,publish,times,files,dav}=await fixture();
    const base=await publish("a.md",[],"base",0,true), left=await publish("a.md",[base.id],"left",0,true);
    times.set(left.id,Date.now()-45*day);
    const snap=await snapshot(store,new Map());
    assert(snap.index.date(base)>Date.now()-day);assert.equal(snap.index.date(left),times.get(left.id));
    assert(!revisionIndex(snap.history,snap.policy,times.get(left.id)+30*day-1).due(base));
    assert(revisionIndex(snap.history,snap.policy,times.get(left.id)+30*day).due(base));
    const call=dav.call;let failed=false;
    dav.call=async(m,...a)=>{if(m==="DELETE"&&!failed){failed=true;throw Error("offline");}return call(m,...a);};
    await assert.rejects(maintain(store,snap.history),/offline/);
    assert.deepEqual((await store.readHistoryPolicy()).pending,[base.id]);
    await maintain(store,snap.history);
    assert(!files.has("objects/b-"+base.id));assert(files.has("objects/r-"+base.id));
    assert.deepEqual((await store.readHistoryPolicy()).pending,[]);
    assert.equal(await store.readMergeBase(base),null);
    // A failure fetching a non-expired base must still surface as a storage error.
    const local=new Map([["a.md",bytes("right")]]), backup=new Set(), checkpoint=new Map([["a.md",{ids:[base.id],hash:base.hash}]]);
    const result=await core.synchronize({store,cache:new Map(),baseline:checkpoint,checkpoint(){},local:{
        paths:()=>new Set(local.keys()),allowed:()=>true,read:async p=>local.get(p),
        archive:async(r,body)=>{await body();backup.add(r.hash);}
    }});
    assert.deepEqual(result.conflicts,["a.md"]);assert.equal(backup.size,2);
    files.delete("objects/b-"+left.id);await assert.rejects(store.readMergeBase(left),/missing/);
});

test("retention preserves open conflicts and recently superseded old notes; a concurrent forever setting wins",async()=>{
    const {store,peer,publish,files}=await fixture();
    const root=await publish("split.md",[],"root",200);
    await publish("split.md",[root.id],"left",100);await publish("split.md",[root.id],"right",90);
    const recent=await publish("live.md",[],"original",350);
    await publish("live.md",[recent.id],"change today");
    const past=await publish("history.md",[],"old",300);await publish("history.md",[past.id],"new",100);
    const all=await store.history(new Map());
    const write=store.saveHistoryPolicy.bind(store);let raced=false;
    store.saveHistoryPolicy=async p=>{if(!raced){raced=true;await setPeriod(peer,0);}return write(p);};
    await maintain(store,all);assert.equal((await peer.readHistoryPolicy()).days,0);
    assert(files.has("objects/b-"+past.id));
    await setPeriod(peer,30);await maintain(store,all);
    assert(files.has("objects/b-"+root.id));assert(files.has("objects/b-"+recent.id));assert(!files.has("objects/b-"+past.id));
    await setPeriod(peer,0);assert(!(await snapshot(peer,new Map())).index.available(past));
});

test("chunk cleanup resumes beyond the per-sync budget and keeps the current attachment",async()=>{
    const {store,publish,files}=await fixture();
    const old=await publish("video.bin",[],"old",80);const head=await publish("video.bin",[old.id],"new",60);
    old.parts={v:1,size:27*blockSize,seed:core.randomId()};
    files.delete("objects/b-"+old.id);
    for(let n=0;n<27;n++)files.set("objects/b-"+await chunkName(old.parts,n),bytes("block"));
    await store.writeObject("r-"+old.id,core.jsonBytes(old));
    const history=await store.history(new Map());
    assert.deepEqual((await maintain(store,history)).pending,[old.id]);
    assert.deepEqual((await maintain(store,history)).pending,[]);
    assert.deepEqual([...files.keys()].filter(k=>k.startsWith("objects/b-")),["objects/b-"+head.id]);
});

test("restore publishes a new revision, syncs to another device and recovers a deleted file",async()=>{
    const {store,peer,publish}=await fixture();
    const path="笔记.md",old=await publish(path,[],"最初"),current=await publish(path,[old.id],"今天");
    const contents=new Map([[path,bytes("今天")]]),baseline=new Map();
    const local={paths:()=>new Set(contents.keys()),allowed:()=>true,read:async p=>contents.get(p)??null,
        apply:async(p,h,b)=>{assert.equal(contents.has(p)?await core.sha(contents.get(p)):null,h);
            if(b===null)contents.delete(p);else contents.set(p,b);}};
    const args={store,local,cache:new Map(),baseline,checkpoint(){},active:()=>true};
    const preview={path,headIds:[current.id],revisionId:old.id,localHash:current.hash};
    const next=await restore({...args,preview});
    assert.deepEqual(next.parents,[current.id]);assert.equal(next.hash,old.hash);
    await assert.rejects(restore({...args,preview}),/已变化/);
    const selected={...preview,headIds:[next.id],localHash:next.hash,revisionId:current.id};
    contents.set(path,bytes("尚未同步的改动"));await assert.rejects(restore({...args,preview:selected}),/已变化/);
    assert.equal(new TextDecoder().decode(contents.get(path)),"尚未同步的改动");
    const history=await peer.history(new Map());assert.equal(history.size,3);
    const other=new Map([[path,bytes("今天")]]),peerBase=new Map([[path,{ids:[current.id],hash:current.hash}]]);
    await core.synchronize({store:peer,cache:new Map(),baseline:peerBase,checkpoint(){},local:{...local,paths:()=>new Set(other.keys()),
        read:async p=>other.get(p),apply:async(p,h,b)=>other.set(p,b)}});
    assert.equal(new TextDecoder().decode(other.get(path)),"最初");
    const gone=await publish(path,[next.id],null);contents.delete(path);
    const revived=await restore({...args,preview:{path,headIds:[gone.id],revisionId:current.id,localHash:null}});
    assert.deepEqual(revived.parents,[gone.id]);assert.equal(revived.hash,current.hash);
    const redel=await restore({...args,preview:{path,headIds:[revived.id],revisionId:gone.id,localHash:revived.hash}});
    assert.equal(redel.hash,null);assert.deepEqual(headIds(core.headsByPath(await peer.history(new Map())).get(path)),[redel.id]);
});

test("restore rechecks retention and a changed local file during download",async()=>{
    const {store,publish}=await fixture(),path="note.md";
    const old=await publish(path,[],"past",240), newest=await publish(path,[old.id],"current",100);
    let text="current",writes=0;
    const args={store,cache:new Map(),baseline:new Map(),checkpoint(){},active:()=>true,
        local:{allowed:()=>true,read:async()=>bytes(text),apply:async()=>{writes++;}},
        preview:{path,revisionId:old.id,headIds:[newest.id],localHash:newest.hash}};
    await setPeriod(store,0);
    assert((await snapshot(store,new Map())).index.available(old));
    await setPeriod(store,30);
    await assert.rejects(restore(args),/过期/);
    await setPeriod(store,0);
    const read=store.readBody.bind(store);
    store.readBody=async r=>{text="changed during download";return read(r);};
    await assert.rejects(restore(args),/文件已变化/);
    assert.equal(writes,0);assert.equal((await store.history(new Map())).size,2);
});

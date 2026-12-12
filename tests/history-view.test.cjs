"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const {sha}=require("../src/core.cjs");
const bytes=s=>new TextEncoder().encode(s).buffer;

// Exercise the installable bundle with Obsidian's modal and control APIs.
class Element {
    constructor({text=""}={}) { this.text=text; this.children=[]; }
    empty() { this.children=[]; }
    createEl(_,options) { return this.createDiv(options); }
    createDiv(options) {
        const el=new Element(options);this.children.push(el);return el;
    }
    all() { return [this,...this.children.flatMap(c=>c.all())]; }
    labels() { return this.all().map(c=>c.text).join("\n"); }
    control(label) { return this.all().find(c=>c.text===label); }
}
class Modal {
    contentEl=new Element();
    setTitle(){}
    open(){this.loaded=this.onOpen();}
    close(){this.onClose();}
}
class Setting {
    constructor(el){this.row=el.createDiv();}
    setClass(){return this;}
    setName(name){this.name=name;return this;}
    addDropdown(create){
        const d=this.row.createDiv({text:this.name});
        create(Object.assign(d,{options:[],addOption(id){this.options.push(id);return this;},
            setValue(id){this.value=id;return this;},onChange(fn){this.select=fn;}}));
        return this;
    }
    addButton(create){
        const b=this.row.createDiv();
        create(Object.assign(b,{setCta(){return this;},setDisabled(){return this;},
            setButtonText(label){this.text=label;return this;},onClick(fn){this.click=fn;}}));
        return this;
    }
}
const compiled={exports:{}};
new Function("module","require",fs.readFileSync(require.resolve("../main.js"),"utf8"))(compiled,()=>({
    Modal,Setting,Plugin:class {},PluginSettingTab:class {},Notice:class {},getLanguage:()=>"en"
}));

async function fixture() {
    const p=new compiled.exports(), history=new Map(), reads=[], local=new Map();
    async function add(path,id,parent,parts) {
        history.set(id,{id,path,parents:parent?[parent]:[],hash:await sha(bytes(id)),time:Date.now()+history.size,parts});
        local.set(path,bytes(id));
    }
    await add("a.md","old");
    await add("a.md","recent","old");
    await add("a.md","live","recent");
    await add("b.md","second");
    const store={history:async()=>history,readHistoryPolicy:async()=>({days:30,dates:{},expired:[]}),
        readBody:async r=>{reads.push(r.id);return bytes(r.id);}};
    Object.assign(p,{state:{current:{id:"vault"}},app:{workspace:{getActiveFile:()=>({path:"a.md"})}},
        uploads:{files:new Set()},historyStore:async()=>store,
        local:()=>({read:async path=>local.get(path),allowed:()=>true,prepareCopies:async()=>{}})});
    p.openHistory();
    const modal=p.historyModal, el=modal.contentEl;
    await modal.loaded;
    return {p,modal,el,reads,store,local,history};
}

test("opening, selecting, refreshing and switching files compare automatically in the existing direction",async()=>{
    const {p,el,reads,local,history}=await fixture();
    assert.match(el.labels(),/matches the local file/);
    assert.equal(el.control("Compare changes"),undefined);
    assert.deepEqual(reads,[]);
    assert.deepEqual(el.control("Version").options,["live","recent","old"]);
    await el.control("Version").select("old");
    assert.match(el.labels(),/− live/);
    assert.match(el.labels(),/\+ old/);
    assert.deepEqual(reads,["old"]);
    await el.control("Refresh").click();
    assert.equal(el.control("Version").value,"old");
    assert.match(el.labels(),/\+ old/);
    local.set("b.md",bytes("unsynced"));
    await el.control("File").select("b.md");
    assert.match(el.labels(),/\+ second/);
    assert(!el.control("Restore this version"));
    await el.control("File").select("a.md");
    await el.control("Version").select("recent");
    let preview;
    p.restoreHistory=async(id,data)=>{assert.equal(id,"vault");preview=data;};
    await el.control("Restore this version").click();
    assert.deepEqual(preview,{path:"a.md",localHash:history.get("live").hash,headIds:["live"],revisionId:"recent"});
    assert.equal(p.historyModal,null);
});

test("stale success or failure cannot replace the last diff or its restore action, even across close",async()=>{
    const {el,modal,store}=await fixture();
    const read=store.readBody;
    for (const fail of [false,true]) {
        const started=Promise.withResolvers(),slow=Promise.withResolvers();
        store.readBody=r=>{if(r.id!=="old")return read(r);started.resolve();return slow.promise;};
        const first=el.control("Version").select("old");
        await started.promise;
        assert(!el.control("Restore this version"));
        await el.control("Version").select("recent");
        const before=el.labels();
        assert.match(before,/\+ recent/);
        assert(el.control("Restore this version"));
        if(fail)slow.reject(Error("stale error"));else slow.resolve(bytes("old"));
        await first;
        assert.equal(el.labels(),before);
    }
    const last=el.control("Version").select("recent");
    modal.close();await last;
    assert.equal(el.labels(),"");
});

test("a busy transfer queues only the latest chunked preview and errors can be retried",async()=>{
    const {p,el,store,history,reads}=await fixture();
    for (const id of ["old","recent"]) history.get(id).parts={size:5000000};
    const busy=Promise.withResolvers(), work=p.exclusive(()=>busy.promise);
    const waiting=Promise.withResolvers(), original=p.historyRead.bind(p);
    p.historyRead=(...args)=>{waiting.resolve();return original(...args);};
    const first=el.control("Version").select("old");
    await waiting.promise;
    const second=el.control("Version").select("recent");
    busy.resolve();
    await Promise.all([first,second,work]);
    assert.deepEqual(reads,["recent"]);
    assert.match(el.labels(),/\+ recent/);
    const read=store.readBody;
    store.readBody=async()=>{throw Error("unreachable");};
    await el.control("Version").select("old");
    assert.match(el.labels(),/unreachable/);
    assert(!el.control("Restore this version"));
    store.readBody=read;
    await el.control("Retry").click();
    assert.match(el.labels(),/\+ old/);
});

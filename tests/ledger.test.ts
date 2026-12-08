import assert from "node:assert/strict";
import test from "node:test";
import { Catalog } from "../src/catalog.js";
import { InputError } from "../src/markup.js";
import { exportMaterials } from "../src/writer.js";
import { batch,book,load,move,samples,place,temp } from "./fixtures.js";
import { scanFile } from "../src/recovery.js";

test("增补、出库、实收、撤回按同一来源账目守恒",async()=>{
  const {catalog,material}=await samples();
  const ledger=load(material,catalog,1);
  const all=ledger.books();
  assert.equal(all.length,3);
  const main=all.find(item=>item.sku==="Myths");
  assert.ok(main);
  assert.equal(main.title,"山谷 & 河流");
  assert.equal(main.total,7);
  assert.equal(main.dispatched,4);
  assert.equal(ledger.occupancy("sun","zh"),4);
  const [ticket]=ledger.tickets();
  assert.equal(ticket.total,5);
  assert.equal(ticket.received,2);
  assert.equal(ticket.cancelled,1);
  assert.equal(ticket.actions.length,2);
  const actions=ticket.actions.map(item=>material.subarray(item.bytes.from,item.bytes.to).toString());
  assert.ok(actions[0].startsWith("<receive "));
  assert.ok(actions[1].startsWith("<return "));
  assert.equal(ledger.history().length,3);
});

test("同批清单调整属性顺序和引号仍只登记一次，改实际内容会报警",async()=>{
  const {catalog}=await samples();
  const first=batch("A",1,book());
  const equivalent=first.replace('sku="Myths" language="zh"',"language='zh' sku='Myths'");
  const ledger=load(first+"\n"+equivalent,catalog,5);
  assert.deepEqual(ledger.history().map(row=>row.outcome),["accepted","duplicate"]);
  assert.equal(ledger.books()[0].total,7);
  assert.notEqual(ledger.history()[0].bytes.from,ledger.history()[1].bytes.from);
  assert.equal(ledger.history()[0].digest,ledger.history()[1].digest);
  assert.throws(()=>load(first+batch("A",1,book("Myths","zh",8)),catalog,3),
    (e:unknown)=>e instanceof InputError&&e.code==="batch_identity");
});

test("有问题的批次不能发布先前通过的局部记录",async()=>{
  const {catalog}=await samples();
  await temp(async dir=>{
    const first=batch("A",1,book()+move("send","R1",3));
    const invalid=batch("B",2,book("Hidden")+move("send","Overflow",6));
    const {ledger,fault,committed,bytes}=await scanFile(await place(dir,"flow",first+invalid),catalog,2,true);
    assert.equal(fault?.code,"insufficient");
    assert.equal(committed,Buffer.byteLength(first));
    assert.equal(bytes,Buffer.byteLength(first+invalid));
    assert.deepEqual(ledger.books().map(row=>row.sku),["Myths"]);
    assert.equal(ledger.tickets().length,1);
    assert.equal(ledger.occupancy("sun","zh"),3);
    assert.equal(ledger.history().length,1);
  });
});

test("来源、站点、语种和可收份数各自给出不同错误",async()=>{
  const {catalog}=await samples();
  const cases=[
    [batch("A",1,book(),"unknown"),"unknown_source"],
    [batch("A",1,book("a","zh"),"local"),"source_language"],
    [batch("A",1,book("a","km")+move("send","B",1,"sun","km","a"),"local"),"source_scope"],
    [batch("A",1,book()+move("send","B",7)),"site_capacity"],
    [batch("A",1,book("a","zh",21)),"source_capacity"],
    [batch("A",1,move("send","B",1)),"stock_missing"],
  ];
  for(const [data,code] of cases) {
    assert.throws(()=>load(data,catalog,3),(error:unknown)=>error instanceof InputError&&error.code===code);
  }
});

test("旧版本批次、旧书目和同版标题冲突不会变成重复记账",async()=>{
  const {catalog}=await samples();
  const left=batch("Old",3,book());
  const checks=[
    [batch("Late",2,book()),"batch_order"],
    [batch("Next",4,book(),"donor","2026-11-20"),"batch_order"],
    [batch("Next",4,book("Myths","zh",1,1)),"book_order"],
    [batch("Next",4,book("Myths","zh",1,2,"异时标题")),"book_identity"],
  ];
  for(const [right,code] of checks){
    assert.throws(()=>load(left+right,catalog),(error:unknown)=>error instanceof InputError&&error.code===code);
  }
  const ledger=load(left+batch("New",4,book("Myths","zh",2,3,"修订书名")),catalog);
  assert.equal(ledger.books()[0].title,"修订书名");
  assert.equal(ledger.books()[0].total,9);
  assert.equal(ledger.books()[0].edition,3);
});

test("撤回只影响未点收份数，别的书屋不能接管已有回执",async()=>{
  const {catalog}=await samples();
  const first=batch("A",1,book()+move("send","R",5)+move("receive","R",2));
  const cases=[
    [move("return","R",4),"ticket_balance"],
    [move("receive","R",1,"river"),"ticket_scope"],
    [move("send","R",1),"ticket_exists"],
    [move("receive","unknown",1),"ticket_scope"],
  ];
  for(const [moves,code] of cases) assert.throws(()=>load(first+batch("B",2,moves),catalog),
    (error:unknown)=>error instanceof InputError&&error.code===code);
  const good=load(first+batch("Back",2,move("return","R",3)),catalog);
  assert.equal(good.tickets()[0].cancelled,3);
  assert.equal(good.tickets()[0].received,2);
  assert.equal(good.occupancy("sun","zh"),2);
});

test("取消批次保留正式身份和接收顺序，但不生成库存或回执",async()=>{
  const {catalog}=await samples();
  const cancelled=batch("Cancel",1,book()+move("send","R",1)+"<cancel />");
  const replay=load(cancelled+cancelled,catalog,1);
  assert.deepEqual(replay.history().map(item=>item.outcome),["cancelled","duplicate"]);
  assert.deepEqual(replay.books(),[]);
  assert.deepEqual(replay.tickets(),[]);
  assert.throws(()=>load(cancelled+batch("Cancel",1,book()),catalog),/发生改变/);
});

test("站点登记检查重复语种、无效授权与资源限制",async()=>{
  const {definition}=await samples();
  const variants=[
    (v:typeof definition)=>v.sites.push(v.sites[0]),
    (v:typeof definition)=>v.sources[0].sites.push("missing"),
    (v:typeof definition)=>v.sources[0].languages.push("zh"),
    (v:typeof definition)=>{v.sources[0].maximum=0;},
    (v:typeof definition)=>v.sites[0].capacity.push(v.sites[0].capacity[0]),
    (v:typeof definition)=>{v.sites[0].capacity[0].limit=-1;},
  ];
  for(const change of variants) {
    const copy=structuredClone(definition);
    change(copy);
    assert.throws(()=>new Catalog(copy),InputError);
  }
});

test("生成的交换包在输出前经过同一接收规则，原题名可逐字节读回",async()=>{
  const {catalog,batches}=await samples();
  const copy=structuredClone(batches);
  copy[0].entries[0].title="图册 <河流> & \"岸\"";
  const output=exportMaterials(copy,catalog);
  const result=load(output.data,catalog,1);
  assert.equal(result.books()[0].title,copy[0].entries[0].title);
  assert.equal(output.records,3);
  assert.match(output.data.toString(),/&lt;河流&gt; &amp; &quot;岸&quot;/);
  copy[0].entries[2].copies=99;
  assert.throws(()=>exportMaterials(copy,catalog),/可发份数不足/);
  assert.throws(()=>exportMaterials([],catalog),/1到4000/);
});

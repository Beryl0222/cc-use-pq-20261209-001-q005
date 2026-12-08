import assert from "node:assert/strict";
import test from "node:test";
import { appendFile,readFile,readdir } from "node:fs/promises";
import { join } from "node:path";
import { availability,flows,reportWindow } from "../src/flows.js";
import { certify,currentEvidence,proofList,selectionFor,verify } from "../src/evidence.js";
import { plan,readDemands,siteReport,statusOption,ticketReport } from "../src/dispatch.js";
import { compareReads,readSmall,reportFingerprint,scanFile } from "../src/recovery.js";
import { inspect,inventory,receipts,sources,trace } from "../src/reports.js";
import { tallyFrom,reconcile } from "../src/reconcile.js";
import { writeOutput } from "../src/output.js";
import { batch,book,load,move,place,samples,temp } from "./fixtures.js";

test("写入损坏尾部后报告仍能找回最后一次交接",async()=>{
  const {catalog,material}=await samples();
  await temp(async path=>{
    const file=await place(path,"live",material);
    const original=await scanFile(file,catalog,119);
    await appendFile(file,'<batch source="donor" id="broken" edition="3" date="2026-12-09">');
    await assert.rejects(scanFile(file,catalog,5),/完整收尾/);
    const a=await scanFile(file,catalog,1,true);
    const b=await scanFile(file,catalog,4096,true);
    assert.equal(a.committed,original.committed);
    assert.equal(a.fault?.code,"open_batch");
    assert.equal(a.ledger.history().length,3);
    assert.notEqual(a.digest,original.digest);
    assert.equal(reportFingerprint(a),reportFingerprint(b));
    const result=await compareReads(file,catalog,[1,23,999]);
    assert.equal(result.match,true);
    assert.deepEqual(new Set(result.results.map(row=>row.fault?.code)),new Set(["open_batch"]));
    await assert.rejects(compareReads(file,catalog,[1,1]),/不同/);
    await assert.rejects(scanFile(file,catalog,0),/超出/);
  });
});

test("接收点的库存报告区分实收和仍在途，未撤销占用受余额约束",async()=>{
  const {catalog,material}=await samples();
  const ledger=load(material,catalog);
  const sun=siteReport(ledger,"sun");
  const summary=sun.summary.find(item=>item.language==="zh");
  assert.deepEqual(summary,{language:"zh",limit:6,reservations:4,received:2,pending:2,remaining:2});
  assert.deepEqual(sun.waiting.map(row=>[row.ticket,row.status,row.pending]),[["First","partial",2]]);
  assert.equal(siteReport(ledger,"river").waiting.length,0);
  assert.throws(()=>siteReport(ledger,"nowhere"),/未登记/);
  const report=inspect({ledger,bytes:material.length,consumed:material.length,committed:1,digest:"hash",fault:null});
  assert.equal(report.reservations.partial,1);
  const [donor,local]=sources(ledger);
  assert.equal(donor.source,"donor");
  assert.equal(donor.inTransit,2);
  assert.equal(local.copies,4);
});

test("调拨建议按约束紧度全局共享库存，先保障唯一合格版本，并报告空间与货源限制",async()=>{
  const {catalog,material}=await samples();
  const ledger=load(material,catalog);
  const result=plan(ledger,readDemands([
    {site:"river",language:"km",maximum:5,minimumEdition:1,preferred:["Garden"]},
    {site:"sun",language:"km",maximum:4,minimumEdition:1,preferred:["Garden"]},
    {site:"sun",language:"zh",maximum:5,minimumEdition:3,preferred:["Myths"]},
  ]));
  // 太阳站点 km 只有 donor 的 Garden 合格（local 未授权），约束最紧先锁定 3 份；
  // 河畔可改用 local 的 4 份并补 donor 剩余 1 份，不再因输入顺序抢走唯一货源。
  assert.deepEqual(result[0].proposed.map(x=>[x.source,x.copies]),[["donor",1],["local",4]]);
  assert.equal(result[0].allocated,5);
  assert.deepEqual(result[1].proposed.map(x=>[x.source,x.edition,x.copies]),[["donor",1,3]]);
  assert.equal(result[1].shortOfStock,0);
  assert.equal(result[1].constrainedBySpace,1);
  assert.equal(result[1].status,"fulfilled");
  assert.equal(result[2].shortOfStock,2);
  assert.equal(result[2].constrainedBySpace,3);
  assert.deepEqual(result[2].proposed,[]);
  assert.equal(result[2].status,"unfulfilled");
  assert.ok(result[2].reasons.some(row=>row.code==="edition_not_qualified"));
  assert.throws(()=>readDemands([{site:"sun",language:"zh",maximum:3,minimumEdition:1,preferred:["A","A"]}]),/重复/);
  assert.equal(ledger.tickets().length,1);
});

test("同一批需求打乱读取顺序后选择口径逐行稳定，且库存配额不超发",async()=>{
  const {catalog,material}=await samples();
  const demands=[
    {site:"river",language:"km",maximum:5,minimumEdition:1,preferred:["Garden"]},
    {site:"sun",language:"km",maximum:4,minimumEdition:1,preferred:["Garden"]},
    {site:"sun",language:"zh",maximum:5,minimumEdition:3,preferred:["Myths"]},
  ];
  const view=(rows:ReturnType<typeof plan>)=>rows
    .map(row=>[row.site+"/"+row.language,row.proposed.map(x=>[x.source,x.sku,x.edition,x.copies])] as const)
    .sort((a,b)=>a[0]<b[0]?-1:Number(a[0]>b[0]));
  const canonical=view(plan(load(material,catalog),readDemands(demands)));
  for(const perm of [
    [demands[2],demands[1],demands[0]],
    [demands[1],demands[0],demands[2]],
    [demands[0],demands[2],demands[1]],
  ]) {
    const shuffled=view(plan(load(material,catalog),readDemands(perm)));
    assert.deepEqual(shuffled,canonical);
  }
});

test("分页检查筛选条件，交班回执按标识非到达顺序排序",async()=>{
  const {catalog}=await samples();
  const ledger=load(batch("ABC",1,book()+move("send","Z",2)+move("send","A",3)+move("receive","Z",1)),catalog);
  const a=ticketReport(ledger,{limit:1,site:"sun"});
  assert.equal(a.entries[0].ticket,"A");
  assert.equal(a.next,"sun/donor/A");
  const b=ticketReport(ledger,{limit:1,site:"sun",after:a.next!});
  assert.equal(b.entries[0].ticket,"Z");
  assert.equal(b.entries[0].status,"partial");
  assert.equal(b.next,null);
  const partial=statusOption("partial");
  assert.deepEqual(ticketReport(ledger,{limit:12,status:partial}).entries.map(x=>x.ticket),["Z"]);
  assert.throws(()=>ticketReport(ledger,{limit:12,status:partial,after:a.next!}),/不属于/);
  assert.throws(()=>statusOption("working"),/无效/);
  assert.equal(inventory(ledger,{language:"zh",onlyAvailable:true})[0].onHand,2);
});

test("受理收据的页标按原流顺序，不因筛掉其他来源而复用页标",async()=>{
  const {catalog,material}=await samples();
  const ledger=load(material,catalog);
  const a=receipts(ledger,{after:0,limit:1,source:"local"});
  assert.equal(a.page[0].sequence,3);
  assert.equal(a.next,null);
  const b=receipts(ledger,{after:1,limit:1,source:"donor"});
  assert.equal(b.page[0].sequence,2);
  assert.equal(b.next,2);
  assert.deepEqual(receipts(ledger,{after:2,limit:1,source:"donor"}).page,[]);
  assert.throws(()=>receipts(ledger,{after:4,limit:1}),/超出/);
});

test("定位解析证据时按源字节范围核对批次及相关书目",async()=>{
  const {catalog,material}=await samples();
  await temp(async path=>{
    const file=await place(path,"origin",material);
    const data=await scanFile(file,catalog,127);
    const book=currentEvidence(data.ledger,"donor","Myths","zh");
    const evidence=await proofList(file,data,[book.proof]);
    assert.equal(evidence[0].raw,"山谷 &amp; 河流");
    assert.match(evidence[0].checksum,/^[a-f0-9]{64}$/);
    const back=trace(data.ledger,book.proof.bytes);
    assert.deepEqual(back.books.map(row=>row.sku),["Myths"]);
    assert.equal(back.tickets.length,0);
    assert.deepEqual(back.batches.map(row=>row.batch),["Winter"]);
    await appendFile(file," ");
    await assert.rejects(proofList(file,data,[book.proof]),/大小已变化/);
  });
});

test("已留档证明固定原件和登记出来的回执，调整条目无法通过复算",async()=>{
  const {catalog,material}=await samples();
  await temp(async dir=>{
    const file=await place(dir,"data",material);
    const parsed=await scanFile(file,catalog,402);
    const selection=selectionFor({source:"donor",sku:"Myths",language:"zh",receipts:[{source:"donor",ticket:"First"}]});
    const proof=await certify(file,parsed,selection);
    assert.equal(proof.remaining,3);
    assert.equal(proof.evidence.length,4);
    assert.deepEqual(await verify(file,parsed,proof),{verified:true,seal:proof.seal,evidence:4});
    await assert.rejects(verify(file,parsed,{...proof,remaining:4}),/证明内容/);
    await assert.rejects(verify(file,parsed,{...proof,seal:"old"}),/无法重算/);
    const other=await place(dir,"other",Buffer.concat([material,Buffer.from("\n")]));
    await assert.rejects(verify(other,await scanFile(other,catalog,6),proof),/文件不一致/);
    const different=selectionFor({...selection,sku:"Garden",language:"km"});
    await assert.rejects(certify(file,parsed,different),/不属于/);
  });
});

test("盘点按回执和语种核对多个书架，区分多报、错书屋及待点收",async()=>{
  const {catalog}=await samples();
  const data=batch("A",1,book()+move("send","A",3)+move("send","B",2)+move("receive","A",2)
    +move("send","R",1,"river")+move("receive","R",1,"river"));
  const ledger=load(data,catalog);
  const row={shelf:"First",source:"donor",ticket:"A",language:"zh",received:1};
  const tally=tallyFrom({site:"sun",counts:[row,
    {...row,shelf:"Second",received:2},{...row,ticket:"R"},{...row,ticket:"Missing"}]});
  const result=reconcile(ledger,tally);
  assert.equal(result.totals.over,1);
  assert.equal(result.totals.awaiting,1);
  assert.equal(result.totals.outside_site,1);
  assert.equal(result.totals.unknown,1);
  assert.equal(result.rows.find(r=>r.ticket==="R")?.proof,null);
  assert.throws(()=>tallyFrom({site:"sun",counts:[row,row]}),/重复/);
  assert.equal(reconcile(ledger,tallyFrom({site:"sun",counts:[{...row,language:"km"}]})).totals.language_mismatch,1);
  assert.equal(reconcile(ledger,tallyFrom({site:"sun",counts:[]})).totals.short,1);
});

test("分来源路线统计、余量说明和连续版次核查各自反映坐标",async()=>{
  const {catalog,material}=await samples();
  const ledger=load(material,catalog);
  const report=flows(ledger,{site:"sun",source:"donor",language:"zh"});
  assert.deepEqual(report.summary,{dispatched:5,returned:1,received:2,inTransit:2,open:1});
  assert.equal(report.routes[0].tickets,1);
  assert.deepEqual(flows(ledger,{site:"river"}).routes,[]);
  assert.throws(()=>flows(ledger,{source:"nowhere"}),/未登记/);
  const stock=availability(ledger,"sun","Garden","km");
  assert.equal(stock.possible,3);
  assert.deepEqual(stock.sources.map(item=>item.route),["open","excluded"]);
  const range=reportWindow(ledger,"donor",1,7);
  assert.equal(range.verified,2);
  assert.deepEqual(range.gaps,[{first:3,last:7}]);
  assert.throws(()=>reportWindow(ledger,"donor",4,2),/版次/);
});

test("写报告不覆盖已存在的文件，拒绝超大或非 UTF-8 配置",async()=>{
  await temp(async dir=>{
    const file=join(dir,"report");
    await writeOutput(file,{created:true});
    await assert.rejects(writeOutput(file,{created:false}),/尚未存在/);
    assert.equal(await readFile(file,"utf8"),'{\n  "created": true\n}\n');
    assert.deepEqual(await readdir(dir),["report"]);
    assert.deepEqual(await readSmall(file,100),{created:true});
    await assert.rejects(readSmall(file,3),/过大/);
    await assert.rejects(readSmall(await place(dir,"invalid",Uint8Array.of(0xc1)),30),/无法解析/);
  });
});

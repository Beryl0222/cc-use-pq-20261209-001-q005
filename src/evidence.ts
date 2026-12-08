import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { identifier,language,whole } from "./exchange.js";
import { type Ledger, type Reference } from "./ledger.js";
import { requireInput } from "./markup.js";
import { readAt, type ReadReport } from "./recovery.js";

function sha(value: Uint8Array | string) {
  return createHash("sha256").update(value).digest("hex");
}

export function currentEvidence(ledger: Ledger, source: string, sku: string, locale: string) {
  const book=ledger.books().find(row=>row.source===source && row.sku===sku && row.language===locale);
  requireInput(book,"book",0,"找不到此来源、书号及语种的原始材料");
  return book;
}

export function receiptEvidence(ledger:Ledger,source:string,ticket:string) {
  const found=ledger.tickets().find(row=>row.source===source && row.ticket===ticket);
  requireInput(found,"ticket",0,"找不到此来源的调拨回执");
  return found;
}

async function readProof(path:string,reference:Reference,knownSize:number){
  const file=await open(path,constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const original=await file.stat();
    requireInput(original.isFile() && original.size===knownSize,"evidence_size",0,"原件大小已变化");
    const bytes=await readAt(file,reference.bytes.from,reference.bytes.to);
    const after=await file.stat();
    requireInput(after.size===original.size && after.mtimeMs===original.mtimeMs,
      "evidence_changed",reference.bytes.from,"回读过程中原件发生变化");
    return {reference,checksum:sha(bytes),raw:new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes)};
  } finally {
    await file.close();
  }
}

export function proofList(path:string,report:ReadReport,references:Reference[]) {
  return Promise.all(references.map(item=>readProof(path,item,report.bytes)));
}

interface ReceiptRef {
  source: string;
  ticket: string;
}

interface Selection {
  source: string;
  sku: string;
  language: string;
  receipts: ReceiptRef[];
}

function strict(value:unknown,fields:string[],at:number):Record<string,unknown> {
  requireInput(value && typeof value==="object" && !Array.isArray(value),"certificate",at,"证明需要结构化对象");
  const row=value as Record<string,unknown>;
  requireInput(Object.keys(row).length===fields.length && fields.every(key=>Object.hasOwn(row,key)),
    "certificate",at,"证明字段不符");
  return row;
}

export function selectionFor(value:unknown):Selection {
  const row=strict(value,["source","sku","language","receipts"],0);
  requireInput(Array.isArray(row.receipts) && row.receipts.length<=20,"certificate",0,"证明回执数量超出范围");
  const receipts=row.receipts.map((item,index)=>{
    const x=strict(item,["source","ticket"],index);
    return {source:identifier(x.source,"source",index),ticket:identifier(x.ticket,"ticket",index)};
  });
  const keys=new Set(receipts.map(item=>item.source+"/"+item.ticket));
  requireInput(keys.size===receipts.length,"certificate",0,"回执重复选择");
  return {source:identifier(row.source,"source",0),sku:identifier(row.sku,"sku",0),
    language:language(row.language,0),receipts};
}

export async function certify(path:string,report:ReadReport,selection:Selection) {
  const item=currentEvidence(report.ledger,selection.source,selection.sku,selection.language);
  const references=[item.proof];
  const tickets=[];
  for(const x of selection.receipts) {
    const chosen=receiptEvidence(report.ledger,x.source,x.ticket);
    requireInput(chosen.sku===item.sku && chosen.language===item.language && chosen.source===item.source,
      "certificate_ticket",chosen.proof.bytes.from,"回执不属于所选来源的书目");
    tickets.push({site:chosen.site,ticket:chosen.ticket,received:chosen.received,total:chosen.total,cancelled:chosen.cancelled});
    references.push(chosen.proof,...chosen.actions);
  }
  const material=await proofList(path,report,references);
  const result={
    schema:1, selection, input:{bytes:report.bytes,digest:report.digest},
    remaining:item.total-item.dispatched,edition:item.edition,tickets,
    evidence:material.map(({reference,checksum})=>({reference,checksum})),
  };
  return {...result,seal:sha(JSON.stringify(result))};
}

export async function verify(path:string,report:ReadReport,value:unknown) {
  const root=strict(value,["schema","selection","input","remaining","edition","tickets","evidence","seal"],0);
  requireInput(root.schema===1,"certificate",0,"记录的证明版本不受支持");
  const input=strict(root.input,["bytes","digest"],0);
  requireInput(whole(input.bytes,0,64*1024*1024,"size",0)===report.bytes && input.digest===report.digest,
    "certificate_input",0,"书目原件和当时登记的文件不一致");
  const recreated=await certify(path,report,selectionFor(root.selection));
  requireInput(root.seal===recreated.seal,"certificate_seal",0,"登记、库存或出处无法重算为相同结果");
  requireInput(JSON.stringify(root)===JSON.stringify(recreated),"certificate_body",0,"保存的证明内容存在差异");
  return {verified:true,seal:recreated.seal,evidence:recreated.evidence.length};
}

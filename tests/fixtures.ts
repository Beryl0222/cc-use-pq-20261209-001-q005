import { mkdtemp,readFile,rm,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../src/catalog.js";
import { Exchange } from "../src/exchange.js";
import { Ledger } from "../src/ledger.js";
import { Scanner,type Token } from "../src/markup.js";
import { exportMaterials } from "../src/writer.js";

export async function samples() {
  const definition=JSON.parse(await readFile("samples/catalog.json","utf8"));
  const batches=JSON.parse(await readFile("samples/material.json","utf8"));
  const catalog=new Catalog(definition);
  return {definition,batches,catalog,material:exportMaterials(batches,catalog).data};
}

export function scan(source:Uint8Array,chunks:number[]) {
  const scanner=new Scanner();
  const report:Token[]=[];
  let prior=0;
  for(const stop of [...chunks,source.length]) {
    scanner.push(source.subarray(prior,stop), token=>report.push(token));
    prior=stop;
  }
  scanner.finish(token=>report.push(token));
  return report;
}

export function load(data:string|Uint8Array,catalog:Catalog,width=1000) {
  const bytes=typeof data==="string"?Buffer.from(data):data;
  const ledger=new Ledger(catalog);
  const scanner=new Scanner();
  const exchange=new Exchange(row=>ledger.accept(row));
  for(let offset=0;offset<bytes.length;offset+=width){
    scanner.push(bytes.subarray(offset,offset+width),row=>exchange.step(row));
  }
  scanner.finish(row=>exchange.step(row));
  exchange.finish(bytes.length);
  return ledger;
}

export function batch(id:string,edition:number,lines:string,source="donor",day="2026-12-05") {
  return '<batch source="'+source+'" id="'+id+'" edition="'+edition+'" date="'+day+'">'+lines+"</batch>";
}

export function book(sku="Myths",locale="zh",copies=7,edition=2,title="小书 &amp; 大象") {
  return '<book sku="'+sku+'" language="'+locale+'" copies="'+copies+'" edition="'+edition+'">'+title+"</book>";
}

export function move(kind:string,ticket:string,copies:number,site="sun",locale="zh",sku="Myths") {
  return "<"+kind+' sku="'+sku+'" language="'+locale+'" site="'+site+'" ticket="'+ticket+'" copies="'+copies+'"/>';
}

export async function temp<T>(fn:(dir:string)=>Promise<T>) {
  const dir=await mkdtemp(join(tmpdir(),"rooms-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}

export async function place(dir:string,name:string,content:string|Uint8Array) {
  const path=join(dir,name);
  await writeFile(path,content);
  return path;
}

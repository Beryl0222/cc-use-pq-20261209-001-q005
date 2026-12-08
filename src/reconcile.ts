import { type Ledger, type Ticket } from "./ledger.js";
import { identifier, language, whole } from "./exchange.js";
import { requireInput } from "./markup.js";

interface Count {
  shelf: string;
  language: string;
  source: string;
  ticket: string;
  received: number;
}

interface Tally {
  site:string;
  counts:Count[];
}

function tallyObject(input:unknown,keys:string[],at:number):Record<string,unknown> {
  requireInput(input && typeof input==="object" && !Array.isArray(input),"tally",at,"盘点需要登记对象");
  const row=input as Record<string,unknown>;
  requireInput(Object.keys(row).length===keys.length && keys.every(key=>Object.hasOwn(row,key)),
    "tally",at,"盘点材料字段不符");
  return row;
}

function readCount(value: unknown, at:number): Count {
  const data=tallyObject(value,["shelf","language","source","ticket","received"],at);
  return {shelf:identifier(data.shelf,"shelf",at),language:language(data.language,at),
    source:identifier(data.source,"source",at),ticket:identifier(data.ticket,"ticket",at),
    received:whole(data.received,0,3000,"received",at)};
}

function key(row: {source:string;ticket:string}) {
  return row.source+"/"+row.ticket;
}

export function tallyFrom(input:unknown): Tally {
  const row=tallyObject(input,["site","counts"],0);
  requireInput(Array.isArray(row.counts) && row.counts.length<=24000,"tally",0,"单次书屋登记超出上限");
  const counts=row.counts.map(readCount);
  const labels=counts.map(item=>key(item)+"/"+item.shelf);
  requireInput(new Set(labels).size===labels.length,"tally_repeat",0,"同一回执在同一书架不得重复登记");
  return {site:identifier(row.site,"site",0),counts};
}

type Outcome = "matched" | "outside_site" | "unknown" | "language_mismatch" | "short" | "over" | "awaiting";

interface Finding {
  source:string;
  ticket:string;
  language:string;
  committed:number;
  onShelf:number;
  shelves:string[];
  outcome:Outcome;
  proof:Ticket["proof"] | null;
}

function variance(t:Ticket | undefined,site:string,rows:Count[]):Finding {
  const defaults=rows[0];
  const onShelf=rows.reduce((n,item)=>n+item.received,0);
  const shelves=rows.map(item=>item.shelf).sort();
  if (!t) return {source:defaults.source,ticket:defaults.ticket,language:defaults.language,
    committed:0,onShelf,shelves,outcome:"unknown",proof:null};
  const base={source:t.source,ticket:t.ticket,language:t.language,
    committed:t.received,onShelf,shelves,proof:t.site===site?t.proof:null};
  if (t.site!==site) return {...base, outcome:"outside_site"};
  if (rows.some(item=>item.language!==t.language)) return {...base,outcome:"language_mismatch"};
  if (rows.length===0 && t.received===0 && t.total>t.cancelled) return {...base,outcome:"awaiting"};
  const difference=onShelf-t.received;
  return {...base,outcome:difference===0?"matched":difference>0?"over":"short"};
}

export function reconcile(ledger:Ledger,tally:Tally) {
  requireInput(ledger.catalog.site(tally.site),"site",0,"找不到盘点目标书屋");
  const selected=new Map(ledger.tickets().map(ticket=>[key(ticket),ticket]));
  const counts=new Map<string,Count[]>();
  for(const row of tally.counts) {
    const id=key(row);
    const group=counts.get(id) ?? [];
    group.push(row);
    counts.set(id,group);
  }
  for(const [id,row] of selected) {
    if(row.site===tally.site && !counts.has(id)) counts.set(id,[]);
  }
  const rows=[...counts.keys()].sort().map(id=>variance(selected.get(id),tally.site,counts.get(id)!));
  const totals:Record<Outcome,number>={matched:0,outside_site:0,unknown:0,language_mismatch:0,short:0,over:0,awaiting:0};
  for(const row of rows) totals[row.outcome]++;
  return {site:tally.site,rows,totals};
}

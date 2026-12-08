import { type Ledger, type Stock, type Ticket } from "./ledger.js";
import { type Bytes, requireInput } from "./markup.js";
import { whole } from "./exchange.js";
import { ticketStatus } from "./dispatch.js";
import type { ReadReport } from "./recovery.js";

function intersect(a: Bytes,b: Bytes): boolean {
  return a.from < b.to && a.to > b.from;
}

export function trace(ledger: Ledger,span: Bytes) {
  const batches=ledger.history().filter(row=>intersect(row.bytes,span));
  const books=ledger.books().filter(row=>intersect(row.proof.bytes,span));
  const tickets=[];
  for(const ticket of ledger.tickets()) {
    const operations=[ticket.proof,...ticket.actions].filter(row=>intersect(row.bytes,span));
    if(operations.length) tickets.push({source:ticket.source,ticket:ticket.ticket,operations});
  }
  return {span,batches,books,tickets};
}

function inventoryRow(row:Stock) {
  return {
    source:row.source, sku:row.sku, language:row.language,
    title:row.title,edition:row.edition,total:row.total,
    reserved:row.dispatched,onHand:row.total-row.dispatched,proof:row.proof,
  };
}

export function inventory(ledger:Ledger,options:{source?:string;language?:string;onlyAvailable?:boolean}) {
  if(options.source) ledger.catalog.source(options.source,0);
  const rows=ledger.books().filter(row=>(!options.source || row.source===options.source) &&
    (!options.language || row.language===options.language) &&
    (!options.onlyAvailable || row.total>row.dispatched));
  rows.sort((a,b)=>{
    const x=[a.language,a.source,a.sku].join("/");
    const y=[b.language,b.source,b.sku].join("/");
    return x<y?-1:Number(x>y);
  });
  return rows.map(inventoryRow);
}

interface Counters {
  accepted: number;
  duplicates: number;
  cancelled: number;
  recentEdition: number | null;
  books: number;
  copies: number;
  reserved: number;
  dispatched: number;
  received: number;
  withdrawn: number;
}

function counters():Counters {
  return {accepted:0,duplicates:0,cancelled:0,recentEdition:null,
    books:0,copies:0,reserved:0,dispatched:0,received:0,withdrawn:0};
}

function applyBook(row:Stock,data:Counters) {
  data.books++;
  data.copies+=row.total;
  data.reserved+=row.dispatched;
}

function applyTicket(row:Ticket,data:Counters) {
  data.dispatched+=row.total;
  data.received+=row.received;
  data.withdrawn+=row.cancelled;
}

export function sources(ledger:Ledger) {
  const groups=new Map<string,Counters>();
  function bucket(source:string) {
    const existing=groups.get(source);
    if(existing) return existing;
    const item=counters();
    groups.set(source,item);
    return item;
  }
  for(const item of ledger.history()) {
    const row=bucket(item.source);
    if(item.outcome==="duplicate") row.duplicates++;
    else {
      row.recentEdition=item.edition;
      if(item.outcome==="accepted") row.accepted++;
      else row.cancelled++;
    }
  }
  for(const row of ledger.books()) applyBook(row,bucket(row.source));
  for(const row of ledger.tickets()) applyTicket(row,bucket(row.source));
  return [...groups.entries()].sort(([a],[b])=>a<b?-1:Number(a>b)).map(([source,row])=>{
    if(row.reserved!==row.dispatched-row.withdrawn) throw new Error("来源调拨数量未对平");
    return {source,...row,inTransit:row.reserved-row.received,available:row.copies-row.reserved};
  });
}

export function receipts(ledger: Ledger, options:{after:number;limit:number;source?:string}) {
  const all=ledger.history();
  const limit=whole(options.limit,1,100,"limit",0);
  let next=whole(options.after,0,all.length,"after",0);
  const page=[];
  while(next<all.length && page.length<limit) {
    const row=all[next++];
    if(options.source && options.source!==row.source) continue;
    page.push({sequence:next,...row});
  }
  return {page,next:next<all.length?next:null};
}

export function inspect(report:ReadReport) {
  const details=report.ledger.tickets();
  const byStatus={in_transit:0, partial:0,completed:0,withdrawn:0};
  for(const row of details) byStatus[ticketStatus(row)]++;
  return {
    fault:report.fault,
    consumed:report.consumed,
    committed:report.committed,
    bytes:report.bytes,
    fingerprint:report.digest,
    summary:sources(report.ledger),
    reservations:byStatus,
  };
}

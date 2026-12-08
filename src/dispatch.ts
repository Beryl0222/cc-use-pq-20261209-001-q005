import { type Ledger, type Stock, type Ticket } from "./ledger.js";
import { identifier, language, whole } from "./exchange.js";
import { requireInput } from "./markup.js";

export type TicketStatus = "in_transit" | "partial" | "completed" | "withdrawn";
export interface Demand {
  site: string;
  language: string;
  maximum: number;
  minimumEdition: number;
  preferred: string[];
}

function pending(ticket: Ticket) {
  return ticket.total-ticket.cancelled-ticket.received;
}

export function ticketStatus(ticket: Ticket): TicketStatus {
  if (pending(ticket) === 0) return ticket.received > 0 ? "completed" : "withdrawn";
  return ticket.received ? "partial" : "in_transit";
}

const order=(left:string,right:string)=>left<right?-1:Number(left>right);
const byTicket=(left:Ticket,right:Ticket)=>order(left.site,right.site) || order(left.source,right.source) || order(left.ticket,right.ticket);

export function siteReport(ledger: Ledger, id: string) {
  const site = ledger.catalog.site(id);
  requireInput(site,"site",0,"未登记的书屋");
  const rows = ledger.tickets().filter(row=>row.site===id).sort(byTicket);
  const summary = [...site.languages.entries()].sort(([a],[b])=>order(a,b)).map(([locale,limit]) => {
    const reservations = ledger.occupancy(id,locale);
    const open = rows.filter(row=>row.language===locale);
    const received = open.reduce((count,item)=>count+item.received,0);
    const notArrived = open.reduce((count,item)=>count+pending(item),0);
    if (reservations !== received+notArrived) throw new Error("账目中书屋使用量与回执不一致");
    return {language:locale,limit,reservations,received,pending:notArrived,remaining:limit-reservations};
  });
  return {site:id,name:site.name,summary,
    waiting:rows.filter(row=>pending(row)>0).map(row=>({
      source:row.source,ticket:row.ticket,sku:row.sku,language:row.language,
      pending:pending(row),status:ticketStatus(row),proof:row.proof,
    }))};
}

export function ticketReport(ledger: Ledger, options: {after?:string;limit:number;site?:string;status?:TicketStatus}) {
  const limit=whole(options.limit,1,200,"page_size",0);
  if (options.site) requireInput(ledger.catalog.site(options.site),"site",0,"未登记的书屋");
  const rows=ledger.tickets().filter(row=>(options.site === undefined || options.site===row.site) &&
    (options.status===undefined || options.status === ticketStatus(row))).sort(byTicket);
  const key=(row:Ticket)=>[row.site,row.source,row.ticket].join("/");
  const last=options.after===undefined ? -1 : rows.findIndex(row=>key(row)===options.after);
  requireInput(options.after===undefined || last>=0,"after",0,"翻页位置不属于当前结果");
  const page=rows.slice(last+1,last+1+limit);
  const next=last+1+page.length<rows.length ? key(page[page.length-1]) : null;
  return {entries:page.map(row=>({...row,pending:pending(row),status:ticketStatus(row)})),next};
}

export function statusOption(value?: string): TicketStatus | undefined {
  const values: TicketStatus[] = ["in_transit","partial","completed","withdrawn"];
  const selected=values.find(status=>status===value);
  requireInput(value===undefined || selected,"status",0,"所选回执状态无效");
  return selected;
}

function readDemand(value: unknown, index:number): Demand {
  requireInput(value && typeof value === "object" && !Array.isArray(value),"demand",index,"需要书目需求对象");
  const row=value as Record<string,unknown>;
  const required=["site","language","maximum","minimumEdition","preferred"];
  requireInput(Object.keys(row).length===required.length && required.every(key=>Object.hasOwn(row,key)),
    "demand",index,"书目需求字段不完整");
  requireInput(Array.isArray(row.preferred) && row.preferred.length<=120,"demand",index,"书目清单过长");
  const preferred=row.preferred.map(entry=>identifier(entry,"sku",index));
  requireInput(new Set(preferred).size===preferred.length,"demand",index,"重复选择同一书目");
  return {site:identifier(row.site,"site",index),language:language(row.language,index),
    maximum:whole(row.maximum,1,3000,"maximum",index),minimumEdition:whole(row.minimumEdition,1,9999,"edition",index),preferred};
}

export function readDemands(value: unknown): Demand[] {
  requireInput(Array.isArray(value) && value.length>0 && value.length<=256,"demand",0,"一次需要 1 到 256 项书目需求");
  const rows=value.map(readDemand);
  requireInput(new Set(rows.map(item=>item.site+"/"+item.language)).size===rows.length,"demand",0,"同点同语种的需求重复");
  return rows;
}

function compareBooks(rank:Map<string,number>,a:Stock,b:Stock): number {
  return (rank.get(a.sku) ?? rank.size) - (rank.get(b.sku) ?? rank.size) ||
    order(a.sku,b.sku) || b.edition-a.edition || order(a.source,b.source);
}

export function plan(ledger:Ledger, demands:Demand[]) {
  const available = new Map(ledger.books().map(row=>[row,row.total-row.dispatched]));
  const output = [];
  for (const request of demands) {
    const {site,language:locale,maximum,minimumEdition,preferred}=request;
    const limit=ledger.catalog.site(site)?.languages.get(locale);
    requireInput(limit!==undefined,"site_language",0,"书屋没有登记此语种");
    const rank=new Map(preferred.map((id,index)=>[id,index]));
    let vacant=Math.min(maximum,limit-ledger.occupancy(site,locale));
    const desired=vacant;
    const choices=[...available.keys()].filter(row=>row.language===locale && row.edition>=minimumEdition &&
      (!preferred.length || rank.has(row.sku)) && ledger.catalog.source(row.source,0).sites.has(site))
      .sort((a,b)=>compareBooks(rank,a,b));
    const proposed=[];
    for(const row of choices) {
      if (!vacant) break;
      const free=available.get(row)!;
      const copies=Math.min(vacant,free);
      if(!copies) continue;
      available.set(row,free-copies);
      vacant-=copies;
      proposed.push({sku:row.sku,language:locale,edition:row.edition,source:row.source,title:row.title,copies,proof:row.proof});
    }
    output.push({site,language:locale,requested:maximum,capacity:desired,proposed,
      constrainedBySpace:maximum-desired,shortOfStock:vacant});
  }
  return output;
}

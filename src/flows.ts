import { type Ledger,type Stock,type Ticket } from "./ledger.js";
import { requireInput } from "./markup.js";

interface ShippingLine {
  source:string;
  site:string;
  language:string;
  dispatched:number;
  inTransit:number;
  received:number;
  returned:number;
  tickets:number;
  open:number;
}

function initial(source:string,site:string,language:string):ShippingLine {
  return {source,site,language,dispatched:0,inTransit:0,received:0,returned:0,tickets:0,open:0};
}

function count(ticket:Ticket,group:ShippingLine) {
  const outstanding=ticket.total-ticket.cancelled-ticket.received;
  requireInput(outstanding>=0,"ledger_reconcile",ticket.proof.bytes.from,"回执剩余数量不能为负数");
  group.dispatched+=ticket.total;
  group.returned+=ticket.cancelled;
  group.received+=ticket.received;
  group.inTransit+=outstanding;
  group.tickets++;
  if(outstanding>0) group.open++;
}

export function flows(ledger:Ledger,filter:{source?:string;site?:string;language?:string}) {
  if(filter.source) ledger.catalog.source(filter.source,0);
  if(filter.site) requireInput(ledger.catalog.site(filter.site),"site",0,"未登记的书屋");
  const groups=new Map<string,ShippingLine>();
  for(const row of ledger.tickets()) {
    if(filter.source && filter.source!==row.source) continue;
    if(filter.site && filter.site!==row.site) continue;
    if(filter.language && filter.language!==row.language) continue;
    const id=[row.source,row.site,row.language].join("/");
    let group=groups.get(id);
    if(!group) {
      group=initial(row.source,row.site,row.language);
      groups.set(id,group);
    }
    count(row,group);
  }
  const routes=[...groups.keys()].sort().map(id=>groups.get(id)!);
  const summary=routes.reduce((total,row)=>({
    dispatched:total.dispatched+row.dispatched,
    returned:total.returned+row.returned,
    received:total.received+row.received,
    inTransit:total.inTransit+row.inTransit,
    open:total.open+row.open,
  }),{dispatched:0,returned:0,received:0,inTransit:0,open:0});
  return {routes,summary};
}

interface Availability {
  source:string;
  current:number;
  reserved:number;
  route: "open" | "no_space" | "no_stock" | "excluded";
  edition:number;
}

function sourceState(ledger:Ledger,site:string,row:Stock,room:number):Availability{
  const id=row.source;
  const source=ledger.catalog.source(id,0);
  const inScope=source.sites.has(site)&&source.languages.has(row.language);
  const books=row.total-row.dispatched;
  const route=!inScope?"excluded":room===0?"no_space":books===0?"no_stock":"open";
  return {source:id,current:books,reserved:row.dispatched,route,edition:row.edition};
}

export function availability(ledger:Ledger,site:string,sku:string,locale:string) {
  const destination=ledger.catalog.site(site);
  requireInput(destination,"site",0,"未登记的书屋");
  const limit=destination.languages.get(locale);
  requireInput(limit!==undefined,"site_language",0,"此书屋未登记所选语种");
  const room=limit-ledger.occupancy(site,locale);
  const rows=ledger.books().filter(row=>row.sku===sku && row.language===locale)
    .map(row=>sourceState(ledger,site,row,room)).sort((a,b)=>a.source<b.source?-1:Number(a.source>b.source));
  const qualified=rows.filter(row=>row.route==="open").reduce((count,row)=>count+row.current,0);
  return {site,sku,language:locale,limit,room,possible:Math.min(room,qualified),sources:rows};
}

export function reportWindow(ledger:Ledger,source:string,first:number,last:number) {
  ledger.catalog.source(source,0);
  requireInput(Number.isSafeInteger(first)&&Number.isSafeInteger(last)&&0<first&&last>=first,
    "edition_range",0,"请选择范围内可递增的批次版次");
  const all=ledger.history().filter(item=>item.source===source && item.edition>=first && item.edition<=last);
  const versions=all.filter(item=>item.outcome!=="duplicate").map(item=>item.edition);
  const gaps=[];
  let current=first;
  for(const next of versions){
    if(current<next) gaps.push({first:current,last:next-1});
    current=next+1;
  }
  if(current<=last) gaps.push({first:current,last});
  return {source,first,last,known:all,gaps,verified:versions.length};
}

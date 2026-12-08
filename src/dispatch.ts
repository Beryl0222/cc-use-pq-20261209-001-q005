import { type Ledger, type Ticket } from "./ledger.js";
import { readCandidate, solveCandidates, type CandidateResult, type VersionSpec } from "./allocation.js";
import { identifier, language, whole } from "./exchange.js";
import { requireInput } from "./markup.js";

// 候领批次全局配发能力同时从规划模块导出，便于既有调用方复用。
export {
  ALLOCATION_CALIBER,
  allocateCandidates,
  allocate,
  readCandidates,
  parseCandidates,
  readCandidate,
  solveCandidates,
  planDocument,
  planCandidates,
  comparePrevious,
  assertPlanFeasible,
} from "./allocation.js";
export type {
  AllocationReport,
  AllocationTotals,
  CandidateRequest,
  CandidateResult,
  CandidateStatus,
  AllocationLine,
  AllocationReason,
  VersionSpec,
  ContinuityLine,
} from "./allocation.js";

export type TicketStatus = "in_transit" | "partial" | "completed" | "withdrawn";

/**
 * 一条书目需求。前五个字段是既有需求口径；带月底候领扩展字段时，
 * plan 会按 allocation.ts 的全局候选口径统一选择。
 */
export interface Demand {
  site: string;
  language: string;
  maximum: number;
  minimumEdition: number;
  preferred: string[];
  /** 最低可开份数（0/缺省表示允许部分满足）。 */
  minimumCopies?: number;
  /** 归一化后的可替代版本。 */
  versions?: VersionSpec[];
  /** 交班核对用的稳定登记编号。 */
  id?: string | null;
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

const RICH_DEMAND_KEYS = new Set([
  "id", "key", "code", "name", "registration",
  "minimumCopies", "minCopies", "minimumQuantity", "minQuantity", "minimumOpenCopies",
  "minOpenCopies", "minimum", "min", "need", "want",
  "versions", "alternatives", "choices", "options", "editionOptions",
  "editions", "editionList",
]);

function readDemand(value: unknown, index: number): Demand {
  requireInput(value && typeof value === "object" && !Array.isArray(value), "demand", index, "需要书目需求对象");
  const row = value as Record<string, unknown>;
  const required = ["site", "language", "maximum", "minimumEdition", "preferred"];
  requireInput(required.every(key => Object.hasOwn(row, key)),
    "demand", index, "书目需求字段不完整");
  requireInput(Array.isArray(row.preferred) && row.preferred.length <= 120, "demand", index, "书目清单过长");
  const preferred = row.preferred.map(entry => identifier(entry, "sku", index));
  requireInput(new Set(preferred).size === preferred.length, "demand", index, "重复选择同一书目");
  const demand: Demand = {
    site: identifier(row.site, "site", index),
    language: language(row.language, index),
    maximum: whole(row.maximum, 1, 3000, "maximum", index),
    minimumEdition: whole(row.minimumEdition, 1, 9999, "edition", index),
    preferred,
  };
  // 含月底候领扩展字段时，复用候选归一化与校验（别名、精确版次、最低份数等）。
  if (Object.keys(row).some(key => RICH_DEMAND_KEYS.has(key))) {
    const normalized = readCandidate(row, index);
    if (normalized.id) demand.id = normalized.id;
    if (normalized.minimumCopies > 0) demand.minimumCopies = normalized.minimumCopies;
    demand.versions = normalized.versions;
  }
  return demand;
}

export function readDemands(value: unknown): Demand[] {
  requireInput(Array.isArray(value) && value.length > 0 && value.length <= 256, "demand", 0, "一次需要 1 到 256 项书目需求");
  const rows = value.map(readDemand);
  requireInput(new Set(rows.map(item => item.site + "/" + item.language)).size === rows.length, "demand", 0, "同点同语种的需求重复");
  return rows;
}

/**
 * 调拨建议：同一批需求交给全局候选配发口径（见 allocation.ts）。
 * 选择顺序只由各登记的可用版本、余量与规范键决定，与需求数组的到达顺序
 * 无关；既有调拨承诺占用的库存和站点配额会先被扣减，因此不会产生超发。
 * 返回行与 demands 同序（保留旧的位置约定），并带旧字段
 * requested/capacity/proposed/constrainedBySpace/shortOfStock 以及状态、原因。
 */
export function plan(ledger: Ledger, demands: Demand[]): CandidateResult[] {
  const candidates = demands.map((demand, index) => readCandidate(demand, index));
  const report = solveCandidates(ledger, candidates);
  return demands.map(demand =>
    report.requests.find(row => row.site === demand.site && row.language === demand.language)!);
}

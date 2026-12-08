import { type Ledger, type Reference, type Stock, stockId } from "./ledger.js";
import { identifier, language, whole } from "./exchange.js";
import { requireInput } from "./markup.js";

/**
 * 月底候领批次的全局配发口径。
 *
 * 与旧的“按登记顺序逐个满足”不同，这里先把每一条候领登记归一化为
 * 目的站 + 语种 + 可使用版本（书号/版次/来源）以及最低可开份数，
 * 再在同一批资源上做约束紧度优先的确定性分配：
 *
 * 1. 既有单独调拨承诺已经占用的库存（Stock.dispatched）和站点配额
 *    （Ledger.occupancy，对应 catalog 容量）一律先扣除；
 * 2. 只有登记内容的规范键参与排序，候选数组以任何读取顺序/分块到达，
 *    结果都逐行一致；
 * 3. 任何分配都不得超过来源余量或站点配额；最低可开份数达不到时整单留空并
 *    给出可交班核对的原因，绝不产生超发承诺；
 * 4. 计划是账目的纯查询：回执/新调拨进入交换文件并重扫账本后，重新调用
 *    本函数即得到“仍有可能”的新方案，旧方案不会被直接沿用。
 */

export const ALLOCATION_CALIBER = "canonical-constraint-first-v1";

const MAX_CANDIDATES = 256;
const MAX_VERSIONS = 128;
const MAX_ID = 64;

const compareText = (left: string, right: string): number =>
  left < right ? -1 : Number(left > right);

export type CandidateStatus = "fulfilled" | "partial" | "unfulfilled";

/** 一条可替代版本（或一个精确版次要求）。rank 越小越优先。 */
export interface VersionSpec {
  sku: string;
  language?: string;
  /** 精确版次：库存行的当前版次必须相等。 */
  edition?: number;
  /** 版次下限（与 edition 二选一；缺省回落到登记的 minimumEdition）。 */
  minEdition?: number;
  /** 限定来源。 */
  source?: string;
  rank: number;
}

/** 归一化后的候领登记。 */
export interface CandidateRequest {
  id: string | null;
  site: string;
  language: string;
  /** 最多想领份数（申请上限）。 */
  maximum: number;
  /** 最低可开份数；0 表示允许部分满足。 */
  minimumCopies: number;
  /** 旧口径的版次下限（默认 1）。 */
  minimumEdition: number;
  /** 旧口径的偏好书号顺序。 */
  preferred: string[];
  /** 归一化后的可用版本选项；空数组语义为该语种下任意合格书号。 */
  versions: VersionSpec[];
}

export interface AllocationLine {
  site: string;
  language: string;
  sku: string;
  edition: number;
  source: string;
  title: string;
  copies: number;
  /** 该书号正文在交换原件中的字节范围，供交班回查。 */
  proof: Reference;
  /** 实际采用的版本偏好位次。 */
  rank: number;
}

export interface AllocationReason {
  /** 稳定机器码，便于交班筛选与复算。 */
  code: string;
  /** 中文说明。 */
  message: string;
  scope: "request" | "version";
  site?: string;
  source?: string;
  sku?: string;
  language?: string;
  edition?: number;
  /** 门槛/需求份数。 */
  required?: number;
  /** 当时可用份数。 */
  available?: number;
}

export interface CandidateResult {
  /** 规范分配顺序中的序号（从 0 开始），与到达顺序无关。 */
  sequence: number;
  id: string | null;
  site: string;
  siteName: string;
  language: string;
  /** 申请上限（兼容旧 plan 输出的 requested）。 */
  requested: number;
  maximum: number;
  minimumCopies: number;
  minimumEdition: number;
  /** 站点该语种的登记配额上限。 */
  quotaLimit: number;
  /** 既有调拨承诺已占用的站点配额。 */
  occupancy: number;
  /** 配额剩余 = quotaLimit - occupancy。 */
  quotaRoom: number;
  /** 本次可争取的目标份数 = min(maximum, quotaRoom)（旧输出的 capacity）。 */
  capacity: number;
  target: number;
  proposed: AllocationLine[];
  allocated: number;
  status: CandidateStatus;
  /** 因站点配额上限而放弃的申请量 = maximum - target（旧字段）。 */
  constrainedBySpace: number;
  /** 目标中仍未落实的份数 = target - allocated（旧字段 shortOfStock）。 */
  shortOfStock: number;
  /** 最低可开份数的缺口；达到门槛为 0。 */
  minimumShortfall: number;
  reasons: AllocationReason[];
}

export interface AllocationTotals {
  candidates: number;
  fulfilled: number;
  partial: number;
  unfulfilled: number;
  copies: number;
  lines: number;
}

export interface AllocationReport {
  schema: 1;
  caliber: typeof ALLOCATION_CALIBER;
  /** 结果只依赖登记内容与账目，不依赖数组顺序或读取分块。 */
  orderStable: true;
  totals: AllocationTotals;
  /** 按约束紧度规范排序的逐条结果。 */
  requests: CandidateResult[];
  /** 展平并按目的站/版本规范排序的配发明细，供交班核对。 */
  allocations: AllocationLine[];
}

interface Hit {
  row: Stock;
  rank: number;
  key: string;
}

interface WorkingRequest {
  candidate: CandidateRequest;
  index: number;
  limit: number;
  occupancy: number;
  room: number;
  target: number;
  hits: Hit[];
  viableCount: number;
  supply: number;
}

function asObject(value: unknown, at: number, label: string): Record<string, unknown> {
  requireInput(value && typeof value === "object" && !Array.isArray(value),
    "candidate", at, `${label}需要登记对象`);
  return value as Record<string, unknown>;
}

function pick(row: Record<string, unknown>, names: readonly string[]): unknown {
  for (const name of names) {
    if (Object.hasOwn(row, name) && row[name] !== undefined) return row[name];
  }
  return undefined;
}

function optionalNumber(value: unknown, min: number, max: number, name: string, at: number,
  fallback: number): number {
  return value === undefined ? fallback : whole(value, min, max, name, at);
}

function readId(value: unknown, at: number): string | null {
  if (value === undefined || value === null) return null;
  requireInput(typeof value === "string" && value.trim().length > 0 &&
    Array.from(value.trim()).length <= MAX_ID && !/[\r\n\t]/.test(value),
    "candidate_id", at, "候领登记编号不合法");
  return value.trim();
}

/** 解析单个版本选项；接受字符串书号、裸版次号（配合登记的首选书号）或结构化说明。 */
function readVersionSpecs(value: unknown, at: number, fallbackFloor: number,
  fallbackSku = "*"): VersionSpec[] {
  if (value === undefined) return [];
  requireInput(Array.isArray(value) && value.length <= MAX_VERSIONS,
    "candidate_versions", at, "可替代版次清单过长");
  const specs: VersionSpec[] = [];
  value.forEach((item) => {
    const baseRank = specs.length;
    if (typeof item === "string") {
      specs.push({sku: identifier(item, "sku", at), minEdition: fallbackFloor, rank: baseRank});
      return;
    }
    if (typeof item === "number") {
      specs.push({sku: fallbackSku, edition: whole(item, 1, 9999, "edition", at), rank: baseRank});
      return;
    }
    const row = asObject(item, at, "版本选项");
    const sku = identifier(pick(row, ["sku", "book", "skuId", "bookId"]), "sku", at);
    const localeValue = pick(row, ["language", "lang", "locale"]);
    const locale = localeValue === undefined ? undefined : language(localeValue, at);
    const sourceValue = pick(row, ["source", "from", "origin"]);
    const source = sourceValue === undefined ? undefined
      : identifier(sourceValue, "source", at);
    const rankValue = pick(row, ["rank", "priority", "preference", "order", "weight"]);
    const rank = rankValue === undefined ? baseRank
      : whole(rankValue, 0, 1_000_000, "rank", at);
    const exact = pick(row, ["edition", "version", "editionNo", "editionNumber"]);
    const floorValue = pick(row, ["minEdition", "minimumEdition", "editionFrom", "minVersion"]);
    const editionList = pick(row, ["editions", "editionList", "versions", "editionNumbers"]);
    if (Array.isArray(editionList)) {
      requireInput(editionList.length > 0 && editionList.length <= MAX_VERSIONS,
        "candidate_editions", at, "版次列表不合法");
      editionList.forEach((edition, offset) => {
        specs.push({
          sku,
          ...(locale !== undefined ? {language: locale} : {}),
          ...(source !== undefined ? {source} : {}),
          edition: whole(edition, 1, 9999, "edition", at),
          rank: rank + offset,
        });
      });
      return;
    }
    const spec: VersionSpec = {sku, rank};
    if (locale !== undefined) spec.language = locale;
    if (source !== undefined) spec.source = source;
    if (exact !== undefined) spec.edition = whole(exact, 1, 9999, "edition", at);
    else spec.minEdition = floorValue === undefined ? fallbackFloor
      : whole(floorValue, 1, 9999, "minimumEdition", at);
    specs.push(spec);
  });
  return specs.sort((a, b) => a.rank - b.rank || compareText(a.sku, b.sku) ||
    compareText(a.source ?? "", b.source ?? ""));
}

/** 把一条候领登记（新格式，也兼容旧 demand 五字段）归一化。 */
export function readCandidate(value: unknown, index: number): CandidateRequest {
  const row = asObject(value, index, "候领登记");
  const site = identifier(pick(row, ["site", "siteId", "destination"]), "site", index);
  const locale = language(pick(row, ["language", "lang", "locale"]), index);
  const maximum = whole(pick(row, ["maximum", "max", "copies", "quantity", "count", "wanted", "need", "want"]),
    1, 3000, "maximum", index);
  const minimumCopies = optionalNumber(
    pick(row, ["minimumCopies", "minCopies", "minimumQuantity", "minQuantity", "minimumOpenCopies",
      "minOpenCopies", "minimum", "min"]),
    0, 3000, "minimumCopies", index, 0);
  requireInput(minimumCopies <= maximum, "candidate_minimum", index, "最低可开份数不能超过申请份数");
  const minimumEdition = optionalNumber(
    pick(row, ["minimumEdition", "minEdition", "editionFloor"]),
    1, 9999, "minimumEdition", index, 1);
  const preferredValue = pick(row, ["preferred", "preferredSku", "skus", "wishlist"]);
  const preferred = preferredValue === undefined ? [] : (() => {
    requireInput(Array.isArray(preferredValue) && preferredValue.length <= 120,
      "demand", index, "书目清单过长");
    const list = preferredValue.map(entry => identifier(entry, "sku", index));
    requireInput(new Set(list).size === list.length, "demand", index, "重复选择同一书目");
    return list;
  })();
  const versionsValue = pick(row, ["versions", "alternatives", "choices", "options",
    "editionOptions", "editions", "editionList"]);
  let versions = readVersionSpecs(versionsValue, index, minimumEdition, preferred[0] ?? "*");
  if (versions.length === 0 && preferred.length > 0) {
    versions = preferred.map((sku, rank) => ({sku, minEdition: minimumEdition, rank}));
  }
  // 无偏好书号也无版本说明时，保留“该语种任意合格版本”的通配语义。
  if (versions.length === 0) versions = [{sku: "*", minEdition: minimumEdition, rank: 0}];
  const id = readId(pick(row, ["id", "key", "code", "name", "registration"]), index);
  return {id, site, language: locale, maximum, minimumCopies, minimumEdition, preferred, versions};
}

function unwrapDocument(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const row = asObject(value, 0, "候领批次");
  const list = pick(row, ["candidates", "requests", "demands", "items", "batch", "registrations"]);
  requireInput(Array.isArray(list), "candidate_document", 0, "候领批次需要候选登记数组");
  return list as unknown[];
}

/** 解析整个候领批次（数组或 {candidates:[...]} 文档），并做跨登记约束校验。 */
export function readCandidates(value: unknown): CandidateRequest[] {
  const rows = unwrapDocument(value);
  requireInput(rows.length > 0 && rows.length <= MAX_CANDIDATES,
    "candidate_batch", 0, "一次需要 1 到 256 项候领登记");
  const candidates = rows.map(readCandidate);
  const keys = new Set<string>();
  for (const candidate of candidates) {
    const key = candidate.site + "/" + candidate.language;
    requireInput(!keys.has(key), "candidate_duplicate", 0, "同点同语种的候领登记重复");
    keys.add(key);
  }
  return candidates;
}

/** 旧 Demand 结构到候选登记的适配（供既有 plan 库接口复用同一口径）。 */
export function candidateFromDemand(demand: {
  site: string; language: string; maximum: number; minimumEdition: number; preferred: string[];
}): CandidateRequest {
  return {
    id: null,
    site: demand.site,
    language: demand.language,
    maximum: demand.maximum,
    minimumCopies: 0,
    minimumEdition: demand.minimumEdition,
    preferred: [...demand.preferred],
    versions: demand.preferred.length
      ? demand.preferred.map((sku, rank) => ({sku, minEdition: demand.minimumEdition, rank}))
      : [{sku: "*", minEdition: demand.minimumEdition, rank: 0}],
  };
}

function makeReason(code: string, message: string, scope: AllocationReason["scope"],
  extra: Partial<AllocationReason> = {}): AllocationReason {
  return {code, message, scope, ...extra};
}

/** 版本级诊断：把“登记想要但本次没能用上”的版本及原因写成交班可核对的记录。 */
function collectVersionReasons(ledger: Ledger, working: WorkingRequest,
  takenByKey: Map<string, number>, allocated: number, want: number,
  remaining: Map<string, number>, reasons: AllocationReason[]): void {
  const c = working.candidate;
  const catalog = ledger.catalog;
  const wantedSkus = new Set(c.versions.filter(spec => spec.sku !== "*").map(spec => spec.sku));
  const seen = new Set<string>();
  for (const row of ledger.books()) {
    if (row.language !== c.language) continue;
    if (wantedSkus.size > 0 && !wantedSkus.has(row.sku)) continue;
    const coordinate = {site: c.site, source: row.source, sku: row.sku,
      language: row.language, edition: row.edition};
    const key = stockId(row.source, row.sku, row.language);
    const source = catalog.source(row.source, 0);
    if (!source.languages.has(row.language) || !source.sites.has(c.site)) {
      const dedupe = "scope/" + key;
      if (!seen.has(dedupe)) {
        seen.add(dedupe);
        reasons.push(makeReason("source_scope",
          `来源 ${row.source} 无权向 ${c.site} 调拨 ${row.language} 书号 ${row.sku}（版次 ${row.edition}）`,
          "version", coordinate));
      }
      continue;
    }
    const qualifies = c.versions.some(spec => {
      const locale = spec.language ?? c.language;
      if (locale !== row.language) return false;
      if (spec.sku !== "*" && spec.sku !== row.sku) return false;
      if (spec.source !== undefined && spec.source !== row.source) return false;
      const floor = spec.minEdition ?? c.minimumEdition;
      return spec.edition !== undefined ? row.edition === spec.edition : row.edition >= floor;
    });
    if (!qualifies) {
      const dedupe = "edition/" + key;
      if (!seen.has(dedupe)) {
        seen.add(dedupe);
        reasons.push(makeReason("edition_not_qualified",
          `书号 ${row.sku} 的版次 ${row.edition} 不在 ${c.site} 登记可使用的版次范围内`,
          "version", coordinate));
      }
      continue;
    }
    const ledgerFree = row.total - row.dispatched;
    const leftInPlan = remaining.get(key) ?? 0;
    const taken = takenByKey.get(key) ?? 0;
    if (taken > 0) continue; // 本登记已采用该版本，无需再报缺因
    if (leftInPlan <= 0) {
      const committedByPlan = ledgerFree - leftInPlan;
      const detail = committedByPlan > 0
        ? `其中 ${row.dispatched} 份被既有调拨承诺占用、${committedByPlan} 份已按规范口径优先配给其他候领站`
        : `该书目 ${row.total} 份已全部被既有调拨承诺占用（已出库/在途 ${row.dispatched} 份）`;
      reasons.push(makeReason("stock_empty",
        `${row.source}/${row.sku} 版次 ${row.edition} 已无可配余量：${detail}`,
        "version", {...coordinate, available: 0}));
    } else if (allocated < want) {
      reasons.push(makeReason("stock_insufficient",
        `${row.source}/${row.sku} 版次 ${row.edition} 当前可配余量 ${leftInPlan} 份，不足以满足本登记`,
        "version", {...coordinate, available: leftInPlan}));
    }
  }
}

/**
 * 执行确定性全局配发。输入为已归一化的 CandidateRequest[]；
 * 原始 JSON 请用 allocateCandidates。
 */
export function solveCandidates(ledger: Ledger, candidates: CandidateRequest[]): AllocationReport {
  const catalog = ledger.catalog;
  const stockRows = ledger.books();
  const free = new Map<string, number>();
  for (const row of stockRows) {
    free.set(stockId(row.source, row.sku, row.language), row.total - row.dispatched);
  }

  const workings: WorkingRequest[] = candidates.map((candidate, index) => {
    const site = catalog.site(candidate.site);
    const limit = site?.languages.get(candidate.language);
    requireInput(limit !== undefined, "site_language", 0, "书屋没有登记此语种");
    const occupancy = ledger.occupancy(candidate.site, candidate.language);
    const room = Math.max(0, limit - occupancy);
    const target = Math.min(candidate.maximum, room);

    const bestByKey = new Map<string, Hit>();
    for (const spec of candidate.versions) {
      const locale = spec.language ?? candidate.language;
      for (const row of stockRows) {
        if (row.language !== locale) continue;
        if (spec.sku !== "*" && row.sku !== spec.sku) continue;
        if (spec.source !== undefined && row.source !== spec.source) continue;
        const floor = spec.minEdition ?? candidate.minimumEdition;
        const editionOk = spec.edition !== undefined
          ? row.edition === spec.edition
          : row.edition >= floor;
        if (!editionOk) continue;
        // 来源必须登记、支持该语种并授权给目的站（与入账时同一套目录规则）。
        const source = catalog.source(row.source, 0);
        if (!source.languages.has(row.language) || !source.sites.has(candidate.site)) continue;
        const key = stockId(row.source, row.sku, row.language);
        const hit: Hit = {row, rank: spec.rank, key};
        const existing = bestByKey.get(key);
        if (!existing || hit.rank < existing.rank) bestByKey.set(key, hit);
      }
    }
    const hits = [...bestByKey.values()].sort((a, b) =>
      a.rank - b.rank || compareText(a.row.sku, b.row.sku) ||
      b.row.edition - a.row.edition || compareText(a.row.source, b.row.source));

    const viable = hits.filter(hit => (free.get(hit.key) ?? 0) > 0);
    const supplyKeys = new Set<string>();
    let supply = 0;
    for (const hit of viable) {
      if (supplyKeys.has(hit.key)) continue;
      supplyKeys.add(hit.key);
      supply += free.get(hit.key) ?? 0;
    }
    return {candidate, index, limit, occupancy, room, target, hits,
      viableCount: viable.length, supply};
  });

  // 约束紧度优先：可用版本越少、余量越小的登记越先锁定其唯一合格版本；
  // 排序键完全来自登记内容，数组到达顺序不参与。
  const order = [...workings].sort((a, b) =>
    a.viableCount - b.viableCount ||
    a.supply - b.supply ||
    b.target - a.target ||
    compareText(a.candidate.site, b.candidate.site) ||
    compareText(a.candidate.language, b.candidate.language) ||
    compareText(a.candidate.id ?? "", b.candidate.id ?? "") ||
    a.index - b.index);
  const sequenceOf = new Map<WorkingRequest, number>(order.map((working, i) => [working, i]));

  const quotaUsed = new Map<string, number>();
  const results = new Map<string, CandidateResult>();
  const allLines: AllocationLine[] = [];

  for (const working of order) {
    const c = working.candidate;
    const quotaKey = c.site + "/" + c.language;
    const usedQuota = quotaUsed.get(quotaKey) ?? 0;
    const quotaLeft = Math.max(0, working.room - usedQuota);
    const want = Math.min(working.target, quotaLeft);
    const lines: AllocationLine[] = [];
    const takenByKey = new Map<string, number>();
    let allocated = 0;

    for (const hit of working.hits) {
      if (allocated >= want) break;
      const available = free.get(hit.key) ?? 0;
      if (available <= 0) continue;
      const copies = Math.min(want - allocated, available);
      if (copies <= 0) continue;
      free.set(hit.key, available - copies);
      takenByKey.set(hit.key, (takenByKey.get(hit.key) ?? 0) + copies);
      allocated += copies;
      lines.push({
        site: c.site, language: c.language, sku: hit.row.sku, edition: hit.row.edition,
        source: hit.row.source, title: hit.row.title, copies, proof: hit.row.proof,
        rank: hit.rank,
      });
    }

    const reasons: AllocationReason[] = [];
    if (working.room <= 0) {
      reasons.push(makeReason("quota_full",
        `站点 ${c.site} 的 ${c.language} 语种配额 ${working.limit} 份已被既有调拨承诺占用 ${working.occupancy} 份`,
        "request", {site: c.site, language: c.language, required: c.maximum, available: 0}));
    }
    collectVersionReasons(ledger, working, takenByKey, allocated, want, free, reasons);

    let rolledBack = false;
    let minimumShortfall = 0;
    if (c.minimumCopies > 0 && allocated < c.minimumCopies) {
      minimumShortfall = c.minimumCopies - allocated;
      rolledBack = true;
      reasons.push(makeReason("minimum_not_reached",
        `最低可开 ${c.minimumCopies} 份，当前最多只能落实 ${allocated} 份；按门槛本次不予配发`,
        "request", {site: c.site, language: c.language,
          required: c.minimumCopies, available: allocated}));
    }

    if (rolledBack) {
      // 门槛不达标时整单不产生承诺，已预留的库存全部归还，供其他登记重新选择。
      for (const [key, copies] of takenByKey) {
        free.set(key, (free.get(key) ?? 0) + copies);
      }
      lines.length = 0;
      allocated = 0;
    } else {
      quotaUsed.set(quotaKey, usedQuota + allocated);
      allLines.push(...lines);
      if (allocated < want) {
        reasons.push(makeReason("stock_insufficient",
          `候选版本余量不足：目标 ${want} 份，实际落实 ${allocated} 份，缺口 ${want - allocated} 份`,
          "request", {site: c.site, language: c.language, required: want, available: allocated}));
      }
    }

    const status: CandidateStatus = allocated === 0 ? "unfulfilled"
      : allocated >= want ? "fulfilled" : "partial";
    results.set(quotaKey, {
      sequence: sequenceOf.get(working) ?? 0,
      id: c.id, site: c.site, siteName: catalog.site(c.site)?.name ?? c.site, language: c.language,
      requested: c.maximum, maximum: c.maximum, minimumCopies: c.minimumCopies,
      minimumEdition: c.minimumEdition, quotaLimit: working.limit, occupancy: working.occupancy,
      quotaRoom: working.room, capacity: working.target, target: working.target,
      proposed: lines, allocated, status,
      constrainedBySpace: c.maximum - working.target,
      shortOfStock: working.target - allocated,
      minimumShortfall,
      reasons,
    });
  }

  const requests = candidates
    .map(candidate => results.get(candidate.site + "/" + candidate.language)!)
    .sort((a, b) => a.sequence - b.sequence);
  const allocations = [...allLines].sort((a, b) =>
    compareText(a.site, b.site) || compareText(a.language, b.language) ||
    compareText(a.source, b.source) || compareText(a.sku, b.sku) || a.edition - b.edition);

  const totals: AllocationTotals = {
    candidates: requests.length,
    fulfilled: requests.filter(r => r.status === "fulfilled").length,
    partial: requests.filter(r => r.status === "partial").length,
    unfulfilled: requests.filter(r => r.status === "unfulfilled").length,
    copies: allocations.reduce((sum, line) => sum + line.copies, 0),
    lines: allocations.length,
  };
  const report: AllocationReport = {
    schema: 1, caliber: ALLOCATION_CALIBER, orderStable: true, totals, requests, allocations,
  };
  assertPlanFeasible(ledger, candidates, report);
  return report;
}

/** 从原始 JSON 直接生成完整报告（allocate 命令入口）。 */
export function allocateCandidates(ledger: Ledger, value: unknown): AllocationReport {
  return solveCandidates(ledger, readCandidates(value));
}

/** 常用别名：按候领文档生成配发报告。 */
export const allocate = allocateCandidates;

/** 从原始 JSON 直接生成 plan 形态的逐条结果（plan 命令新文档入口）。 */
export function planDocument(ledger: Ledger, value: unknown): CandidateResult[] {
  return allocateCandidates(ledger, value).requests;
}

/** 常用别名：生成与 plan 同构的逐站建议行。 */
export const planCandidates = planDocument;

/** 解析候领批次文档的别名。 */
export const parseCandidates = readCandidates;

/** 独立复算：报告中的每一条承诺都不得超过库存余量或站点配额。 */
export function assertPlanFeasible(ledger: Ledger, candidates: CandidateRequest[],
  report: AllocationReport): void {
  const stockUsed = new Map<string, number>();
  const quotaUsed = new Map<string, number>();
  for (const line of report.allocations) {
    requireInput(Number.isSafeInteger(line.copies) && line.copies > 0,
      "plan_invariant", line.proof.bytes.from, "配发明细份数不合法");
    const sk = stockId(line.source, line.sku, line.language);
    const row = ledger.books().find(item => stockId(item.source, item.sku, item.language) === sk);
    requireInput(row, "plan_invariant", line.proof.bytes.from, "配发引用了不存在的库存");
    const stockLimit = row.total - row.dispatched;
    stockUsed.set(sk, (stockUsed.get(sk) ?? 0) + line.copies);
    requireInput((stockUsed.get(sk) ?? 0) <= stockLimit, "plan_overstock",
      line.proof.bytes.from, "候选方案超出同一来源的可用库存");
    const qk = line.site + "/" + line.language;
    const site = ledger.catalog.site(line.site);
    const limit = site?.languages.get(line.language);
    requireInput(limit !== undefined, "plan_invariant", line.proof.bytes.from, "配发引用了未登记站点语种");
    const quotaLimit = limit - ledger.occupancy(line.site, line.language);
    quotaUsed.set(qk, (quotaUsed.get(qk) ?? 0) + line.copies);
    requireInput((quotaUsed.get(qk) ?? 0) <= quotaLimit, "plan_overquota",
      line.proof.bytes.from, "候选方案超出站点配额");
  }
  for (const candidate of candidates) {
    const result = report.requests.find(r =>
      r.site === candidate.site && r.language === candidate.language);
    const total = result?.allocated ?? 0;
    requireInput(total <= candidate.maximum, "plan_overclaim", 0, "候选方案超出申请份数");
  }
}

export interface ContinuityLine {
  site: string;
  source: string;
  sku: string;
  language: string;
  edition: number;
  copies: number;
  state: "available" | "already_committed" | "edition_changed" | "stock_missing";
  currentEdition: number | null;
  currentOnHand: number;
  currentReserved: number;
  reason: string;
}

function collectOldLines(previous: unknown): AllocationLine[] {
  const seen = new Set<string>();
  const out: AllocationLine[] = [];
  const add = (line: AllocationLine | undefined): void => {
    if (!line) return;
    const key = [line.site, line.source, line.sku, line.language, line.edition, line.copies].join("/");
    if (seen.has(key)) return;
    seen.add(key);
    out.push(line);
  };
  if (Array.isArray(previous)) {
    for (const row of previous as unknown[]) {
      const proposed = (row as {proposed?: AllocationLine[]} | null)?.proposed;
      if (Array.isArray(proposed)) proposed.forEach(add);
      else if (row && typeof row === "object" && "sku" in row && "copies" in row) {
        add(row as AllocationLine);
      }
    }
    return out;
  }
  const doc = previous as {allocations?: AllocationLine[]; requests?: CandidateResult[]} | null;
  if (doc && typeof doc === "object") {
    // 完整报告同时带展平 allocations 与各请求 proposed，优先用展平明细避免重复。
    if (Array.isArray(doc.allocations) && doc.allocations.length > 0) {
      doc.allocations.forEach(add);
    }
    if (Array.isArray(doc.requests)) {
      for (const request of doc.requests) request.proposed.forEach(add);
    }
  }
  return out;
}

/**
 * 计划之后收到已确认回执或新的调拨承诺并重扫账本时，把旧方案每条明细与当前
 * 账目对照：旧方案不是承诺，已经出库/被占用的份额不会被新方案沿用。
 * 返回的报告主体始终是按当前账本重新选出的可行方案。
 */
export function comparePrevious(ledger: Ledger, report: AllocationReport, previous: unknown) {
  const lines: ContinuityLine[] = collectOldLines(previous).map(line => {
    const row = ledger.books().find(item =>
      stockId(item.source, item.sku, item.language) ===
      stockId(line.source, line.sku, line.language));
    if (!row) {
      return {
        site: line.site, source: line.source, sku: line.sku, language: line.language,
        edition: line.edition, copies: line.copies, state: "stock_missing",
        currentEdition: null, currentOnHand: 0, currentReserved: 0,
        reason: "旧方案引用的书目库存已不存在，需重新选择仍有可能的版本",
      };
    }
    const onHand = row.total - row.dispatched;
    const base = {
      site: line.site, source: line.source, sku: line.sku, language: line.language,
      edition: line.edition, copies: line.copies, currentEdition: row.edition,
      currentOnHand: onHand, currentReserved: row.dispatched,
    };
    if (row.edition !== line.edition) {
      return {...base, state: "edition_changed" as const,
        reason: `账目当前版次为 ${row.edition}，旧方案版次 ${line.edition} 已被后续批次更新`};
    }
    if (onHand >= line.copies) {
      return {...base, state: "available" as const,
        reason: "该份额在当前账目中仍可重新配发"};
    }
    return {...base, state: "already_committed" as const,
      reason: `旧方案的 ${line.copies} 份当前仅剩 ${onHand} 份余量，其余已出库或被后续调拨承诺占用`};
  });
  return {...report, continuity: {lines}};
}

import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Catalog } from "../src/catalog.js";
import {
  allocateCandidates,
  assertPlanFeasible,
  comparePrevious,
  readCandidates,
  solveCandidates,
  type AllocationReport,
  type CandidateRequest,
} from "../src/allocation.js";
import { plan, readDemands } from "../src/dispatch.js";
import { batch, book, load, move, temp } from "./fixtures.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));

const monthendCatalog = {
  sources: [
    { id: "donor", languages: ["km", "zh"], sites: ["river", "ridge", "sun", "harbor"], maximum: 200 },
    { id: "local", languages: ["km"], sites: ["river", "harbor"], maximum: 200 },
  ],
  sites: [
    { id: "river", name: "河畔书屋", capacity: [
      { language: "km", limit: 5 }, { language: "zh", limit: 4 }] },
    { id: "ridge", name: "山脊书屋", capacity: [{ language: "km", limit: 4 }] },
    { id: "sun", name: "晴日书屋", capacity: [
      { language: "km", limit: 3 }, { language: "zh", limit: 6 }] },
    { id: "harbor", name: "港湾书屋", capacity: [{ language: "km", limit: 4 }] },
  ],
};

/** 月底经典陷阱：ridge 唯一合格的是 donor 的 Garden 版次 2（且已有 2 份单独调拨承诺）。 */
function trapExchange(): string {
  return batch("Stock", 1,
    book("Garden", "km", 6, 2, "Garden Two") +
    move("send", "Prior", 2, "sun", "km", "Garden"), "donor", "2026-12-01") +
    batch("LocalStock", 1, book("Garden", "km", 6, 1, "Garden One"), "local", "2026-12-01");
}

const trapCandidates: CandidateRequest[] = readCandidates([
  {
    id: "river", site: "river", language: "km", maximum: 5, minimumCopies: 1,
    versions: [
      { sku: "Garden", edition: 2, source: "donor", rank: 0 },
      { sku: "Garden", edition: 1, source: "local", rank: 1 },
    ],
  },
  {
    id: "ridge", site: "ridge", language: "km", maximum: 4, minimumCopies: 1,
    versions: [{ sku: "Garden", edition: 2, source: "donor" }],
  },
  { site: "sun", language: "km", maximum: 1, minimumEdition: 1, preferred: ["Garden"] },
]);

function fingerprint(report: AllocationReport) {
  return JSON.stringify(report.requests.map(r => [
    r.site, r.language, r.status, r.allocated,
    r.proposed.map(l => [l.source, l.sku, l.edition, l.copies]),
    r.reasons.map(x => x.code),
  ]));
}

test("约束紧度优先让唯一合格版次的最后一站拿到版本，灵活站点改用替代版次", () => {
  const ledger = load(trapExchange(), new Catalog(monthendCatalog));
  const report = allocateCandidates(ledger, trapCandidates);
  const bySite = new Map(report.requests.map(r => [r.site, r]));
  const ridge = bySite.get("ridge")!;
  const river = bySite.get("river")!;
  const sun = bySite.get("sun")!;

  assert.deepEqual(ridge.proposed.map(l => [l.source, l.edition, l.copies]), [["donor", 2, 4]]);
  assert.equal(ridge.status, "fulfilled");
  assert.equal(ridge.quotaLimit, 4);
  assert.equal(ridge.occupancy, 0);
  // donor 版次2 共 6 份：既有承诺 Prior 占用 2，候选只能再发 4，账目守恒。
  assert.deepEqual(river.proposed.map(l => [l.source, l.edition, l.copies]), [["local", 1, 5]]);
  assert.equal(river.status, "fulfilled");
  assert.equal(sun.status, "unfulfilled");
  assert.deepEqual(sun.proposed, []);
  assert.ok(sun.reasons.some(r => r.code === "stock_empty" || r.code === "stock_insufficient"));
  assert.ok(sun.reasons.some(r => r.code === "source_scope"));
  // 既有承诺同时占用站点配额：sun/km 上限 3，Prior 已占 2。
  assert.equal(sun.quotaLimit, 3);
  assert.equal(sun.occupancy, 2);
  assert.equal(sun.quotaRoom, 1);
  assertPlanFeasible(ledger, trapCandidates, report);
});

test("旧的输入顺序贪心确实会饿死唯一版次站，而库内 plan 新口径不会", () => {
  const catalog = new Catalog(monthendCatalog);
  // 同一陷阱用旧五字段需求表达：ridge 把版次下限设为 2，只有 donor 版次2 合格；
  // river 版次下限 1，且偏好排序按版次从高到低会先抓 donor 版次2。
  const legacy = readDemands([
    { site: "river", language: "km", maximum: 5, minimumEdition: 1, preferred: ["Garden"] },
    { site: "ridge", language: "km", maximum: 4, minimumEdition: 2, preferred: ["Garden"] },
  ]);
  const ledger = load(trapExchange(), catalog);
  const rows = plan(ledger, legacy);
  assert.equal(rows[0].site, "river"); // 库接口仍与 demands 同序
  assert.deepEqual(rows[1].proposed.map(l => [l.source, l.edition, l.copies]), [["donor", 2, 4]]);
  assert.deepEqual(rows[0].proposed.map(l => [l.source, l.edition, l.copies]), [["local", 1, 5]]);
});

test("同一批候领以任意顺序到达，最终选择口径逐行稳定", () => {
  const catalog = new Catalog(monthendCatalog);
  const base = allocateCandidates(load(trapExchange(), catalog), trapCandidates);
  const orders: CandidateRequest[][] = [
    [...trapCandidates].reverse(),
    [trapCandidates[1], trapCandidates[2], trapCandidates[0]],
    [trapCandidates[2], trapCandidates[0], trapCandidates[1]],
    [trapCandidates[1], trapCandidates[0], trapCandidates[2]],
  ];
  let seed = 20261209;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let trial = 0; trial < 40; trial++) {
    const shuffled = [...trapCandidates];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    orders.push(shuffled);
  }
  for (const order of orders) {
    const report = allocateCandidates(load(trapExchange(), new Catalog(monthendCatalog)), order);
    assert.equal(fingerprint(report), fingerprint(base));
  }
});

test("库存与配额不足时任何顺序都不产生超发承诺", () => {
  const catalog = new Catalog(monthendCatalog);
  const crowded: CandidateRequest[] = readCandidates([
    { site: "river", language: "km", maximum: 5, preferred: ["Garden"] },
    { site: "ridge", language: "km", maximum: 4, minimumEdition: 2, preferred: ["Garden"] },
    { site: "sun", language: "km", maximum: 3, preferred: ["Garden"] },
    { site: "harbor", language: "km", maximum: 4, versions: [{ sku: "Garden", edition: 1 }] },
  ]);
  for (const width of [1, 7, 1000]) {
    const ledger = load(trapExchange(), catalog, width);
    const report = solveCandidates(ledger, crowded);
    assertPlanFeasible(ledger, crowded, report);
    const stockLimit = new Map(ledger.books().map(b => [
      `${b.source}/${b.sku}/${b.language}`, b.total - b.dispatched]));
    const used = new Map<string, number>();
    for (const line of report.allocations) {
      const key = `${line.source}/${line.sku}/${line.language}`;
      used.set(key, (used.get(key) ?? 0) + line.copies);
      assert.ok((used.get(key) ?? 0) <= (stockLimit.get(key) ?? 0), "库存超发");
    }
    for (const request of report.requests) {
      const limit = catalog.site(request.site)!.languages.get(request.language)!;
      assert.ok(request.allocated <= request.maximum);
      assert.ok(request.allocated <= limit - ledger.occupancy(request.site, request.language));
    }
  }
});

test("最低可开份数达不到时整单留空并归还资源，不产生低于门槛的承诺", () => {
  const catalog = new Catalog({
    sources: [{ id: "donor", languages: ["km"], sites: ["need", "flex"], maximum: 100 }],
    sites: [
      { id: "need", name: "需足量站", capacity: [{ language: "km", limit: 10 }] },
      { id: "flex", name: "弹性站", capacity: [{ language: "km", limit: 10 }] },
    ],
  });
  const xml = batch("Stock", 1, book("Garden", "km", 3, 1, "Garden"), "donor", "2026-12-01");
  const ledger = load(xml, catalog);
  const candidates = readCandidates([
    { site: "need", language: "km", maximum: 10, minimumCopies: 5,
      versions: [{ sku: "Garden", edition: 1 }] },
    { site: "flex", language: "km", maximum: 3, preferred: ["Garden"] },
  ]);
  const report = allocateCandidates(ledger, candidates);
  const need = report.requests.find(r => r.site === "need")!;
  const flex = report.requests.find(r => r.site === "flex")!;
  assert.equal(need.status, "unfulfilled");
  assert.deepEqual(need.proposed, []);
  assert.equal(need.minimumShortfall, 2);
  assert.ok(need.reasons.some(r => r.code === "minimum_not_reached" && r.available === 3));
  // need 回滚后 3 份全部留给弹性站。
  assert.equal(flex.status, "fulfilled");
  assert.deepEqual(flex.proposed.map(l => l.copies), [3]);
  assertPlanFeasible(ledger, candidates, report);
});

test("回执到达后重扫账本重新选择；旧方案对照能标出已出库份额", () => {
  const catalog = new Catalog(monthendCatalog);
  const xmlV1 = trapExchange();
  const report1 = allocateCandidates(load(xmlV1, catalog), trapCandidates);
  const ridgeOld = report1.requests.find(r => r.site === "ridge")!;
  assert.deepEqual(ridgeOld.proposed.map(l => [l.source, l.copies]), [["donor", 4]]);

  // 后来收到已确认的普通回执（确认既有 Prior 的 2 份），重扫后方案口径不变：
  // 那 2 份在 send 时就已扣减库存与配额。
  const receipt = batch("Receipt", 2,
    move("receive", "Prior", 2, "sun", "km", "Garden"), "donor", "2026-12-02");
  const afterReceipt = load(xmlV1 + receipt, new Catalog(monthendCatalog), 1);
  const report2 = allocateCandidates(afterReceipt, trapCandidates);
  assert.equal(fingerprint(report2), fingerprint(report1));
  const priorTicket = afterReceipt.tickets().find(t => t.ticket === "Prior")!;
  assert.equal(priorTicket.received, 2);

  // 旧方案被实际开成单独调拨承诺（ridge 4 份）后再次重选：donor 版次2 余量归零、
  // ridge 配额用满，新方案不再向 ridge 承诺，并给出交班原因。
  const dispatch = batch("Dispatch", 3,
    move("send", "RidgePlan", 4, "ridge", "km", "Garden"), "donor", "2026-12-03");
  const afterDispatch = load(xmlV1 + receipt + dispatch, new Catalog(monthendCatalog), 4096);
  const report3 = allocateCandidates(afterDispatch, trapCandidates);
  const ridge3 = report3.requests.find(r => r.site === "ridge")!;
  const river3 = report3.requests.find(r => r.site === "river")!;
  assert.equal(ridge3.allocated, 0);
  assert.equal(ridge3.status, "unfulfilled");
  assert.ok(ridge3.reasons.some(r => r.code === "quota_full"));
  assert.ok(ridge3.reasons.some(r => r.code === "stock_empty"));
  assert.deepEqual(river3.proposed.map(l => [l.source, l.edition, l.copies]), [["local", 1, 5]]);
  assertPlanFeasible(afterDispatch, trapCandidates, report3);

  // 旧方案对照：ridge 的旧明细已被新承诺占满，river 的本地替代仍可配。
  const continuity = comparePrevious(afterDispatch, report3, report1);
  const ridgeLine = continuity.continuity.lines.find(l => l.site === "ridge" && l.sku === "Garden")!;
  assert.equal(ridgeLine.state, "already_committed");
  assert.equal(ridgeLine.currentOnHand, 0);
  const riverLine = continuity.continuity.lines.find(l => l.site === "river")!;
  assert.equal(riverLine.state, "available");
  assert.equal(riverLine.currentOnHand, 6);
});

test("readDemands 接受候领扩展字段，plan 经同一全局口径给出稳定结果", () => {
  const catalog = new Catalog(monthendCatalog);
  const ledger = load(trapExchange(), catalog);
  const demands = readDemands([
    {
      site: "river", language: "km", maximum: 5, minimumEdition: 1, preferred: ["Garden"],
      minimumCopies: 1,
      versions: [
        { sku: "Garden", edition: 2, source: "donor" },
        { sku: "Garden", edition: 1, source: "local" },
      ],
    },
    {
      site: "ridge", language: "km", maximum: 4, minimumEdition: 1, preferred: ["Garden"],
      minimumCopies: 1,
      versions: [{ sku: "Garden", edition: 2, source: "donor" }],
    },
  ]);
  const rows = plan(ledger, demands);
  const ridge = rows.find(row => row.site === "ridge")!;
  const river = rows.find(row => row.site === "river")!;
  assert.deepEqual(ridge.proposed.map(l => [l.source, l.edition, l.copies]), [["donor", 2, 4]]);
  assert.deepEqual(river.proposed.map(l => [l.source, l.edition, l.copies]), [["local", 1, 5]]);
  assert.equal(ridge.minimumCopies, 1);
});

test("候领文档支持包裹对象与别名，并拒绝重复站语种和矛盾门槛", () => {
  const doc = {
    batch: "month-end",
    candidates: [
      { key: "a", site: "river", language: "km", max: 2, minCopies: 1,
        alternatives: [{ sku: "Garden", editions: [1, 2] }] },
    ],
  };
  const list = readCandidates(doc);
  assert.equal(list[0].id, "a");
  assert.equal(list[0].maximum, 2);
  assert.equal(list[0].minimumCopies, 1);
  assert.deepEqual(list[0].versions.map(v => [v.edition, v.rank]), [[1, 0], [2, 1]]);
  // 裸版次号列表配合首选书号，以及 need/min 别名也能归一化。
  const bare = readCandidates([
    { site: "river", language: "km", need: 3, min: 2, preferred: ["Garden"], editions: [1, 2] },
  ])[0];
  assert.equal(bare.maximum, 3);
  assert.equal(bare.minimumCopies, 2);
  assert.deepEqual(bare.versions.map(v => [v.sku, v.edition]), [["Garden", 1], ["Garden", 2]]);
  assert.throws(() => readCandidates([
    { site: "river", language: "km", maximum: 1 },
    { site: "river", language: "km", maximum: 1 },
  ]), /重复/);
  assert.throws(() => readCandidates([
    { site: "river", language: "km", maximum: 2, minimumCopies: 5 },
  ]), /最低可开/);
  assert.throws(() => readCandidates([]), /1 到 256/);
  assert.throws(() => allocateCandidates(load(trapExchange(), new Catalog(monthendCatalog)), [
    { site: "ghost", language: "km", maximum: 1 },
  ]), /没有登记此语种/);
});

test("allocate 与 plan 命令经 CLI 给出目的站、版本、份数和原因，并可附带旧方案对照", async () => {
  await temp(async dir => {
    const catalogPath = await writeFile(`${dir}/catalog.json`, JSON.stringify(monthendCatalog))
      .then(() => `${dir}/catalog.json`);
    const exchangePath = `${dir}/exchange`;
    await writeFile(exchangePath, trapExchange());
    const candidatesPath = `${dir}/candidates.json`;
    await writeFile(candidatesPath, JSON.stringify([
      { id: "river", site: "river", language: "km", maximum: 5,
        versions: [{ sku: "Garden", edition: 2, source: "donor" },
          { sku: "Garden", edition: 1, source: "local" }] },
      { id: "ridge", site: "ridge", language: "km", maximum: 4,
        versions: [{ sku: "Garden", edition: 2, source: "donor" }] },
    ]));
    const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [cli, ...args], {
      encoding: "utf8", cwd: "/workspace",
    }));
    const report = run("allocate", "--catalog", catalogPath, "--file", exchangePath,
      "--candidates", candidatesPath);
    assert.equal(report.schema, 1);
    assert.equal(report.caliber, "canonical-constraint-first-v1");
    const ridge = report.requests.find((r: { site: string }) => r.site === "ridge");
    assert.deepEqual(ridge.proposed.map((l: { source: string; edition: number; copies: number }) =>
      [l.source, l.edition, l.copies]), [["donor", 2, 4]]);
    assert.ok(report.allocations.every((l: { proof: unknown }) => l.proof));

    const planRows = run("plan", "--catalog", catalogPath, "--file", exchangePath,
      "--demand", candidatesPath);
    const planRidge = planRows.find((r: { site: string }) => r.site === "ridge");
    assert.equal(planRidge.status, "fulfilled");
    assert.ok(Array.isArray(planRidge.reasons));

    const previousPath = `${dir}/previous.json`;
    await writeFile(previousPath, JSON.stringify(report));
    const withOld = run("allocate", "--catalog", catalogPath, "--file", exchangePath,
      "--candidates", candidatesPath, "--previous", previousPath);
    assert.ok(Array.isArray(withOld.continuity.lines));
    assert.ok(withOld.continuity.lines.some((l: { site: string; state: string }) =>
      l.site === "ridge" && l.state === "available"));
  });
});

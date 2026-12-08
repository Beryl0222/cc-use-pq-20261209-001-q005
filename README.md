# 多语书屋增补材料台

用本地命令接收合成的捐赠书目，核对指定来源是否可以投放、书屋实收及尚未到达份数，并按字节查回所引用的材料。示例里包含中文和高棉文图册。

```sh
npm ci
npm run build
npm start -- --help
npm test
npm run acceptance
```

## 从清单生成交换材料

```sh
npm start -- encode --catalog samples/catalog.json --material samples/material.json --output /tmp/books.exchange
npm start -- inspect --catalog samples/catalog.json --file /tmp/books.exchange --chunk 13
npm start -- compare --catalog samples/catalog.json --file /tmp/books.exchange --widths 1,57,4096
```

输入是受限的标记格式。一个材料包由若干 `batch` 依次组成，包含来源、批次号、递增版次与日期。每条 `book` 包含书号、语种、版次及份数，正文为书名，允许五种基本实体转义。调拨、点收和撤销尚未点收的部分分别用 `send`、`receive`、`return` 空标记，引用同一书号、语种、目的站和回执号。只在批次完整收尾后更新库存；批次尾前的 `cancel` 记取消回执。原始文字和范围是半开的 UTF-8 字节位置。

`inspect --partial yes` 保留坏材料之前已经正式收齐的状态和停止原因。通常读入失败会将诊断写到标准错误并返回状态码 2。生成材料与保存证明需要独立的新路径，以防覆盖既有文件。

## 查看可发范围和收件

所有查询需要 `--catalog` 和 `--file`。`site --id sun` 可查站点未收数量和容量。`tickets` 按站点、来源和回执排序，支持按 `--status` 筛选及用 `--after` 接续。可用 `plan --demand samples/demand.json` 看建议；候领批次的全局口径见下文“月底候领的全局配发”；`reconcile --tally samples/tally.json` 按书架材料核对实收。建议和盘点报告是查询，实际变动通过新交换批次记录。

`book` 可回看当前书名的原文，`ticket` 返回正式调拨和相关动作的原始范围。`certify --selection samples/selection.json --save /tmp/books.proof` 保存供复算的证明，再用 `verify --certificate /tmp/books.proof` 检查所使用的材料及有效的库存与回执。证明的哈希用于检查一致性，证据源和登记仍应由值班员保管。

`trace` 按字节区间反查关联状态，`receipts` 按原接收顺序分页，`inventory` 查书目库存，`flows` 汇总各站点往返，`availability` 判断某目的地实际可收的书目份数，`window` 检查已登记版次中的缺口。

## 月底候领的全局配发

多处书屋同时登记一组图册时，逐站按登记顺序贪心会让先到、但手里有替代版本的站吃掉后到站唯一合格的版次。`allocate` 把整批候领登记作为一个候选组统一选择，`plan --demand` 也接受同样的批次文档并返回逐站建议行。

候领文件是 JSON 数组，或 `{"candidates":[...]}` 包裹文档。每条登记除兼容旧五字段（`site`、`language`、`maximum`、`minimumEdition`、`preferred`）外，还可表达各站真正能用的版本与最低可开份数：

- `minimumCopies`：最低可开份数。能落实的总量低于它时，该站本次整单留空（`status:"unfulfilled"`，原因码 `minimum_not_reached`），已预留资源归还其他登记；缺省为 0，允许部分满足。
- `versions` / `alternatives`：可替代版次清单。每项可以是书号字符串，或 `{sku, language?, source?, edition? | minEdition?, editions?:number[], rank?}`：`edition` 要求精确版次，`minEdition` 给版次下限，`editions` 展开为多个精确版次，`rank` 越小越优先；也可用旧的 `preferred` 书号顺序加 `minimumEdition` 下限。
- `id` 为交班核对用的稳定登记编号；同点同语种在一批内不得重复。

选择口径（`caliber:"canonical-constraint-first-v1"`）完全由登记内容和当前账目决定，与数组顺序、分块到达顺序无关：

1. 先扣除已有单独调拨承诺的占用——库存取 `total - dispatched`，站点配额取 catalog 容量减去 `ledger.occupancy`（`send` 即占用，`receive` 只改变回执状态，`return` 释放未点收部分）；
2. 按“合格版本数少、可配余量小、目标份数大”的约束紧度排序，最受限制的站先锁定其唯一合格版本；
3. 每站内部按登记的版本偏好，再按书号、版次、来源规范键取用；
4. 每条承诺都经 `assertPlanFeasible` 复算，绝不超过同一来源余量或站点配额；不足时给出 `status`（`fulfilled`/`partial`/`unfulfilled`）和带稳定 `code`、目的站、来源、书号、版次、份数的 `reasons`（如 `quota_full`、`stock_empty`、`stock_insufficient`、`source_scope`、`edition_not_qualified`、`minimum_not_reached`）。

`allocate` 返回完整报告（`totals`、规范排序的 `requests`、展平的 `allocations`）；`plan --demand` 返回与旧输出同构的逐站数组（含 `requested/capacity/proposed/constrainedBySpace/shortOfStock` 及新增 `status/reasons`）。计划是查询：把后来收到的已确认普通回执（`receive` 批次）或已开出的调拨（`send` 批次）追加进交换文件并重新扫描后，再次运行即按最新账目重新选择仍有可能的方案；加 `--previous 旧计划.json` 会附带 `continuity.lines`，逐条对照旧明细在当前账目中是 `available`、`already_committed`、`edition_changed` 还是 `stock_missing`，供交班核对。

`samples/monthend/` 提供了完整示例（山脊书屋只接受 donor 的 `Garden` 版次 2，河畔可改用 local 版次 1，晴日已有 Prior 承诺）：

```sh
W=/tmp/monthend && mkdir -p "$W"
npm start -- encode --catalog samples/monthend/catalog.json --material samples/monthend/material.json --output "$W/v1.exchange"
npm start -- allocate --catalog samples/monthend/catalog.json --file "$W/v1.exchange" \
  --candidates samples/monthend/candidates.json > "$W/plan-v1.json"
# 计划后收到 Prior 的已确认回执：
npm start -- encode --catalog samples/monthend/catalog.json --material samples/monthend/material-receipt.json --output "$W/v2.exchange"
npm start -- allocate --catalog samples/monthend/catalog.json --file "$W/v2.exchange" \
  --candidates samples/monthend/candidates.json
# 旧方案已开成 RidgePlan 调拨后重选，并对照旧计划：
npm start -- encode --catalog samples/monthend/catalog.json --material samples/monthend/material-dispatch.json --output "$W/v3.exchange"
npm start -- allocate --catalog samples/monthend/catalog.json --file "$W/v3.exchange" \
  --candidates samples/monthend/candidates.json --previous "$W/plan-v1.json"
```

该示例中初版计划把 donor 版次 2 的 4 份余量（6 份库存减去 Prior 已占 2 份）配给唯一合格的 ridge，river 改用 local 版次 1 的 5 份，sun 因货源被紧度优先的登记用尽且 local 未授权而留空并附原因；RidgePlan 出库后重选，ridge 因配额与库存双满转为不可发，river 仍由 local 满足。

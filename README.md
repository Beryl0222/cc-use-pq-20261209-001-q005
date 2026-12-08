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

所有查询需要 `--catalog` 和 `--file`。`site --id sun` 可查站点未收数量和容量。`tickets` 按站点、来源和回执排序，支持按 `--status` 筛选及用 `--after` 接续。可用 `plan --demand samples/demand.json` 看建议，以输入顺序分配余量；`reconcile --tally samples/tally.json` 按书架材料核对实收。建议和盘点报告是查询，实际变动通过新交换批次记录。

`book` 可回看当前书名的原文，`ticket` 返回正式调拨和相关动作的原始范围。`certify --selection samples/selection.json --save /tmp/books.proof` 保存供复算的证明，再用 `verify --certificate /tmp/books.proof` 检查所使用的材料及有效的库存与回执。证明的哈希用于检查一致性，证据源和登记仍应由值班员保管。

`trace` 按字节区间反查关联状态，`receipts` 按原接收顺序分页，`inventory` 查书目库存，`flows` 汇总各站点往返，`availability` 判断某目的地实际可收的书目份数，`window` 检查已登记版次中的缺口。

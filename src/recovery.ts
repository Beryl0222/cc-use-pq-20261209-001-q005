import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { Catalog } from "./catalog.js";
import { Exchange, whole } from "./exchange.js";
import { Ledger } from "./ledger.js";
import { InputError, requireInput, Scanner } from "./markup.js";

const MAX_FILE = 64 * 1024 * 1024;

export interface ReadReport {
  ledger: Ledger;
  fault: {code:string;at:number;message:string} | null;
  consumed: number;
  committed: number;
  bytes: number;
  digest: string;
}

export function chunkWidth(value: unknown): number {
  return whole(value,1,1024*1024,"chunk_size",0);
}

export async function scanFile(path:string,catalog:Catalog,chunk:number,allowPartial=false): Promise<ReadReport> {
  const file = await open(path,constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const initial = await file.stat();
    requireInput(initial.isFile() && initial.size <= MAX_FILE,"file",0,"需要大小受限的普通交换文件");
    const buffer = Buffer.alloc(chunkWidth(chunk));
    const scanner = new Scanner();
    const ledger = new Ledger(catalog);
    let committed = 0;
    const exchange = new Exchange(item => {
      ledger.accept(item);
      committed = item.bytes.to;
    });
    let fault: ReadReport["fault"] = null;
    let position = 0;
    const digest = createHash("sha256");
    function onInputError(error: unknown) {
      if (!(allowPartial && error instanceof InputError)) throw error;
      fault = {code:error.code,at:error.at,message:error.message};
    }
    for (;;) {
      const {bytesRead} = await file.read(buffer,0,buffer.length,position);
      if (!bytesRead) break;
      position += bytesRead;
      requireInput(position <= MAX_FILE,"file",position,"交换文件超过大小上限");
      const data = buffer.subarray(0,bytesRead);
      digest.update(data);
      if (fault) continue;
      try {
        scanner.push(data,token=>exchange.step(token));
      } catch (error) {
        onInputError(error);
      }
    }
    if (!fault) {
      try {
        scanner.finish(token=>exchange.step(token));
        exchange.finish(scanner.at);
      } catch(error) {
        onInputError(error);
      }
    }
    const after = await file.stat();
    requireInput(after.size === initial.size && after.mtimeMs === initial.mtimeMs &&
      position === initial.size,"file_changed",position,"读取过程中交换文件发生变化");
    return {ledger, fault, consumed:scanner.at, committed, bytes:position, digest:digest.digest("hex")};
  } finally {
    await file.close();
  }
}

export async function readSmall(path: string, maximum: number): Promise<unknown> {
  const f = await open(path,constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await f.stat();
    requireInput(stat.isFile() && stat.size <= maximum,"config",0,"外部登记文件过大或不是普通文件");
    const buffer = Buffer.alloc(maximum+1);
    let at = 0;
    while(at < buffer.length) {
      const {bytesRead} = await f.read(buffer,at,buffer.length-at,at);
      if (bytesRead === 0) break;
      at += bytesRead;
    }
    requireInput(at <= maximum,"config",at,"外部登记文件超过容量上限");
    try {
      return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(buffer.subarray(0,at))) as unknown;
    } catch {
      throw new InputError("config_syntax",0,"外部登记的 JSON 无法解析");
    }
  } finally {
    await f.close();
  }
}

export function reportFingerprint(result: ReadReport): string {
  const ledger = result.ledger;
  return createHash("sha256").update(JSON.stringify({
    fault:result.fault, committed:result.committed, consumed:result.consumed,
    history:ledger.history(), books:ledger.books(),tickets:ledger.tickets(),
  })).digest("hex");
}

export async function compareReads(path: string,catalog: Catalog,widths: number[]) {
  requireInput(widths.length >= 2 && widths.length <= 6 && new Set(widths).size === widths.length,
    "widths",0,"任选两到六个不同的读取宽度");
  const results = [];
  for (const width of widths) {
    const report = await scanFile(path,catalog,width,true);
    results.push({width,digest:report.digest,fingerprint:reportFingerprint(report),
      committed:report.committed,fault:report.fault});
  }
  const baseline=results[0];
  return {match:results.every(row=>row.digest===baseline.digest && row.fingerprint===baseline.fingerprint),results};
}

export async function readAt(file: FileHandle, from: number, to: number) {
  requireInput(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && to > from && to-from <= 64*1024,
    "range",from,"原始书目范围超出限制");
  const block=Buffer.alloc(to-from);
  let at=0;
  while(at<block.length) {
    const {bytesRead}=await file.read(block,at,block.length-at,from+at);
    requireInput(bytesRead,"evidence_short",from+at,"原始书目文件已经截短");
    at+=bytesRead;
  }
  return block;
}

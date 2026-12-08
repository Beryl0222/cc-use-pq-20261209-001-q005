import { randomUUID } from "node:crypto";
import { open,link,unlink } from "node:fs/promises";
import { dirname,basename,join } from "node:path";
import { InputError } from "./markup.js";

export const format=(value:unknown)=>JSON.stringify(value,null,2)+"\n";

export function writeOutput(target:string,value:unknown) {
  return writeBytes(target,Buffer.from(format(value)));
}

export async function writeBytes(target:string,bytes:Uint8Array) {
  const parent=dirname(target);
  const source=join(parent,"."+basename(target)+"-"+randomUUID()+".staged");
  const handle=await open(source,"wx",0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(source,target);
    } catch(error) {
      if((error as NodeJS.ErrnoException).code==="EEXIST"){
        throw new InputError("output_exists",0,"请指定尚未存在的报告路径");
      }
      throw error;
    }
    const dir=await open(parent,"r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } finally {
    await unlink(source);
  }
}

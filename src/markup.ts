export interface Bytes {
  from: number;
  to: number;
}

export interface Token {
  kind: "open" | "close" | "empty" | "text";
  name: string;
  fields: Record<string, string>;
  value: string;
  bytes: Bytes;
  attributes: Record<string, Bytes>;
}

export class InputError extends Error {
  constructor(readonly code: string, readonly at: number, message: string) {
    super(message);
  }
}

const utf8 = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true});
const entity: Record<string,string> = Object.assign(Object.create(null),{
  amp:"&", lt:"<", gt:">", quot:'"', apos:"'",
});

export function requireInput(ok: unknown, code: string, at: number, message: string): asserts ok {
  if (!ok) throw new InputError(code, at, message);
}

function entities(text: string, at: number): string {
  let position = 0;
  const parts = [];
  while (position < text.length) {
    const start = text.indexOf("&",position);
    if (start === -1) {
      parts.push(text.slice(position));
      break;
    }
    parts.push(text.slice(position,start));
    const end = text.indexOf(";",start+1);
    const id = end === -1 ? "" : text.slice(start+1,end);
    requireInput(Object.hasOwn(entity,id),"entity",at + Buffer.byteLength(text.slice(0,start)),"书目材料含不支持的转义");
    parts.push(entity[id]);
    position = end+1;
  }
  return parts.join("");
}

function character(byte: number): boolean {
  return byte >= 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function decode(data: Uint8Array, base: number): string {
  for (const [i,byte] of data.entries()) {
    requireInput(character(byte),"control",base+i,"书目材料含控制字符");
  }
  try {
    return utf8.decode(data);
  } catch {
    throw new InputError("utf8",base,"材料不是合法的 UTF-8");
  }
}

function nameCharacter(letter: string | undefined, first: boolean): boolean {
  return letter !== undefined && (first ? /[a-z]/ : /[a-z0-9-]/).test(letter);
}

class Tag {
  private index = 1;

  constructor(private readonly text: string, private readonly bytes: Bytes) {}

  private fail(code: string, message: string): never {
    throw new InputError(code,this.offset(),message);
  }

  private offset(): number {
    return this.bytes.from + Buffer.byteLength(this.text.slice(0,this.index));
  }

  private skip(letter: string): boolean {
    if (this.text[this.index] !== letter) return false;
    this.index++;
    return true;
  }

  private blank(): boolean {
    const start = this.index;
    while (this.index < this.text.length && /[\t\r\n ]/.test(this.text[this.index])) this.index++;
    return this.index !== start;
  }

  private name(): string {
    const start = this.index;
    if (!nameCharacter(this.text[start],true)) this.fail("name","标签或属性名不正确");
    this.index++;
    while (nameCharacter(this.text[this.index],false)) this.index++;
    if (this.index-start > 36) this.fail("name","标签或属性名称过长");
    return this.text.slice(start,this.index);
  }

  private attribute(): {value:string; range:Bytes} {
    this.blank();
    if (!this.skip("=")) this.fail("attribute","属性缺少等号");
    this.blank();
    const quote = this.text[this.index];
    if (!(quote === '"' || quote === "'")) this.fail("attribute","属性缺少成对引号");
    const from = ++this.index;
    const base = this.offset();
    const end = this.text.indexOf(quote,from);
    if (end === -1) this.fail("attribute","属性引号未关闭");
    const value = this.text.slice(from,end);
    this.index = end;
    const to = this.offset();
    this.index++;
    if (value.includes("<")) this.fail("attribute","属性中的小于号需要转义");
    return {value:entities(value,base),range:{from:base,to}};
  }

  read(): Token {
    const closing = this.skip("/");
    const name = this.name();
    const fields: Record<string,string> = Object.create(null);
    const attributes: Record<string,Bytes> = Object.create(null);
    let kind: Token["kind"] = closing ? "close" : "open";
    for (;;) {
      const separated = this.blank();
      if (!closing && this.skip("/")) {
        kind = "empty";
        if (!this.skip(">")) this.fail("tag","空标签缺少结束标记");
        break;
      }
      if (this.skip(">")) break;
      if (closing || !separated) this.fail("tag","标签结尾或属性边界不正确");
      const key = this.name();
      if (Object.hasOwn(fields,key)) this.fail("attribute","重复的书目字段");
      const next = this.attribute();
      fields[key] = next.value;
      attributes[key] = next.range;
    }
    if (this.index !== this.text.length) this.fail("tag","标签后面有意外内容");
    return {kind,name,fields,attributes,bytes:this.bytes,value:""};
  }
}

const LT=60;
const GT=62;
const LIMIT=32768;

/** Scan the restricted exchange grammar. Each token has a half-open byte span. */
export class Scanner {
  private region: "text" | "tag" = "text";
  private quote = 0;
  private length = 0;
  private position = 0;
  private start = 0;
  private readonly buffer = Buffer.alloc(LIMIT);
  private sealed = false;

  get at(): number {
    return this.position;
  }

  private emit(consumer: (token:Token)=>void): void {
    if (!this.length) return;
    const bytes = {from:this.start,to:this.start+this.length};
    const text = decode(this.buffer.subarray(0,this.length),this.start);
    const token = this.region === "tag" ? new Tag(text,bytes).read() :
      {kind:"text" as const, name:"", value:entities(text,this.start), fields:{}, attributes:{}, bytes};
    this.length = 0;
    consumer(token);
  }

  private append(byte: number): void {
    requireInput(this.length < this.buffer.length,"token_limit",this.position,"单个标记或文本超过 32 KiB");
    this.buffer[this.length++] = byte;
    this.position++;
  }

  push(chunk: Uint8Array, consumer: (token:Token)=>void): void {
    requireInput(!this.sealed,"state",this.position,"本次读取已经结束");
    try {
      for (const byte of chunk) {
        if (this.region === "text") {
          if (byte === LT) {
            this.emit(consumer);
            this.start = this.position;
            this.region = "tag";
          }
          this.append(byte);
          continue;
        }
        this.append(byte);
        if (this.quote !== 0) {
          if (byte === this.quote) this.quote = 0;
          continue;
        }
        if (byte === 34 || byte === 39) this.quote = byte;
        if (byte === GT) {
          this.emit(consumer);
          this.region = "text";
          this.start = this.position;
        }
      }
    } catch (error) {
      this.sealed = true;
      throw error;
    }
  }

  finish(consumer: (token:Token)=>void): void {
    requireInput(!this.sealed,"state",this.position,"本次读取已经结束");
    this.sealed = true;
    requireInput(this.region !== "tag","truncated",this.start,"文件在书目标记内结束");
    this.emit(consumer);
  }
}

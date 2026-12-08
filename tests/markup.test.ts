import assert from "node:assert/strict";
import test from "node:test";
import { InputError, Scanner } from "../src/markup.js";
import { batch,book,load,move,samples,scan } from "./fixtures.js";

test("文字、引号和标签内相邻分片不改变事件及半开字节范围",()=>{
  const raw=Buffer.from("<title note='A&gt;B / 小书' second=\"text > end\">ខ្មែរ &amp; 中文</title>\r\n","utf8");
  const expected=scan(raw,[]);
  for(let offset=0;offset<=raw.length;offset++) {
    assert.deepEqual(scan(raw,[offset,offset]),expected);
  }
  assert.deepEqual(scan(raw,Array.from({length:raw.length-1},(_,i)=>i+1)),expected);
  assert.deepEqual(expected.map(row=>row.kind),["open","text","close","text"]);
  assert.equal(expected[0].fields.note,"A>B / 小书");
  assert.equal(expected[0].fields.second,"text > end");
  assert.equal(expected[1].value,"ខ្មែរ & 中文");
  const {from,to}=expected[0].attributes.note;
  assert.equal(raw.subarray(from,to).toString(),"A&gt;B / 小书");
  assert.equal(expected[2].bytes.from,expected[1].bytes.to);
  assert.equal(expected.at(-1)?.bytes.to,raw.length);
});

test("标准的五种替换每个只解一次，已有字节范围不会按转义后长度压缩",()=>{
  const raw=Buffer.from("<a f='&quot;&apos;'>&lt;&gt;&amp;amp;</a>");
  const tokens=scan(raw,[6,11,25,34]);
  assert.equal(tokens[0].fields.f,"\"'");
  assert.equal(tokens[1].value,"<>&amp;");
  assert.equal(raw.subarray(tokens[1].bytes.from,tokens[1].bytes.to).toString(),"&lt;&gt;&amp;amp;");
  assert.ok(tokens[0].attributes.f.to-tokens[0].attributes.f.from>2);
});

test("未知实体、标签重复参数和不完整边界在不同分块下报相同位置",()=>{
  const cases=[
    ["<n>中文 &other;</n>","entity"],
    ["<n x='v' x='k'>","attribute"],
    ["<n x='v'","truncated"],
    ["<n field='0'/","truncated"],
    ["<n x='<'/>","attribute"],
    ["<n x=3/>","attribute"],
    ["<n x='x'y='z'/>","tag"],
    ["</n extra='1'>","tag"],
    ["<?meta?>","name"],
    ["<!DOCTYPE sample>","name"],
  ];
  for(const [text,expected] of cases){
    const bytes=Buffer.from(text);
    let position=-1;
    for(const cuts of [[],[1,2],Array.from({length:bytes.length-1},(_,i)=>i+1)]) {
      assert.throws(()=>scan(bytes,cuts),(error:unknown)=>{
        assert.ok(error instanceof InputError);
        assert.equal(error.code,expected);
        if(position<0) position=error.at;
        assert.equal(error.at,position);
        return true;
      });
    }
  }
});

test("遇到非法 UTF-8 与控制字节时区分错误；出错后不接纳后续流",()=>{
  for(const [value,code] of [[0,"control"],[0xc1,"utf8"]] as const) {
    const part=Buffer.concat([Buffer.from("<a>"),Buffer.from([value]),Buffer.from("</a>")]);
    const scanner=new Scanner();
    scanner.push(part.subarray(0,4),()=>{});
    assert.throws(()=>scanner.push(part.subarray(4),()=>{}),
      (error:unknown)=>error instanceof InputError && error.code===code && error.at===3);
    assert.throws(()=>scanner.push(Buffer.from("<ok/>"),()=>{}),/已经结束/);
  }
});

test("未闭引号或连续文本达到上限即停止接收，无需等待文件结束",()=>{
  for(const sample of ["<x name='"+ "q".repeat(40000),"t".repeat(40000)]) {
    const scanner=new Scanner();
    let published=0;
    assert.throws(()=>scanner.push(Buffer.from(sample),()=>published++),
      (error:unknown)=>error instanceof InputError&&error.code==="token_limit"&&error.at===32768);
    assert.equal(published,0);
    assert.equal(scanner.at,32768);
  }
});

test("批次标签、书名门槛和完成闭合都有独立的业务要求",async()=>{
  const {catalog}=await samples();
  const cases=[
    [book(),"batch"],
    [batch("Same",1,"") .replace("</batch>",""),"open_batch"],
    [batch("T",1,"<book sku='A' language='zh' copies='1' edition='1'>a<i>b</i></book>"),"title"],
    [batch("T",1,book("H","zh",1,1,"x".repeat(281))),"title_limit"],
    [batch("T",1,book("H","zh",1,1,"\n")),"title"],
    [batch("T",1,book().replace('copies="7"','copies="07"')),"copies"],
    [batch("T",1,book().replace('language="zh"','language="ZH"')),"language"],
    [batch("T",1,"<cancel/>"+book()),"cancelled"],
    [batch("T",1,move("unknown","Z",1)),"record"],
    [batch("T",1,"", "donor","2026-02-30"),"date"],
    [batch("T",1,batch("Nested",2,"")),"overlap"],
  ];
  for(const [text,code] of cases) {
    assert.throws(()=>load(text,catalog,3),(error:unknown)=>error instanceof InputError && error.code===code,text);
  }
});

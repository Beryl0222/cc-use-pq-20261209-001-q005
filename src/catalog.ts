import { identifier, language, whole } from "./exchange.js";
import { requireInput } from "./markup.js";

interface Source {
  id: string;
  languages: Set<string>;
  sites: Set<string>;
  maximum: number;
}

interface Site {
  id: string;
  name: string;
  languages: Map<string,number>;
}

function object(value: unknown, expected: string[], at: number): Record<string,unknown> {
  requireInput(value && typeof value === "object" && !Array.isArray(value),"config",at,"需要登记对象");
  const row = value as Record<string,unknown>;
  requireInput(expected.length === Object.keys(row).length && expected.every(key => Object.hasOwn(row,key)),
    "config",at,"站点登记字段不符");
  return row;
}

function records(value: unknown, max: number, at: number): unknown[] {
  requireInput(Array.isArray(value) && value.length > 0 && value.length <= max,"config",at,"登记清单的记录数不合法");
  return value;
}

function title(value: unknown, at: number): string {
  requireInput(typeof value === "string" && value.trim() && value.length <= 120,"config",at,"站点名称不合法");
  return value;
}

function distinct(input: unknown, read: (entry:unknown,at:number)=>string, at: number): Set<string> {
  const rows = records(input,128,at).map(value => read(value,at));
  const values = new Set(rows);
  requireInput(values.size === rows.length,"config",at,"授权清单包含重复项");
  return values;
}

export class Catalog {
  private readonly sources = new Map<string,Source>();
  private readonly sites = new Map<string,Site>();

  constructor(value: unknown) {
    const root = object(value,["sources","sites"],0);
    for (const [index,value] of records(root.sites,128,0).entries()) {
      const row = object(value,["id","name","capacity"],index);
      const id = identifier(row.id,"site",index);
      requireInput(!this.sites.has(id),"config",index,"站点重复登记");
      const languages = new Map<string,number>();
      for (const item of records(row.capacity,32,index)) {
        const cap = object(item,["language","limit"],index);
        const locale = language(cap.language,index);
        requireInput(!languages.has(locale),"config",index,"同一站点语种重复");
        languages.set(locale,whole(cap.limit,0,100000,"capacity",index));
      }
      this.sites.set(id,{id,name:title(row.name,index),languages});
    }
    for (const [index,value] of records(root.sources,128,0).entries()) {
      const row = object(value,["id","languages","sites","maximum"],index);
      const id = identifier(row.id,"source",index);
      requireInput(!this.sources.has(id),"config",index,"来源重复登记");
      const sites = distinct(row.sites,(item,at)=>identifier(item,"site",at),index);
      requireInput([...sites].every(site=>this.sites.has(site)),"config",index,"授权引用未登记站点");
      this.sources.set(id,{id,sites,languages:distinct(row.languages,language,index),
        maximum:whole(row.maximum,1,100000,"maximum",index)});
    }
  }

  site(id: string): Site | undefined {
    return this.sites.get(id);
  }

  list(): Site[] {
    return [...this.sites.values()];
  }

  source(id: string, at: number): Source {
    const source = this.sources.get(id);
    requireInput(source,"unknown_source",at,"来源未登记");
    return source;
  }

  collect(source: Source, locale: string, at: number): void {
    requireInput(source.languages.has(locale),"source_language",at,"来源无权登记该语种");
  }

  deliver(source: Source, site: string, locale: string, at: number): number {
    this.collect(source,locale,at);
    requireInput(source.sites.has(site),"source_scope",at,"来源无权向此书屋调拨");
    const limit = this.sites.get(site)?.languages.get(locale);
    requireInput(limit !== undefined,"site_language",at,"接收点无法接收此语种");
    return limit;
  }
}

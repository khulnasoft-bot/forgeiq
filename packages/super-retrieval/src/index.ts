import type { ContextPack, EvidenceRef, SearchResult } from "@super/contracts";
import { SuperDatabase } from "@super/storage";

export class RetrievalService {
  constructor(private readonly database:SuperDatabase) {}
  search(snapshotId:string,query:string,limit=20):SearchResult[] {
    if(!query.trim()) return [];
    return this.database.searchRows(snapshotId,query,Math.max(1,Math.min(limit,200)));
  }
  buildContext(snapshotId:string,query:string,maxTokens=12000,limit=40):ContextPack {
    const results=this.search(snapshotId,query,limit);
    const items:ContextPack["items"]=[]; const omissions:ContextPack["omissions"]=[];
    let used=0;
    const fileCache=new Map<string,ReturnType<SuperDatabase["getFile"]> extends infer T ? T : never>();
    for(const result of results) {
      if(!fileCache.has(result.path)) fileCache.set(result.path,this.database.getFile(snapshotId,result.path));
      const file=fileCache.get(result.path)?.analysis;
      if(!file) { omissions.push({path:result.path,reason:"source evidence is missing from the selected snapshot"}); continue; }
      const symbol=file.symbols.find(entry=>entry.name===result.title);
      const evidence:EvidenceRef={path:file.path,contentHash:file.contentHash,...(symbol?{symbol:symbol.name,startLine:symbol.startLine,endLine:symbol.endLine}:{})};
      const summary=[result.kind,result.body].filter(Boolean).join(" — ");
      const item={path:result.path,title:result.title,summary,evidence};
      const estimate=Math.ceil((item.path.length+item.title.length+item.summary.length+JSON.stringify(evidence).length)/4)+8;
      if(used+estimate>maxTokens) { omissions.push({path:result.path,reason:`context budget exceeded (estimated ${estimate} tokens)`}); continue; }
      items.push(item); used+=estimate;
    }
    return {query,snapshotId,estimatedTokens:used,maxTokens,items,omissions};
  }
}

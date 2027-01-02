import type { AnalyzedFile, ArtifactEnvelope, EvidenceRef, RepositoryAnalysis } from "@super/contracts";
import { ArtifactService } from "@super/artifacts";

export interface BrainBuildResult { snapshotId:string; artifacts:ArtifactEnvelope[]; fileCount:number; symbolCount:number; moduleCount:number; edgeCount:number; }
interface ModuleGroup { path:string; files:AnalyzedFile[]; }
function modulePath(filePath:string):string { const dir=filePath.includes("/")?filePath.slice(0,filePath.lastIndexOf("/")):"."; return dir===""?".":dir; }
function evidence(file:AnalyzedFile, symbol?:string, startLine?:number, endLine?:number):EvidenceRef {
  return {path:file.path,contentHash:file.contentHash,...(symbol?{symbol}:{}),...(startLine?{startLine}:{}),...(endLine?{endLine}:{})};
}
function groupModules(files:AnalyzedFile[]):ModuleGroup[] {
  const groups=new Map<string,AnalyzedFile[]>();
  for(const file of files){const key=modulePath(file.path);const group=groups.get(key)??[];group.push(file);groups.set(key,group);}
  return [...groups.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([path,files])=>({path,files}));
}
export class BrainBuilder {
  constructor(private readonly artifacts:ArtifactService) {}
  async build(repositoryId:string,snapshotId:string,analysis:RepositoryAnalysis):Promise<BrainBuildResult> {
    const modules=groupModules(analysis.files);
    const allEvidence=analysis.files.map(file=>evidence(file));
    const languageCounts:Record<string,number>={};
    for(const file of analysis.files) languageCounts[file.language]=(languageCounts[file.language]??0)+1;
    const symbolCount=analysis.files.reduce((n,file)=>n+file.symbols.length,0);
    const edges=analysis.files.flatMap(file=>file.imports.map(imp=>({source:file.path,specifier:imp.specifier,target:imp.resolvedPath??null,kind:imp.kind})));
    const artifacts:ArtifactEnvelope[]=[];
    artifacts.push(await this.artifacts.create({type:"repository",repositoryId,snapshotId,evidence:allEvidence.slice(0,500),payload:{
      name:analysis.root.split(/[\/]/).filter(Boolean).at(-1)??"repository",rootKind:"local-worktree",
      summary:{files:analysis.files.length,symbols:symbolCount,modules:modules.length,edges:edges.length,languages:languageCounts},
      sourceAnalysis:analysis.metadata??null,
      modules:modules.map(m=>({path:m.path,fileCount:m.files.length,symbolCount:m.files.reduce((n,f)=>n+f.symbols.length,0)})),
      claims:[{statement:`Repository contains ${analysis.files.length} analyzed source files.`,confidence:"deterministic",evidence:allEvidence.slice(0,100)}]
    }}));
    const moduleArtifacts:ArtifactEnvelope[]=[];
    for(const module of modules) {
      const moduleEvidence=module.files.flatMap(file=>file.symbols.length?file.symbols.map(s=>evidence(file,s.name,s.startLine,s.endLine)):[evidence(file)]);
      const symbols=module.files.flatMap(file=>file.symbols);
      const imports=module.files.flatMap(file=>file.imports.map(imp=>({source:file.path,specifier:imp.specifier,target:imp.resolvedPath??null,kind:imp.kind})));
      const artifact=await this.artifacts.create({type:"module",repositoryId,snapshotId,evidence:moduleEvidence.slice(0,500),parentIds:[artifacts[0]!.id],payload:{
        path:module.path,files:module.files.map(f=>({path:f.path,hash:f.contentHash,language:f.language})),
        symbols:symbols.map(s=>({name:s.name,kind:s.kind,path:s.path,startLine:s.startLine,endLine:s.endLine,exported:s.exported,signature:s.signature??null})),
        imports,summary:`${module.files.length} files and ${symbols.length} symbols in ${module.path}`
      }});
      moduleArtifacts.push(artifact);
    }
    artifacts.push(...moduleArtifacts);
    artifacts.push(await this.artifacts.create({type:"architecture",repositoryId,snapshotId,evidence:allEvidence.slice(0,500),parentIds:[artifacts[0]!.id,...moduleArtifacts.map(a=>a.id)],payload:{
      modules:modules.map(m=>m.path),edges,externalImports:[...new Set(edges.filter(e=>!e.target).map(e=>e.specifier))].sort(),
      moduleDependencies:[...new Set(edges.filter(e=>e.target).map(e=>`${modulePath(e.source)} -> ${modulePath(e.target!)}`))].sort(),
      workspacePackages:analysis.metadata?.workspaces??[],
      workspaceDependencyEdges:analysis.metadata?.packageEdges??[],
      hostDependencyEdges:analysis.metadata?.dependencyEdges??[],
      languageCoverage:analysis.metadata?.languageCoverage??null,
      indexer:analysis.metadata?.indexer??null,
      notes:["Source import edges are normalized from indexed file imports.","Host dependency edges and workspace package edges are preserved separately when supplied.","Runtime, reflection, generated-code and package-manager semantics may not be represented."]
    }}));
    return {snapshotId,artifacts,fileCount:analysis.files.length,symbolCount,moduleCount:modules.length,edgeCount:edges.length};
  }
}

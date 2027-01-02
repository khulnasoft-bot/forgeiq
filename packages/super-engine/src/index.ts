import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ArtifactService, canonicalJson, sha256 } from "@super/artifacts";
import { BrainBuilder } from "@super/brain";
import { MemoryItemSchema, SuperConfigSchema, type MemoryItem, type RepositoryAnalysis, type RepositoryAnalysisAdapter, type SuperConfig, type EvidenceRef } from "@super/contracts";
import { SuperDatabase } from "@super/storage";
import { RetrievalService } from "@super/retrieval";

const IGNORE_BLOCK=`
# Super AI local runtime data
/.super/state.sqlite
/.super/state.sqlite-wal
/.super/state.sqlite-shm
/.super/cache/
/.super/locks/
/.super/embeddings/
/.tempcodeStorage/
`;
const DEFAULT_CONFIG:Omit<SuperConfig,"repositoryId">={
  version:1,
  storage:{databasePath:".super/state.sqlite",artifactDirectory:"artifacts",temporaryDirectory:".tempcodeStorage"},
  indexing:{include:[],exclude:["**/node_modules/**","**/.git/**","**/dist/**","**/build/**","**/coverage/**","**/.next/**","**/.turbo/**","**/.super/**","**/.tempcodeStorage/**","**/.env","**/.env.*","**/*secret*","**/*credential*"],followSymlinks:false,maxFileBytes:1_000_000,maxFiles:100_000},
  retrieval:{defaultLimit:20,maxContextTokens:12_000},
  ai:{enabled:false}
};
interface Manifest {version:1;repositoryId:string;currentSnapshotId:string|null;schemaVersion:string;analyzer:{name:string;version:string};updatedAt:string;fingerprint:string|null}
export interface IndexResult {snapshotId:string;fingerprint:string;changed:boolean;fileCount:number;symbolCount:number;moduleCount:number;edgeCount:number;artifactIds:string[]}
export interface EngineStatus {root:string;repositoryId:string;currentSnapshotId:string|null;branch:string|null;commitSha:string|null;stats:{snapshots:number;files:number;symbols:number;modules:number;edges:number;artifacts:number}}

async function atomicWrite(filename:string,content:string):Promise<void> {
  await mkdir(path.dirname(filename),{recursive:true}); const temp=`${filename}.${randomUUID()}.tmp`;
  await writeFile(temp,content,{encoding:"utf8",mode:0o600,flag:"wx"});
  await rename(temp,filename);
}
function safeJoin(root:string,relative:string):string {
  if(path.isAbsolute(relative)) throw new Error(`Storage paths must be relative: ${relative}`);
  const full=path.resolve(root,relative); const rel=path.relative(root,full);
  if(rel==="." || rel==="" || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`Storage path escapes repository: ${relative}`);
  return full;
}
async function ensureDirectoryNoSymlinks(root:string,relative:string,mode=0o700):Promise<string> {
  const normalized=path.normalize(relative);
  if(path.isAbsolute(normalized) || normalized==="." || normalized===".." || normalized.startsWith(`..${path.sep}`)) throw new Error(`Invalid storage directory: ${relative}`);
  let current=root;
  for(const segment of normalized.split(path.sep)) {
    current=path.join(current,segment);
    try {
      const info=await lstat(current);
      if(info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Storage directory must not be a symlink or non-directory: ${current}`);
    } catch(error) {
      if((error as NodeJS.ErrnoException).code!=="ENOENT") throw error;
      try { await mkdir(current,{mode}); }
      catch(createError) { if((createError as NodeJS.ErrnoException).code!=="EEXIST") throw createError; }
      const createdInfo=await lstat(current);
      if(createdInfo.isSymbolicLink() || !createdInfo.isDirectory()) throw new Error(`Storage directory must not be a symlink or non-directory: ${current}`);
    }
    await chmod(current,mode);
  }
  return current;
}
async function assertRegularFileNoSymlink(filename:string,label:string):Promise<void> {
  try {
    const info=await lstat(filename);
    if(info.isSymbolicLink() || !info.isFile()) throw new Error(`${label} must be a regular file and must not be a symlink`);
  } catch(error) {
    if((error as NodeJS.ErrnoException).code!=="ENOENT") throw error;
  }
}
function gitValue(root:string,args:string[]):string|null {
  try { return execFileSync("git",["-C",root,...args],{encoding:"utf8",stdio:["ignore","pipe","ignore"],timeout:3000}).trim()||null; }
  catch { return null; }
}

export async function initializeRepository(root:string):Promise<{root:string;config:SuperConfig;created:boolean}> {
  const requestedRoot=path.resolve(root); await mkdir(requestedRoot,{recursive:true});
  const absolute=await realpath(requestedRoot);
  const superDirectory=await ensureDirectoryNoSymlinks(absolute,".super");
  const configPath=path.join(superDirectory,"config.json"); let config:SuperConfig; let created=false;
  await assertRegularFileNoSymlink(configPath,".super/config.json");
  try { config=SuperConfigSchema.parse(JSON.parse(await readFile(configPath,"utf8"))); }
  catch(error) {
    if((error as NodeJS.ErrnoException).code!=="ENOENT") throw new Error(`Invalid .super/config.json: ${error instanceof Error?error.message:String(error)}`);
    config=SuperConfigSchema.parse({...DEFAULT_CONFIG,repositoryId:randomUUID()});
    await atomicWrite(configPath,`${JSON.stringify(config,null,2)}
`); created=true;
  }
  if(config.ai.enabled) throw new Error("AI enrichment is not implemented in this deterministic MVP; keep ai.enabled=false until a provider adapter is installed.");
  if(config.indexing.followSymlinks) throw new Error("Symlink traversal is not supported by this MVP; keep indexing.followSymlinks=false.");
  const dbPath=safeJoin(absolute,config.storage.databasePath); const artifactDir=safeJoin(absolute,config.storage.artifactDirectory); const tempDir=safeJoin(absolute,config.storage.temporaryDirectory);
  const dbRelative=path.relative(absolute,dbPath); const artifactRelative=path.relative(absolute,artifactDir); const tempRelative=path.relative(absolute,tempDir);
  const inside=(candidate:string,parent:string)=>candidate===parent || candidate.startsWith(`${parent}${path.sep}`);
  if(dbRelative===path.join(".super") || !inside(dbRelative,path.join(".super"))) throw new Error("databasePath must be stored inside .super");
  if(inside(artifactRelative,".super") || inside(tempRelative,".super")) throw new Error("artifactDirectory and temporaryDirectory must not be inside .super");
  for(const protectedDirectory of [".git","node_modules",".github"]) {
    if(inside(artifactRelative,protectedDirectory) || inside(tempRelative,protectedDirectory)) throw new Error(`artifactDirectory and temporaryDirectory must not overlap ${protectedDirectory}`);
  }
  if([".super/config.json",".super/manifest.json"].includes(dbRelative)) throw new Error("databasePath must not overwrite Super configuration or manifest files");
  if(inside(dbRelative,artifactRelative) || inside(artifactRelative,dbRelative) || inside(dbRelative,tempRelative) || inside(tempRelative,dbRelative)) throw new Error("databasePath must not overlap artifactDirectory or temporaryDirectory");
  if(inside(artifactRelative,tempRelative) || inside(tempRelative,artifactRelative)) throw new Error("artifactDirectory and temporaryDirectory must not overlap");
  await ensureDirectoryNoSymlinks(absolute,path.dirname(dbRelative));
  await ensureDirectoryNoSymlinks(absolute,artifactRelative);
  await ensureDirectoryNoSymlinks(absolute,tempRelative);
  try {
    const dbInfo=await lstat(dbPath);
    if(dbInfo.isSymbolicLink() || !dbInfo.isFile()) throw new Error("databasePath must be a regular file and must not be a symlink");
  } catch(error) { if((error as NodeJS.ErrnoException).code!=="ENOENT") throw error; }
  const gitignore=path.join(absolute,".gitignore");
  await assertRegularFileNoSymlink(gitignore,".gitignore");
  let existing=""; try { existing=await readFile(gitignore,"utf8"); } catch(error) { if((error as NodeJS.ErrnoException).code!=="ENOENT") throw error; }
  if(!existing.includes("# Super AI local runtime data")) await atomicWrite(gitignore,existing+IGNORE_BLOCK);
  const db=await SuperDatabase.open(dbPath);
  const artifactService=new ArtifactService(absolute,config.storage.artifactDirectory,db);
  await artifactService.recover(); db.close();
  const manifestPath=path.join(superDirectory,"manifest.json");
  await assertRegularFileNoSymlink(manifestPath,".super/manifest.json");
  try {
    const manifest=JSON.parse(await readFile(manifestPath,"utf8")) as Manifest;
    if(manifest.repositoryId!==config.repositoryId) throw new Error("manifest repositoryId does not match config repositoryId");
  } catch(error) {
    if((error as NodeJS.ErrnoException).code==="ENOENT") await atomicWrite(manifestPath,`${JSON.stringify({version:1,repositoryId:config.repositoryId,currentSnapshotId:null,schemaVersion:"1.0.0",analyzer:{name:"none",version:"0"},updatedAt:new Date().toISOString(),fingerprint:null},null,2)}\n`);
    else throw new Error(`Invalid .super/manifest.json: ${error instanceof Error?error.message:String(error)}`);
  }
  return {root:absolute,config,created};
}

export class SuperEngine {
  readonly database:SuperDatabase;
  readonly artifacts:ArtifactService;
  readonly brain:BrainBuilder;
  readonly retrieval:RetrievalService;
  private constructor(readonly root:string,readonly config:SuperConfig,database:SuperDatabase,readonly adapter:RepositoryAnalysisAdapter) {
    this.database=database; this.artifacts=new ArtifactService(root,config.storage.artifactDirectory,database);
    this.brain=new BrainBuilder(this.artifacts); this.retrieval=new RetrievalService(database);
  }
  static async open(root:string,adapter:RepositoryAnalysisAdapter):Promise<SuperEngine> {
    const initialized=await initializeRepository(root);
    const db=await SuperDatabase.open(safeJoin(initialized.root,initialized.config.storage.databasePath));
    return new SuperEngine(initialized.root,initialized.config,db,adapter);
  }
  close():void { this.database.close(); }
  async index():Promise<IndexResult> {
    const latest=this.database.getLatestSnapshot(this.config.repositoryId);
    const previousFiles=latest?this.database.getFiles(latest.id):[];
    const analysis:RepositoryAnalysis=await this.adapter.analyze({root:this.root,config:this.config,...(previousFiles?{previousFiles}:{})});
    const commitSha=gitValue(this.root,["rev-parse","HEAD"]);
    const branch=gitValue(this.root,["branch","--show-current"]);
    const fingerprint=sha256(canonicalJson({commitSha,branch,files:analysis.files.map(file=>({path:file.path,contentHash:file.contentHash}))}));
    if(latest?.fingerprint===fingerprint) {
      let manifest=await this.readManifest();
      const existing=(await this.artifacts.list(this.config.repositoryId,10000)).filter(a=>a.snapshotId===latest.id);
      if(manifest.currentSnapshotId!==latest.id && existing.some(a=>a.type==="repository") && existing.some(a=>a.type==="architecture")) {
        manifest={version:1,repositoryId:this.config.repositoryId,currentSnapshotId:latest.id,schemaVersion:"1.0.0",analyzer:{name:this.adapter.name,version:this.adapter.version},updatedAt:new Date().toISOString(),fingerprint};
        await atomicWrite(path.join(this.root,".super","manifest.json"),`${JSON.stringify(manifest,null,2)}\n`);
      }
      if(manifest.currentSnapshotId===latest.id) {
        const stats=this.database.stats(this.config.repositoryId);
        return {snapshotId:latest.id,fingerprint,changed:false,fileCount:stats.files,symbolCount:stats.symbols,moduleCount:stats.modules,edgeCount:stats.edges,artifactIds:existing.map(a=>a.id)};
      }
    }
    const snapshotId=randomUUID(); const createdAt=new Date().toISOString();
    this.database.persistSnapshot({id:snapshotId,repositoryId:this.config.repositoryId,commitSha,branch,fingerprint,createdAt,files:analysis.files});
    let brainResult;
    try {
      this.database.rebuildSearchIndex(snapshotId);
      brainResult=await this.brain.build(this.config.repositoryId,snapshotId,analysis);
      this.database.completeSnapshot(snapshotId);
    } catch(error) {
      this.database.clearSearchIndex(snapshotId);
      this.database.failSnapshot(snapshotId);
      throw error;
    }
    const manifest:Manifest={version:1,repositoryId:this.config.repositoryId,currentSnapshotId:snapshotId,schemaVersion:"1.0.0",analyzer:{name:this.adapter.name,version:this.adapter.version},updatedAt:new Date().toISOString(),fingerprint};
    await atomicWrite(path.join(this.root,".super","manifest.json"),`${JSON.stringify(manifest,null,2)}\n`);
    this.database.setMetadata("current_snapshot_id",snapshotId);
    return {snapshotId,fingerprint,changed:true,fileCount:brainResult.fileCount,symbolCount:brainResult.symbolCount,moduleCount:brainResult.moduleCount,edgeCount:brainResult.edgeCount,artifactIds:brainResult.artifacts.map(a=>a.id)};
  }
  async status():Promise<EngineStatus> {
    const manifest=await this.readManifest();
    return {root:this.root,repositoryId:this.config.repositoryId,currentSnapshotId:manifest.currentSnapshotId,branch:gitValue(this.root,["branch","--show-current"]),commitSha:gitValue(this.root,["rev-parse","HEAD"]),stats:this.database.stats(this.config.repositoryId)};
  }
  async search(query:string,limit=this.config.retrieval.defaultLimit) {
    const manifest=await this.readManifest(); if(!manifest.currentSnapshotId) throw new Error("No repository snapshot exists. Run `super index` first.");
    return this.retrieval.search(manifest.currentSnapshotId,query,limit);
  }
  async context(query:string,maxTokens=this.config.retrieval.maxContextTokens) {
    const manifest=await this.readManifest(); if(!manifest.currentSnapshotId) throw new Error("No repository snapshot exists. Run `super index` first.");
    return this.retrieval.buildContext(manifest.currentSnapshotId,query,maxTokens);
  }
  async remember(input:{scope:"repository"|"agent"|"task";key:string;value:string;evidence?:EvidenceRef[];expiresAt?:string}):Promise<MemoryItem> {
    const manifest=await this.readManifest();
    if(!manifest.currentSnapshotId) throw new Error("Index the repository before saving evidence-linked memory.");
    const evidence=input.evidence??[];
    for(const ref of evidence) {
      const indexed=this.database.getFile(manifest.currentSnapshotId,ref.path);
      if(!indexed || indexed.contentHash!==ref.contentHash) throw new Error(`Memory evidence is not part of the current snapshot: ${ref.path}`);
    }
    const now=new Date().toISOString();
    const item=MemoryItemSchema.parse({id:randomUUID(),repositoryId:this.config.repositoryId,scope:input.scope,key:input.key,value:input.value,evidence,createdAt:now,...(input.expiresAt?{expiresAt:input.expiresAt}:{})});
    await this.artifacts.create({type:"memory",repositoryId:this.config.repositoryId,snapshotId:manifest.currentSnapshotId,evidence,parentIds:[],payload:{memory:item}});
    this.database.addMemory({id:item.id,repositoryId:item.repositoryId,scope:item.scope,key:item.key,value:item.value,evidenceJson:JSON.stringify(item.evidence),createdAt:item.createdAt,expiresAt:item.expiresAt??null});
    return item;
  }
  listMemories():ReturnType<SuperDatabase["listMemories"]> { return this.database.listMemories(this.config.repositoryId); }
  async validate():Promise<{databaseIntegrity:string;artifacts:{id:string;ok:boolean;reason?:string}[];ok:boolean}> {
    const integrity=this.database.integrityCheck(); const artifactResults=await this.artifacts.verifyAll(this.config.repositoryId);
    return {databaseIntegrity:integrity,artifacts:artifactResults,ok:integrity==="ok"&&artifactResults.every(a=>a.ok)};
  }
  async clean():Promise<{removed:string[]}> {
    const paths=[safeJoin(this.root,this.config.storage.temporaryDirectory),path.join(this.root,".super","cache")];
    const removed:string[]=[];
    for(const target of paths) { await rm(target,{recursive:true,force:true}); removed.push(path.relative(this.root,target)); }
    await mkdir(safeJoin(this.root,this.config.storage.temporaryDirectory),{recursive:true});
    return {removed};
  }
  async readManifest():Promise<Manifest> {
    return JSON.parse(await readFile(path.join(this.root,".super","manifest.json"),"utf8")) as Manifest;
  }
}

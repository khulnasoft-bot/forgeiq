import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { ArtifactEnvelopeSchema, type ArtifactEnvelope, type ArtifactType, type EvidenceRef } from "@super/contracts";
import { SuperDatabase } from "@super/storage";

export interface CreateArtifactInput {
  type: ArtifactType; repositoryId: string; snapshotId: string;
  payload: Record<string, unknown>; evidence?: EvidenceRef[]; parentIds?: string[];
}
export interface ArtifactVerification { id: string; ok: boolean; reason?: string; }

export function canonicalJson(value: unknown): string {
  if(value===null || typeof value!=="object") { const encoded=JSON.stringify(value); return encoded===undefined?"null":encoded; }
  if(Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record=value as Record<string,unknown>;
  return `{${Object.keys(record).filter(key=>record[key]!==undefined).sort().map(key=>`${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}
export function sha256(value:string|Uint8Array):string { return createHash("sha256").update(value).digest("hex"); }
function relativeArtifactPath(type:ArtifactType,id:string):string { return path.posix.join(type,id,"artifact.json"); }

async function ensureArtifactDirectory(root:string, directory:string):Promise<void> {
  const relative=path.relative(root,directory);
  if(!relative || relative==="." || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`Artifact directory escapes repository: ${directory}`);
  let current=root;
  for(const segment of relative.split(path.sep)) {
    current=path.join(current,segment);
    try {
      const info=await lstat(current);
      if(info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Artifact directory must not be a symlink or non-directory: ${current}`);
    } catch(error) {
      if((error as NodeJS.ErrnoException).code!=="ENOENT") throw error;
      try { await mkdir(current,{mode:0o700}); }
      catch(createError) { if((createError as NodeJS.ErrnoException).code!=="EEXIST") throw createError; }
      const info=await lstat(current);
      if(info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Artifact directory must not be a symlink or non-directory: ${current}`);
    }
    await chmod(current,0o700);
  }
}
async function assertArtifactFile(filename:string):Promise<void> {
  const info=await lstat(filename);
  if(info.isSymbolicLink() || !info.isFile()) throw new Error(`Artifact must be a regular file and must not be a symlink: ${filename}`);
}
function isWithin(root:string,filename:string):boolean {
  const relative=path.relative(root,filename);
  return relative!=="" && relative!=="." && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export class ArtifactService {
  constructor(private readonly repositoryRoot:string,private readonly artifactDirectory:string,private readonly database:SuperDatabase) {}
  async create(input:CreateArtifactInput):Promise<ArtifactEnvelope> {
    const id=randomUUID(); const createdAt=new Date().toISOString();
    const base={id,type:input.type,schemaVersion:"1.0.0",repositoryId:input.repositoryId,snapshotId:input.snapshotId,createdAt,
      parentIds:input.parentIds??[],evidence:input.evidence??[],payload:input.payload};
    const contentHash=sha256(canonicalJson(base));
    const artifact=ArtifactEnvelopeSchema.parse({...base,contentHash});
    const relativePath=relativeArtifactPath(input.type,id);
    const root=await realpath(this.repositoryRoot);
    const finalPath=path.resolve(root,this.artifactDirectory,relativePath);
    const stagingDirectory=path.resolve(root,this.artifactDirectory,".staging");
    const stagingPath=path.join(stagingDirectory,`${id}.tmp`);
    if(!isWithin(root,finalPath) || !isWithin(root,stagingDirectory)) throw new Error("Artifact path escapes repository");
    await ensureArtifactDirectory(root,path.dirname(finalPath));
    await ensureArtifactDirectory(root,stagingDirectory);
    this.database.insertArtifactPending(artifact,path.posix.join(this.artifactDirectory,relativePath));
    try {
      const handle=await open(stagingPath,"wx",0o600);
      try { await handle.writeFile(`${canonicalJson(artifact)}
`,"utf8"); await handle.sync(); }
      finally { await handle.close(); }
      await rename(stagingPath,finalPath);
      this.database.setArtifactStatus(id,"committed");
      return artifact;
    } catch(error) {
      await rm(stagingPath,{force:true}).catch(()=>undefined);
      // Keep a pending DB row when the final rename already happened; recover() can
      // verify and commit it after a transient SQLite commit failure or process crash.
      try { await lstat(finalPath); }
      catch { this.database.deleteArtifact(id); }
      throw error;
    }
  }
  async read(id:string):Promise<ArtifactEnvelope> {
    const row=this.database.getArtifact(id);
    if(!row || row.status!=="committed") throw new Error(`Committed artifact not found: ${id}`);
    const root=await realpath(this.repositoryRoot);
    const fullPath=path.resolve(root,row.relativePath);
    if(!isWithin(root,fullPath)) throw new Error(`Artifact path escapes repository: ${id}`);
    await ensureArtifactDirectory(root,path.dirname(fullPath));
    await assertArtifactFile(fullPath);
    const value=JSON.parse(await readFile(fullPath,"utf8")) as unknown;
    const artifact=ArtifactEnvelopeSchema.parse(value);
    const expected=sha256(canonicalJson({id:artifact.id,type:artifact.type,schemaVersion:artifact.schemaVersion,repositoryId:artifact.repositoryId,snapshotId:artifact.snapshotId,createdAt:artifact.createdAt,parentIds:artifact.parentIds,evidence:artifact.evidence,payload:artifact.payload}));
    if(expected!==artifact.contentHash || expected!==row.contentHash) throw new Error(`Artifact integrity check failed: ${id}`);
    return artifact;
  }
  async verifyAll(repositoryId:string):Promise<ArtifactVerification[]> {
    const rows=this.database.listArtifacts(repositoryId,10000);
    const results:ArtifactVerification[]=[];
    for(const row of rows.filter(r=>r.status==="committed")) {
      try { await this.read(row.id); results.push({id:row.id,ok:true}); }
      catch(error) { results.push({id:row.id,ok:false,reason:error instanceof Error?error.message:String(error)}); }
    }
    return results;
  }
  async recover():Promise<{committed:string[];discarded:string[]}> {
    const committed:string[]=[]; const discarded:string[]=[];
    const root=await realpath(this.repositoryRoot);
    const artifactRoot=path.resolve(root,this.artifactDirectory);
    const stagingDirectory=path.join(artifactRoot,".staging");
    if(!isWithin(root,artifactRoot) || !isWithin(root,stagingDirectory)) throw new Error("Artifact storage path escapes repository");
    await ensureArtifactDirectory(root,stagingDirectory);
    for(const row of this.database.getPendingArtifacts()) {
      if(!/^[0-9a-f-]{36}$/i.test(row.id)) { this.database.deleteArtifact(row.id); discarded.push(row.id); continue; }
      const finalPath=path.resolve(root,row.relativePath);
      const stagingPath=path.join(stagingDirectory,`${row.id}.tmp`);
      await rm(stagingPath,{force:true}).catch(()=>undefined);
      if(!isWithin(root,finalPath)) { this.database.deleteArtifact(row.id); discarded.push(row.id); continue; }
      let safeParent=false;
      try { await ensureArtifactDirectory(root,path.dirname(finalPath)); safeParent=true; }
      catch { this.database.deleteArtifact(row.id); discarded.push(row.id); continue; }
      try {
        await assertArtifactFile(finalPath);
        const content=await readFile(finalPath,"utf8");
        const artifact=ArtifactEnvelopeSchema.parse(JSON.parse(content));
        const expected=sha256(canonicalJson({id:artifact.id,type:artifact.type,schemaVersion:artifact.schemaVersion,repositoryId:artifact.repositoryId,snapshotId:artifact.snapshotId,createdAt:artifact.createdAt,parentIds:artifact.parentIds,evidence:artifact.evidence,payload:artifact.payload}));
        if(expected!==artifact.contentHash || expected!==row.contentHash) throw new Error("hash mismatch");
        this.database.setArtifactStatus(row.id,"committed"); committed.push(row.id);
      } catch {
        if(safeParent) await rm(finalPath,{force:true}).catch(()=>undefined);
        this.database.deleteArtifact(row.id); discarded.push(row.id);
      }
    }
    return {committed,discarded};
  }
  async list(repositoryId:string,limit=100) { return this.database.listArtifacts(repositoryId,limit).filter(r=>r.status==="committed"); }
}

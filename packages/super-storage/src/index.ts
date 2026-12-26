import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import type { AnalyzedFile, ArtifactEnvelope, SearchResult } from "@super/contracts";

const SEARCH_STOPWORDS = new Set([
  "a","an","the","and","or","but","to","of","in","on","for","with","by","at","from","as",
  "is","are","was","were","be","been","being","it","its","this","that","these","those",
  "add","implement","create","update","fix","remove","make","made","new","get","set"
]);

function searchTerms(query: string): string[] {
  const terms = query.trim().split(/\s+/)
    .map(term=>term.replace(/[^\p{L}\p{N}_-]/gu,""))
    .filter(term=>/[\p{L}\p{N}]/u.test(term))
    .slice(0,12);
  const content = terms.filter(term=>!SEARCH_STOPWORDS.has(term.toLowerCase()));
  return content.length ? content : terms;
}

function termPrefixes(term: string): string[] {
  const prefixes = [term];
  if (term.length >= 9) prefixes.push(term.slice(0,Math.min(term.length-3,8)));
  return prefixes;
}

function searchTokens(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function hasPrefixToken(tokens: string[], prefixes: string[]): boolean {
  return prefixes.some(prefix=>tokens.some(token=>token.startsWith(prefix)));
}

const MIGRATION_001 = readFileSync(new URL("../migrations/001-initial.sql", import.meta.url), "utf8");

export interface FileIndexRow { path: string; contentHash: string; language: string; sizeBytes: number; analysis: AnalyzedFile }
export interface ArtifactRow { id: string; repositoryId: string; snapshotId: string; type: string; schemaVersion: string; contentHash: string; relativePath: string; status: string; parentIds: string[]; createdAt: string }

export class SuperDatabase {
  readonly db: DatabaseSync;
  constructor(readonly filename: string) {
    this.db = new DatabaseSync(filename);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
    this.db.exec(MIGRATION_001);
    this.assertFts5();
  }
  static async open(filename: string): Promise<SuperDatabase> {
    await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    const database=new SuperDatabase(filename);
    try { await chmod(filename,0o600); }
    catch(error) { database.close(); throw error; }
    return database;
  }
  private assertFts5(): void {
    this.db.prepare("SELECT count(*) AS count FROM search_fts").get();
  }
  close(): void { this.db.close(); }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  setMetadata(key: string, value: string): void {
    this.db.prepare("INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key,value);
  }
  getMetadata(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM metadata WHERE key=?").get(key) as {value:string}|undefined;
    return row?.value;
  }
  getLatestSnapshot(repositoryId: string): {id:string; fingerprint:string; commitSha:string|null; branch:string|null}|undefined {
    return this.db.prepare("SELECT id, fingerprint, commit_sha AS commitSha, branch FROM snapshots WHERE repository_id=? AND status='complete' ORDER BY created_at DESC LIMIT 1").get(repositoryId) as {id:string;fingerprint:string;commitSha:string|null;branch:string|null}|undefined;
  }
  getFiles(snapshotId: string): FileIndexRow[] {
    const rows = this.db.prepare("SELECT path, content_hash AS contentHash, language, size_bytes AS sizeBytes, analysis_json AS analysisJson FROM files WHERE snapshot_id=? ORDER BY path").all(snapshotId) as Array<{path:string;contentHash:string;language:string;sizeBytes:number;analysisJson:string}>;
    return rows.map(row => ({path:row.path,contentHash:row.contentHash,language:row.language,sizeBytes:row.sizeBytes,analysis:JSON.parse(row.analysisJson) as AnalyzedFile}));
  }
  getFile(snapshotId: string, filePath: string): FileIndexRow|undefined {
    const row=this.db.prepare("SELECT path, content_hash AS contentHash, language, size_bytes AS sizeBytes, analysis_json AS analysisJson FROM files WHERE snapshot_id=? AND path=?").get(snapshotId,filePath) as {path:string;contentHash:string;language:string;sizeBytes:number;analysisJson:string}|undefined;
    return row?{path:row.path,contentHash:row.contentHash,language:row.language,sizeBytes:row.sizeBytes,analysis:JSON.parse(row.analysisJson) as AnalyzedFile}:undefined;
  }
  persistSnapshot(input: {id:string;repositoryId:string;commitSha:string|null;branch:string|null;fingerprint:string;createdAt:string;files:AnalyzedFile[]}): void {
    this.transaction(() => {
      this.db.prepare("INSERT INTO snapshots(id,repository_id,commit_sha,branch,fingerprint,created_at,status,file_count) VALUES(?,?,?,?,?,?,'building',?)").run(input.id,input.repositoryId,input.commitSha,input.branch,input.fingerprint,input.createdAt,input.files.length);
      const insertFile = this.db.prepare("INSERT INTO files(snapshot_id,path,content_hash,language,size_bytes,analysis_json) VALUES(?,?,?,?,?,?)");
      const insertSymbol = this.db.prepare("INSERT INTO symbols(snapshot_id,path,name,kind,start_line,end_line,exported,signature) VALUES(?,?,?,?,?,?,?,?)");
      const insertEdge = this.db.prepare("INSERT INTO edges(snapshot_id,source_path,target_specifier,target_path,edge_kind) VALUES(?,?,?,?,?)");
      for (const file of input.files) {
        insertFile.run(input.id,file.path,file.contentHash,file.language,file.sizeBytes,JSON.stringify(file));
        for (const symbol of file.symbols) insertSymbol.run(input.id,file.path,symbol.name,symbol.kind,symbol.startLine,symbol.endLine,symbol.exported?1:0,symbol.signature ?? "");
        for (const imp of file.imports) insertEdge.run(input.id,file.path,imp.specifier,imp.resolvedPath ?? null,imp.kind);
      }
      
    });
  }
  completeSnapshot(snapshotId:string):void { this.db.prepare("UPDATE snapshots SET status='complete' WHERE id=? AND status='building'").run(snapshotId); }
  failSnapshot(snapshotId:string):void { this.db.prepare("UPDATE snapshots SET status='failed' WHERE id=? AND status='building'").run(snapshotId); }
  clearSearchIndex(snapshotId:string):void { this.db.prepare("DELETE FROM search_fts WHERE snapshot_id=?").run(snapshotId); }
  getSnapshotById(snapshotId:string):{id:string;repositoryId:string;fingerprint:string;commitSha:string|null;branch:string|null;status:string}|undefined {
    return this.db.prepare("SELECT id,repository_id AS repositoryId,fingerprint,commit_sha AS commitSha,branch,status FROM snapshots WHERE id=?").get(snapshotId) as {id:string;repositoryId:string;fingerprint:string;commitSha:string|null;branch:string|null;status:string}|undefined;
  }
  searchRows(snapshotId: string, query: string, limit: number): SearchResult[] {
    const terms = searchTerms(query);
    if (!terms.length) return [];
    const prefixesByTerm = terms.map(term=>termPrefixes(term.toLowerCase()));
    const match = prefixesByTerm.flat().map(prefix=>`"${prefix.replaceAll('"','')}"*`).join(" OR ");
    const candidateLimit = Math.min(Math.max(limit*20,200),1000);
    const rows = this.db.prepare(`SELECT f.id, f.kind, f.path, f.title, f.body, bm25(search_fts,0,0,1,3,5,1) AS rank FROM search_fts f JOIN (SELECT path FROM files WHERE snapshot_id=?) files ON files.path=f.path WHERE f.snapshot_id=? AND search_fts MATCH ? ORDER BY rank LIMIT ?`).all(snapshotId,snapshotId,match,candidateLimit) as Array<{id:string;kind:string;path:string;title:string;body:string;rank:number}>;
    const phrase = terms.join(" ").toLowerCase();
    const scored = rows.map(row=>{
      const titleTokens = searchTokens(row.title);
      const pathTokens = searchTokens(row.path);
      const bodyTokens = searchTokens(`${row.kind} ${row.body}`);
      let matched = 0;
      let fieldScore = 0;
      for (const prefixes of prefixesByTerm) {
        const inTitle = hasPrefixToken(titleTokens,prefixes);
        const inPath = hasPrefixToken(pathTokens,prefixes);
        const inBody = hasPrefixToken(bodyTokens,prefixes);
        if (inTitle || inPath || inBody) matched += 1;
        fieldScore += inTitle ? 4 : inPath ? 2 : inBody ? 1 : 0;
      }
      const phraseHit = terms.length > 1 && `${row.title} ${row.body}`.toLowerCase().includes(phrase);
      const coverage = matched/terms.length;
      const bm25 = Math.min(50,Math.max(0,-row.rank));
      const score = (phraseHit ? 1_000_000 : 0) + coverage*10_000 + fieldScore*100 + bm25;
      return {id:row.id,kind:row.kind,path:row.path,title:row.title,body:row.body,score};
    });
    scored.sort((a,b)=> b.score-a.score || a.path.localeCompare(b.path) || a.id.localeCompare(b.id));
    const seen = new Set<string>();
    const results: SearchResult[] = [];
    for (const row of scored) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      results.push(row);
      if (results.length >= limit) break;
    }
    return results;
  }
  rebuildSearchIndex(snapshotId: string): void {
    this.transaction(() => {
      const paths = this.db.prepare("SELECT path FROM files WHERE snapshot_id=?").all(snapshotId) as Array<{path:string}>;
      const deleteStmt = this.db.prepare("DELETE FROM search_fts WHERE snapshot_id=? AND path=?");
      const insertStmt = this.db.prepare("INSERT INTO search_fts(id,snapshot_id,kind,path,title,body) VALUES(?,?,?,?,?,?)");
      for (const {path:filePath} of paths) {
        deleteStmt.run(snapshotId,filePath);
        const file = this.db.prepare("SELECT analysis_json FROM files WHERE snapshot_id=? AND path=?").get(snapshotId,filePath) as {analysis_json:string};
        const analysis = JSON.parse(file.analysis_json) as AnalyzedFile;
        for (const symbol of analysis.symbols) insertStmt.run(`${filePath}:${symbol.name}:${symbol.startLine}`,snapshotId,"symbol",filePath,symbol.name,[symbol.kind,symbol.signature ?? "",`exported ${symbol.exported}`].join(" "));
        if (!analysis.symbols.length) insertStmt.run(`${filePath}:file`,snapshotId,"file",filePath,path.basename(filePath),`${analysis.language} source file`);
      }
    });
  }
  insertArtifactPending(artifact: ArtifactEnvelope, relativePath: string): void {
    this.db.prepare("INSERT INTO artifacts(id,repository_id,snapshot_id,type,schema_version,content_hash,relative_path,status,parent_ids_json,created_at) VALUES(?,?,?,?,?,?,?,'pending',?,?)").run(artifact.id,artifact.repositoryId,artifact.snapshotId,artifact.type,artifact.schemaVersion,artifact.contentHash,relativePath,JSON.stringify(artifact.parentIds),artifact.createdAt);
  }
  setArtifactStatus(id: string, status: "committed"|"quarantined"): void { this.db.prepare("UPDATE artifacts SET status=? WHERE id=?").run(status,id); }
  deleteArtifact(id: string): void { this.db.prepare("DELETE FROM artifacts WHERE id=? AND status='pending'").run(id); }
  getPendingArtifacts(): ArtifactRow[] {
    const rows=this.db.prepare("SELECT id,repository_id AS repositoryId,snapshot_id AS snapshotId,type,schema_version AS schemaVersion,content_hash AS contentHash,relative_path AS relativePath,status,parent_ids_json AS parentIdsJson,created_at AS createdAt FROM artifacts WHERE status='pending'").all() as unknown as Array<ArtifactRow & {parentIdsJson:string}>;
    return rows.map(({parentIdsJson,...r})=>({...r,parentIds:JSON.parse(parentIdsJson) as string[]}));
  }
  listArtifacts(repositoryId: string, limit=100): ArtifactRow[] {
    const rows=this.db.prepare("SELECT id,repository_id AS repositoryId,snapshot_id AS snapshotId,type,schema_version AS schemaVersion,content_hash AS contentHash,relative_path AS relativePath,status,parent_ids_json AS parentIdsJson,created_at AS createdAt FROM artifacts WHERE repository_id=? ORDER BY created_at DESC LIMIT ?").all(repositoryId,limit) as unknown as Array<ArtifactRow & {parentIdsJson:string}>;
    return rows.map(({parentIdsJson,...r})=>({...r,parentIds:JSON.parse(parentIdsJson) as string[]}));
  }
  getArtifact(id: string): ArtifactRow|undefined {
    const r=this.db.prepare("SELECT id,repository_id AS repositoryId,snapshot_id AS snapshotId,type,schema_version AS schemaVersion,content_hash AS contentHash,relative_path AS relativePath,status,parent_ids_json AS parentIdsJson,created_at AS createdAt FROM artifacts WHERE id=?").get(id) as (ArtifactRow & {parentIdsJson:string})|undefined;
    if(!r) return undefined; const {parentIdsJson,...rest}=r; return {...rest,parentIds:JSON.parse(parentIdsJson) as string[]};
  }
  addMemory(input:{id:string;repositoryId:string;scope:string;key:string;value:string;evidenceJson:string;createdAt:string;expiresAt:string|null}):void {
    this.db.prepare("INSERT INTO memories(id,repository_id,scope,key,value,evidence_json,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(input.id,input.repositoryId,input.scope,input.key,input.value,input.evidenceJson,input.createdAt,input.expiresAt);
  }
  listMemories(repositoryId:string):Array<{id:string;scope:string;key:string;value:string;evidence:unknown[];createdAt:string;expiresAt:string|null}> {
    const rows=this.db.prepare("SELECT id,scope,key,value,evidence_json AS evidenceJson,created_at AS createdAt,expires_at AS expiresAt FROM memories WHERE repository_id=? AND (expires_at IS NULL OR expires_at>?) ORDER BY created_at DESC").all(repositoryId,new Date().toISOString()) as unknown as Array<{id:string;scope:string;key:string;value:string;evidenceJson:string;createdAt:string;expiresAt:string|null}>;
    return rows.map(({evidenceJson,...row})=>({...row,evidence:JSON.parse(evidenceJson) as unknown[]}));
  }
  integrityCheck(): string { const row=this.db.prepare("PRAGMA integrity_check").get() as {integrity_check:string}; return row.integrity_check; }
  stats(repositoryId: string): {snapshots:number;files:number;symbols:number;modules:number;edges:number;artifacts:number} {
    const latest=this.getLatestSnapshot(repositoryId);
    const snapshots=(this.db.prepare("SELECT count(*) AS n FROM snapshots WHERE repository_id=? AND status='complete'").get(repositoryId) as {n:number}).n;
    const artifacts=(this.db.prepare("SELECT count(*) AS n FROM artifacts WHERE repository_id=? AND status='committed'").get(repositoryId) as {n:number}).n;
    if(!latest) return {snapshots,files:0,symbols:0,modules:0,edges:0,artifacts};
    const files=(this.db.prepare("SELECT count(*) AS n FROM files WHERE snapshot_id=?").get(latest.id) as {n:number}).n;
    const symbols=(this.db.prepare("SELECT count(*) AS n FROM symbols WHERE snapshot_id=?").get(latest.id) as {n:number}).n;
    const modules=(this.db.prepare("SELECT count(*) AS n FROM artifacts WHERE snapshot_id=? AND type='module' AND status='committed'").get(latest.id) as {n:number}).n;
    const edges=(this.db.prepare("SELECT count(*) AS n FROM edges WHERE snapshot_id=?").get(latest.id) as {n:number}).n;
    return {snapshots,files,symbols,modules,edges,artifacts};
  }
}

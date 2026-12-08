import { removeOwnedTree } from '../../skills/comm-bridge/scripts/remove-owned-tree.js';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const maintenance = createRequire(import.meta.url)('./upgrade-maintenance.cjs');
import {CORE_DATABASES, LEGACY_CORE_DATABASES, ORIGINAL_DEPLOYMENT_DATABASES, SNAPSHOT_FORMAT_VERSION, ORIGINAL_DEPLOYMENT_FORMAT_VERSION, databasesForFormat, databaseFormatForRows, validateSnapshotManifest} from './core-db-backup-worker.js';
export {CORE_DATABASES, LEGACY_CORE_DATABASES, ORIGINAL_DEPLOYMENT_DATABASES, SNAPSHOT_FORMAT_VERSION, ORIGINAL_DEPLOYMENT_FORMAT_VERSION, databasesForFormat, databaseFormatForRows, validateSnapshotManifest};
const WORKER=fileURLToPath(new URL('./core-db-backup-worker.js',import.meta.url));
export function assertDashboardUninstalled(zylosDir) {
  let registry;
  try { registry=JSON.parse(fs.readFileSync(path.join(zylosDir,'.zylos','components.json'),'utf8')); }
  catch(error) {if(error.code==='ENOENT')return;throw error;}
  if(Object.hasOwn(registry.components || registry,'dashboard')) throw Object.assign(Error('Uninstall standalone Dashboard before upgrading.'), {
    code:'DASHBOARD_STILL_INSTALLED',
    next:'Run zylos uninstall dashboard --yes while retaining its data before retrying the upgrade.'
  });
}
export function inspectFirstDashboardTakeover(installedRoot, zylosDir) {
  const directory=path.join(installedRoot,'skills/dashboard');
  try {
    const stat=fs.lstatSync(directory);
    if(!stat.isDirectory()) throw Error('Installed Dashboard must be a regular directory');
    fs.accessSync(directory,fs.constants.R_OK);
    // A new Docker image can ship Dashboard before the mounted instance has it.
    fs.accessSync(path.join(zylosDir,'.claude/skills/dashboard/src/lib/schema-owner.js'),fs.constants.F_OK);
    return false;
  } catch(error) {
    if(error.code==='ENOENT')return true;
    throw Object.assign(Error(`Cannot inspect installed Dashboard: ${error.message}`),{code:'DASHBOARD_TAKEOVER_INVALID'});
  }
}
export function inspectDashboardOwnerManaged(zylosDir, options={}) {
  return runCoreDbWorker({action:'dashboard-state',zylosDir,...options}).dashboardOwnerManaged;
}
// Whether Core migrates the Dashboard database. A version at or above the
// owner-managed baseline is Core's; so is any existing database once the
// installed package ships Dashboard and the instance has the Core schema owner.
export function inspectCoreManagesDashboardDb(zylosDir, installedRoot, options={}) {
  if(inspectDashboardOwnerManaged(zylosDir,options)) return true;
  try {fs.lstatSync(path.join(zylosDir,'components/dashboard/dashboard.db'));}
  catch(error) {if(error.code==='ENOENT')return false; throw error;}
  return !inspectFirstDashboardTakeover(installedRoot,zylosDir);
}
function syncDir(dir){const fd=fs.openSync(dir,'r');try{maintenance.fsyncFd(fd);}finally{fs.closeSync(fd);}}
function durableJson(file,value){const fd=fs.openSync(file,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n');maintenance.fsyncFd(fd);}finally{fs.closeSync(fd);}syncDir(path.dirname(file));}
export function runCoreDbWorker(payload,{workerPath=WORKER,nodePath=process.execPath}={}) {
  const result=spawnSync(nodePath,[workerPath,JSON.stringify(payload)],{encoding:'utf8',maxBuffer:4*1024*1024,windowsHide:true});
  if(result.error||result.status!==0) {
    let failure;
    try {failure=JSON.parse(result.stdout).error;} catch {}
    const error=Object.assign(new Error(failure?.message || `SQLite ${payload.action} failed: ${result.error?.code || `exit ${result.status}`}`), {
      code:failure?.code || 'UPGRADE_FAILED'
    });
    if(failure?.databaseTimings) error.databaseTimings=failure.databaseTimings;
    throw error;
  }
  try{return JSON.parse(result.stdout);}catch{throw new Error('Invalid SQLite worker response');}
}
function validComplete(manifest) {
  try {validateSnapshotManifest(manifest);return true;} catch {return false;}
}
// Probe only snapshot durability, independently of recovery locks and process
// identity. All platforms use Node synchronization and propagate its errors.
export function probeCoreDbSnapshotSync(zylosDir) {
  zylosDir=fs.realpathSync(zylosDir);
  let probe;
  try {
    probe=fs.mkdtempSync(path.join(zylosDir,'.snapshot-sync-'));
    const file=path.join(probe,'probe');
    const fd=fs.openSync(file,'wx',0o600);
    try {fs.writeFileSync(fd,'snapshot durability probe\n');maintenance.fsyncFd(fd);} finally {fs.closeSync(fd);}
    syncDir(probe);syncDir(zylosDir);
  } catch(error) {
    throw new Error(`Reliable database snapshot synchronization unavailable; installation was not started: ${error.message}`);
  } finally {
    if(probe) removeOwnedTree(fs.realpathSync(zylosDir),probe);
  }
}
// Check snapshot safety before stopping any service in either upgrade mode.
export function checkCoreDbSnapshotDestination(zylosDir, {needsMigration, statfs = fs.statfsSync} = {}) {
  let destination = zylosDir;
  for (const relative of ['.backup', '.backup/db']) {
    const file = path.join(zylosDir, relative);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Unsafe database snapshot destination: ' + file);
      destination = file;
    }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  let sourceBytes = 0n;
  for (const {source} of CORE_DATABASES) {
    for (const relative of [source, source + '-wal']) {
      try {
        sourceBytes += fs.statSync(path.join(zylosDir, relative), {bigint:true}).size;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  // Use integer quarters to round the 1.25x or 1.5x requirement up to a byte.
  const quarters = needsMigration ? 6n : 5n;
  const required = (sourceBytes * quarters + 3n) / 4n + 64n * 1024n * 1024n;
  let available;
  try {
    const {bavail, bsize} = statfs(destination, {bigint:true});
    if (typeof bavail !== 'bigint' || bavail < 0n || typeof bsize !== 'bigint' || bsize <= 0n) {
      throw Error('Invalid filesystem space statistics');
    }
    available = bavail * bsize;
  } catch (error) {
    throw new Error(`Cannot check database snapshot space: required ${required} bytes, available unknown (${error?.message ?? String(error)}); installation was not started.`, {cause:error});
  }
  if (available < required) {
    throw new Error(`Insufficient database snapshot space: required ${required} bytes, available ${available} bytes; installation was not started.`);
  }
  probeCoreDbSnapshotSync(zylosDir);
  if (destination !== zylosDir) probeCoreDbSnapshotSync(destination);
}

// On the migration path, inspect live databases using the installed native driver.
export function preflightCoreDbUpgrade(zylosDir, {dashboardOwnerManaged=true,driverRoot,schemaRoot}={}) {
  return runCoreDbWorker({action:'offline-preflight',zylosDir,formatVersion:3,dashboardOwnerManaged,driverRoot,schemaRoot});
}
// Pure owner inspection decides compatibility; Dashboard owns its separate
// schema_migrations authority and never uses user_version for admission.
export function probeCoreDbVersions(zylosDir, tempDir, {driverRoot=path.join(zylosDir,'.claude','skills'),dashboardOwnerManaged=true}={}) {
  const schemaRoot=path.join(tempDir,'skills');
  return runCoreDbWorker({action:'version-probe',zylosDir,schemaRoot,driverRoot,formatVersion:3,dashboardOwnerManaged});
}
// Clear a fixed-name rehearsal left by an interrupted upgrade, plus older
// random-name copies. Refuse ambiguous paths before creating rehearsal copies.
export function cleanupCoreDbRehearsals(zylosDir) {
  zylosDir=fs.realpathSync(zylosDir);
  const removed=[];
  const root=path.join(zylosDir,'.backup','db');
  for(const dir of [path.join(zylosDir,'.backup'),root]) {
    let stat;
    try {stat=fs.lstatSync(dir);} catch(error) {if(error.code==='ENOENT') return {removed};throw error;}
    if(!stat.isDirectory()||stat.isSymbolicLink()) throw Error(`Unsafe rehearsal cleanup directory: ${dir}`);
  }
  const candidates=[];
  for(const name of fs.readdirSync(root)) {
    if(name!=='.rehearsal'&&!/^\.rehearsal-[A-Za-z0-9_-]+$/.test(name)) continue;
    const dir=path.join(root,name);
    const stat=fs.lstatSync(dir);
    if(!stat.isDirectory()||stat.isSymbolicLink()) throw Error(`Unsafe rehearsal copy: ${dir}`);
    candidates.push(dir);
  }
  for(const dir of candidates) {
    try {removeOwnedTree(fs.realpathSync(root),dir);}
    catch(error) {error.removedRehearsals=removed;throw error;}
    removed.push(dir);
  }
  return {removed};
}
// Run the downloaded release's real migration code against SQLite backup
// copies after writers stop. The protected source databases remain unchanged;
// their installed migrations are applied and checked again later.
export function rehearseCoreDbUpgrade(zylosDir, tempDir, {driverRoot=path.join(zylosDir,'.claude','skills'),onCleanup,dashboardOwnerManaged=true,reportTimings=false}={}) {
  zylosDir=fs.realpathSync(zylosDir);
  const schemaRoot=path.join(tempDir,'skills');
  const workerPath=path.join(tempDir,'cli','lib','core-db-backup-worker.js');
  if (!fs.existsSync(workerPath) || !fs.existsSync(path.join(schemaRoot,'comm-bridge','scripts','sqlite-schema.js'))) {
    throw new Error('Target release does not provide database rehearsal code');
  }
  // Keep complete chat/database copies under Zylos's private backup tree.
  // Parent cleanup also covers a worker timeout; an abrupt parent kill leaves
  // the copies in this known local directory rather than the system temp area.
  const created=[];
  try {
    for (const relative of ['.backup','.backup/db']) {
      const directory=path.join(zylosDir,relative);
      try {
        const stat=fs.lstatSync(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Unsafe database rehearsal destination: '+directory);
      } catch(error) {
        if (error.code!=='ENOENT') throw error;
        fs.mkdirSync(directory,{mode:0o700});
        created.push(directory);
      }
    }
    const cleanup=cleanupCoreDbRehearsals(zylosDir);
    onCleanup?.(cleanup);
    const rehearsalDir=path.join(zylosDir,'.backup','db','.rehearsal');
    fs.mkdirSync(rehearsalDir,{mode:0o700});
    fs.chmodSync(rehearsalDir,0o700);
    try {return runCoreDbWorker({action:'rehearse',zylosDir,schemaRoot,driverRoot,rehearsalDir,formatVersion:3,dashboardOwnerManaged,reportTimings},{workerPath});}
    finally {removeOwnedTree(fs.realpathSync(path.dirname(rehearsalDir)),rehearsalDir);}
  } finally {
    for (const directory of created.reverse()) {
      try {fs.rmdirSync(directory);}
      catch(error) {if (!['ENOENT','ENOTEMPTY','EEXIST'].includes(error.code)) throw error;}
    }
  }
}
export function createCoreDbSnapshot({zylosDir,transactionId,fromVersion,toVersion,onProgress,
  verifySnapshot=runCoreDbWorker,formatVersion=3,timeStep}) {
  const runStep=timeStep ?? ((_name,work)=>work());
  const reportTimings=Boolean(timeStep);
  zylosDir=fs.realpathSync(zylosDir);
  if(formatVersion!==3) throw Error('New database snapshots require formatVersion 3');
  if(!/^[a-zA-Z0-9_-]+$/.test(transactionId)) throw new Error('Invalid snapshot transaction ID');
  const root=path.join(zylosDir,'.backup','db');
  const destination=path.join(root,transactionId);
  let staging, manifest;
  try {
    runStep('backup',()=>{
      fs.mkdirSync(root,{recursive:true,mode:0o700});
      syncDir(path.dirname(root));syncDir(zylosDir);
      staging=fs.mkdtempSync(path.join(root,'.staging-'));fs.chmodSync(staging,0o700);syncDir(root);
      const result=runCoreDbWorker({action:'snapshot',zylosDir,stagingDir:staging,formatVersion,reportTimings});
      manifest={formatVersion,function:'core-self-upgrade-db',status:'complete',id:transactionId,from:fromVersion,to:toVersion,createdAt:new Date().toISOString(),databases:result.databases};
      if(!validComplete(manifest)) throw new Error('Incomplete snapshot group');
      durableJson(path.join(staging,'manifest.json'),manifest);
      if(fs.existsSync(destination)) throw new Error(`Snapshot already exists: ${destination}`);
      fs.renameSync(staging,destination);syncDir(root);
      return result;
    });
    // A byte-for-byte match retains the integrity evidence from the backup.
    runStep('verify_new_backup',()=>verifySnapshot({
      action:'verify-new-snapshot',zylosDir,dbBackupDir:destination,manifest,reportTimings
    }));
    const warnings=[];
    try {onProgress?.({dbBackupDir:destination,manifest,warnings});}catch(error){warnings.push(`Progress reporting failed: ${error.message}`);}
    return {dbBackupDir:destination,manifest,warnings};
  }catch(error) {
    if(staging && fs.existsSync(staging)) {
      try {durableJson(path.join(staging,'failure.json'),{status:'failed',error:error.message,transactionId,failure:{code:'SNAPSHOT_FAILED',next:'Fix the database backup failure, then retry the upgrade; installation was not started.'}});}
      catch(writeError) {error.message+=`; failure record could not be persisted: ${writeError.message}`;}
    }
    error.code='SNAPSHOT_FAILED';error.stagingDir=staging;throw error;
  }
}

// Call under the upgrade controller's ownership, after durable success and service restoration.
export function retirePreviousCoreDbSnapshots({zylosDir,manifest}) {
  const root=path.join(fs.realpathSync(zylosDir),'.backup','db');
  if(fs.realpathSync(root)!==root) throw Error(`Unsafe database snapshot cleanup directory: ${root}`);
  const warnings=[];
  const currentCreatedAt=Date.parse(manifest.createdAt);
  for(const entry of fs.readdirSync(root,{withFileTypes:true})) {
    if(!entry.isDirectory()||entry.name===manifest.id||entry.name.startsWith('.')) continue;
    const oldDir=path.join(root,entry.name);
    if(!fs.existsSync(path.join(oldDir,'manifest.json'))) continue;
    try {
      const old=JSON.parse(fs.readFileSync(path.join(oldDir,'manifest.json'),'utf8'));
      if(!validComplete(old)||old.id!==entry.name||!(Date.parse(old.createdAt)<=currentCreatedAt)) continue;
      removeOwnedTree(root,oldDir);syncDir(root);
    }catch(error){
      warnings.push(`Retained ${oldDir}: ${error.message}`);
    }
  }
  return {warnings,databaseTimings:[]};
}
// Freeze the native driver and its runtime dependency closure before npm changes.
export function prepareRecoveryDependencies(transactionDir,zylosDir) {
  const target=path.join(transactionDir,'sqlite-runtime');fs.mkdirSync(target,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(target,'package.json'),'{"type":"module"}\n',{mode:0o600});
  const packages=path.join(target,'node_modules');fs.mkdirSync(packages,{mode:0o700});
  const copied=new Set();
  function copyPackage(name,req) {
    if(copied.has(name)) return;
    const packageFile=req.resolve(`${name}/package.json`), packageDir=path.dirname(packageFile);
    fs.cpSync(packageDir,path.join(packages,name),{recursive:true,dereference:true});copied.add(name);
    const data=JSON.parse(fs.readFileSync(packageFile,'utf8'));
    const own=createRequire(packageFile);
    // prebuild-install is an install-time dependency, never invoked at recovery time.
    for(const dependency of Object.keys(data.dependencies||{})) if(dependency!=='prebuild-install') copyPackage(dependency,own);
  }
  const installed=createRequire(path.join(zylosDir,'.claude','skills','comm-bridge','package.json'));
  installed.resolve('better-sqlite3');
  copyPackage('better-sqlite3',installed);
  const workerPath=path.join(target,'core-db-backup-worker.js');fs.copyFileSync(WORKER,workerPath);
  const driverPath=path.join(packages,'better-sqlite3','lib','index.js');
  runCoreDbWorker({action:'probe',driverPath},{workerPath});
  function syncTree(dir) {
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      const file=path.join(dir,entry.name);
      // A link's directory entry is persisted by syncDir; never chmod its target.
      if(entry.isSymbolicLink()) continue;
      if(entry.isDirectory()) syncTree(file);
      else {fs.chmodSync(file,0o600);const fd=fs.openSync(file,'r');try{maintenance.fsyncFd(fd);}finally{fs.closeSync(fd);}}
    }
    fs.chmodSync(dir,0o700);syncDir(dir);
  }
  syncTree(target);syncDir(transactionDir);
  return {workerPath,driverPath,nodePath:process.execPath,driverClosureRoot:target};
}

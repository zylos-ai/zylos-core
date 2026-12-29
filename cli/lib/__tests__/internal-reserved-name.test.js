import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const add=new URL('../../commands/add.js',import.meta.url).href;
const loader=fileURLToPath(new URL('./fixtures/internal-reserved-loader.js',import.meta.url));
function setup(t,name){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'reserved-component-')),source=path.join(root,'source');
  fs.mkdirSync(source);fs.writeFileSync(path.join(source,'SKILL.md'),`---\nname: ${name}\nversion: 1.0.0\nsandbox:\n  env: [FIXTURE_SETTING]\n---\nFixture only.\n`);
  const archive=path.join(root,'fixture.tgz');execFileSync('tar',['czf',archive,'-C',source,'.']);
  const zylos=path.join(root,'zylos');fs.mkdirSync(path.join(zylos,'.zylos'),{recursive:true});
  fs.writeFileSync(path.join(zylos,'.zylos/registry.json'),JSON.stringify({components:{[name]:{repo:`fixture/zylos-${name}`}}}));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return {root,source,archive,zylos};
}
function run(f,args){
  return spawnSync(process.execPath,['--no-warnings','--experimental-loader',loader,'--input-type=module','-e',
    `const {addComponent}=await import(${JSON.stringify(add)});await addComponent(JSON.parse(process.argv[1]));`,JSON.stringify(args)],{
    env:{...process.env,HOME:f.root,ZYLOS_DIR:f.zylos,ZYLOS_TEST_RESERVED_SOURCE:f.source},encoding:'utf8',timeout:15000,
  });
}
function target(f,name,kind){
  if(kind==='registry')return [name];if(kind==='github')return [`fixture/zylos-${name}@1.0.0`];
  if(kind==='local')return [f.source];return [name,'--file',f.archive,'--trust-file'];
}
for(const kind of ['registry','github','local','file'])test(`reserved names reject real ${kind} resolution before installation`,t=>{
  for(const name of ['internal','void']){
    const f=setup(t,name),result=run(f,[...target(f,name,kind),'--json','--yes']);
    assert.equal(result.status,1,result.stderr);const output=JSON.parse(result.stdout);
    assert.equal(output.error,'reserved_name');assert.match(output.message,new RegExp(name));
    assert.equal(fs.existsSync(path.join(f.zylos,'.claude/skills',name)),false);
    assert.equal(fs.existsSync(path.join(f.zylos,'.zylos/components.json')),false);
  }
  const f=setup(t,'ordinary'),result=run(f,[...target(f,'ordinary',kind),'--json','--check']);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const preview = JSON.parse(result.stdout);
  assert.equal(preview.success, true);
  assert.equal(preview.approvalRequired, true);
  assert.deepEqual(preview.items, [
    { id: 'env:FIXTURE_SETTING', kind: 'env', value: 'FIXTURE_SETTING', sensitive: false, enforced: false },
  ]);
});

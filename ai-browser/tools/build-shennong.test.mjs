import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script=fileURLToPath(new URL('./build-shennong.mjs',import.meta.url));

test('prebuilt staging copies the complete runtime bundle and replaces stale output',t=>{
  const root=mkdtempSync(join(tmpdir(),'river-bundle-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const source=join(root,'native output'),destination=join(root,'application','shennong');
  const files={
    'shennong.exe':'native executable',
    'icuuc.dll':'ICU runtime',
    'brotli.DLL':'uppercase runtime extension',
    'libsample.so.1':'versioned shared library',
    'libsample.dylib':'macOS shared library',
    'web/index.html':'search UI',
    'web/assets/preview.js':'nested asset',
  };
  for(const [relative,contents] of Object.entries(files)){
    const file=join(source,...relative.split('/'));
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,contents);
  }
  writeFileSync(join(source,'unrelated.exe'),'do not package');
  writeFileSync(join(source,'memory.idx'),'do not package user data');
  mkdirSync(destination,{recursive:true});
  writeFileSync(join(destination,'obsolete.dll'),'stale runtime');
  const stage=()=>{
    const result=spawnSync(process.execPath,[script,'--target','x86_64-pc-windows-msvc',
      '--host','x86_64-pc-windows-msvc','--profile','debug','--destination',destination],{
      env:{...process.env,SHENNONG_EXECUTABLE:join(source,'shennong.exe')},encoding:'utf8',
    });

    assert.equal(result.status,0,result.stderr||String(result.error));
  };
  stage();
  for(const [relative,contents] of Object.entries(files))
    assert.equal(readFileSync(join(destination,...relative.split('/')),'utf8'),contents);
  assert.deepEqual(readdirSync(destination).sort(),[
    'brotli.DLL','icuuc.dll','libsample.dylib','libsample.so.1','shennong.exe','target.txt','web',
  ].sort());
  writeFileSync(join(source,'shennong.exe'),'updated executable');
  writeFileSync(join(source,'web','assets','preview.js'),'updated nested asset');
  stage();
  assert.equal(readFileSync(join(destination,'shennong.exe'),'utf8'),'updated executable');
  assert.equal(readFileSync(join(destination,'web','assets','preview.js'),'utf8'),'updated nested asset');
});

test('prebuilt Rust service stages without external web assets',t=>{
  const root=mkdtempSync(join(tmpdir(),'river-rust-bundle-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const source=join(root,'source'),destination=join(root,'application','shennong');
  mkdirSync(join(source,'web'),{recursive:true});
  writeFileSync(join(source,'shennong_rs.exe'),'embedded executable');
  writeFileSync(join(source,'web','unrelated.txt'),'incomplete web directory');
  const run=executable=>spawnSync(process.execPath,[script,'--target','x86_64-pc-windows-msvc',
    '--host','x86_64-pc-windows-msvc','--profile','debug','--destination',destination],{
    env:{...process.env,SHENNONG_EXECUTABLE:join(source,executable)},encoding:'utf8',
  });
  const result=run('shennong_rs.exe');
  assert.equal(result.status,0,result.stderr||String(result.error));
  assert.equal(readFileSync(join(destination,'shennong.exe'),'utf8'),'embedded executable');
  assert.ok(readdirSync(destination).includes('embedded-web.txt'));
  assert.ok(!readdirSync(destination).includes('web'));
  writeFileSync(join(source,'shennong.exe'),'C++ executable');
  assert.notEqual(run('shennong.exe').status,0,'C++ bundles still require web assets');
  const inPlace=spawnSync(process.execPath,[script,'--target','x86_64-pc-windows-msvc',
    '--host','x86_64-pc-windows-msvc','--profile','debug','--destination',source],{
    env:{...process.env,SHENNONG_EXECUTABLE:join(source,'shennong_rs.exe')},encoding:'utf8',
  });
  assert.notEqual(inPlace.status,0);
  assert.equal(readFileSync(join(source,'shennong.exe'),'utf8'),'C++ executable');
  assert.equal(readFileSync(join(source,'shennong_rs.exe'),'utf8'),'embedded executable');
});

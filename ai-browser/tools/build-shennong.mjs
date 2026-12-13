import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const workspace=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const args=new Map();
for(let i=2;i<process.argv.length;i+=2)args.set(process.argv[i],process.argv[i+1]);
const target=args.get('--target'),host=args.get('--host'),profile=args.get('--profile')==='release'?'Release':'Debug';
if(!target||!host||!args.get('--destination'))throw new Error('Expected --target, --host, --profile and --destination.');
const windows=target.includes('windows'),mac=target.includes('apple');
const name=windows?'shennong.exe':'shennong';
const destination=resolve(args.get('--destination'));
const packaged=join(workspace,'target','shennong');

function run(command,argv,options={}){
  const result=spawnSync(command,argv,{stdio:'inherit',...options});
  if(result.error)throw result.error;
  if(result.status!==0)throw new Error(`${basename(command)} failed (${result.status}).`);
}

let executable=process.env.SHENNONG_EXECUTABLE;
if(!executable){
  if(target!==host&&!windows&&!mac)throw new Error('Cross-compilation requires SHENNONG_EXECUTABLE pointing to a matching native bundle.');
  const source=resolve(workspace,'..','..','MoonShot');
  const build=join(resolve(process.env.CARGO_TARGET_DIR||join(workspace,'target')),'shennong-build',target);
  let cmake=process.env.CMAKE||'cmake';
  const configure=['-S',source,'-B',build,'-DMOONSHOT_SERVICE_ONLY=ON','-DMOONSHOT_BUILD_EXTENSIONS=ON',`-DCMAKE_BUILD_TYPE=${profile}`];
  let toolchain=process.env.CMAKE_TOOLCHAIN_FILE;
  if(windows){
    let root=process.env.VCPKG_ROOT;
    if((!root&&!toolchain)||(!process.env.CMAKE&&spawnSync(cmake,['--version'],{stdio:'ignore'}).error)){
      const vswhere=join(process.env['ProgramFiles(x86)']||'C:\\Program Files (x86)','Microsoft Visual Studio','Installer','vswhere.exe');
      const result=spawnSync(vswhere,['-latest','-products','*','-requires','Microsoft.VisualStudio.Component.VC.Tools.x86.x64','-property','installationPath'],{encoding:'utf8'});
      const installation=result.stdout?.trim();
      if(installation){
        root||=join(installation,'VC','vcpkg');
        if(!process.env.CMAKE&&spawnSync(cmake,['--version'],{stdio:'ignore'}).error)
          cmake=join(installation,'Common7','IDE','CommonExtensions','Microsoft','CMake','CMake','bin','cmake.exe');
      }
    }
    if(root&&!toolchain)toolchain=join(root,'scripts','buildsystems','vcpkg.cmake');
    const architecture=target.startsWith('aarch64')?'ARM64':'x64';
    configure.push('-A',architecture,`-DVCPKG_TARGET_TRIPLET=${architecture.toLowerCase()}-windows-static`,'-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded$<$<CONFIG:Debug>:Debug>');
  }
  if(mac){
    configure.push(`-DCMAKE_OSX_ARCHITECTURES=${target.startsWith('aarch64')?'arm64':'x86_64'}`,'-DCMAKE_OSX_DEPLOYMENT_TARGET=14.0');
    const prefixes=['icu4c','snowball'].map(formula=>spawnSync('brew',['--prefix',formula],{encoding:'utf8'}).stdout?.trim()).filter(Boolean);
    if(prefixes.length)configure.push(`-DCMAKE_PREFIX_PATH=${prefixes.join(';')}`);
  }
  if(toolchain)configure.push(`-DCMAKE_TOOLCHAIN_FILE=${toolchain}`);
  run(cmake,configure);
  run(cmake,['--build',build,'--target','shennong','--config',profile,'--parallel','2']);
  const architecture=target.startsWith('aarch64')?'arm64':'x64';
  executable=join(build,architecture,profile,name);
}
executable=resolve(executable);
const hasWeb=existsSync(join(dirname(executable),'web','index.html'));
const embeddedWeb=!hasWeb&&/^shennong_rs(?:\.exe)?$/i.test(basename(executable));
if(!existsSync(executable)||(!hasWeb&&!embeddedWeb))
  throw new Error('Shennong bundle must contain the executable and web/index.html.');

function stage(directory){
  if(resolve(dirname(executable))===resolve(directory)){
    if(embeddedWeb)throw new Error('Rust Shennong executable must be outside the River staging directory.');
    return;
  }
  if(basename(directory)!=='shennong')throw new Error('Refusing to replace a non-Shennong staging directory.');
  rmSync(directory,{recursive:true,force:true});
  mkdirSync(directory,{recursive:true});
  for(const entry of readdirSync(dirname(executable),{withFileTypes:true})){
    if(embeddedWeb&&entry.name==='web')continue;
    if(entry.name!==basename(executable)&&entry.name!=='web'&&!/\.(dll|dylib)$|\.so(?:\.|$)/i.test(entry.name))continue;
    const source=join(dirname(executable),entry.name),output=join(directory,entry.name===basename(executable)?name:entry.name);
    if(resolve(source)!==resolve(output))cpSync(source,output,{recursive:true,dereference:true});
  }
  if(embeddedWeb)writeFileSync(join(directory,'embedded-web.txt'),'Shennong serves its embedded web UI.\n');
  writeFileSync(join(directory,'target.txt'),`${target}\n`);
}
stage(destination);
if(profile==='Release')stage(packaged);

if(mac&&!process.env.SHENNONG_EXECUTABLE){
  for(const directory of profile==='Release'?[destination,packaged]:[destination]){
    const binary=join(directory,name);
    const pending=[binary],seen=new Set();
    while(pending.length){
      const file=pending.pop();
      if(seen.has(file))continue;
      seen.add(file);
      const output=spawnSync('otool',['-L',file],{encoding:'utf8'});
      if(output.status!==0)throw new Error(`otool failed for ${file}`);
      for(const line of output.stdout.split('\n').slice(1)){
        const dependency=line.trim().split(' (')[0];
        if(!dependency||dependency.startsWith('/usr/lib/')||dependency.startsWith('/System/Library/'))continue;
        const local=join(directory,basename(dependency));
        if(dependency.startsWith('/')&&resolve(dependency)!==resolve(file)){
          if(!existsSync(local))cpSync(dependency,local);
          run('install_name_tool',['-change',dependency,`@loader_path/${basename(dependency)}`,file]);
          pending.push(local);
        }
      }
    }
  }
}

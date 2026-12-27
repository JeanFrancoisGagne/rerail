import {readFileSync, writeFileSync, statSync, mkdirSync} from 'node:fs';
import {getPriority, loadavg} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {osSample, readState} from './daemon.mjs';
import * as c from './common.mjs';

const [, , , mode, size] = process.argv;
const n = Number(size);
const windows = process.platform === 'win32';
const ctx = c.makeContext(mode);
const log = join(ctx.env.RERAIL_HOME, 'daemon.log');
const trace = join(ctx.base,'wait.jsonl');
const switching = mode === 'switch';
const quiet = mode === 'quiet';
const sessions = ['11111111-aaaa-4bbb-8ccc-000000000001','22222222-aaaa-4bbb-8ccc-000000000002'].slice(0,quiet ? 1 : 2).map((id,i) => {
  const repo = join(ctx.base, `repo-${i}`);
  const tree = tag => {
    for (let k = 0; k < n; k++) {
      const dir = join(repo, 'src', `area-${Math.floor(k/100)}`, `part-${Math.floor(k/20)%5}`);
      if (!(k%20)) mkdirSync(dir,{recursive:true});
      writeFileSync(join(dir,`module-${String(k).padStart(5,'0')}-tools.py`),c.sizedModule(k,tag,40960));
    }
  };
  if (switching && i === 0) {
    c.makeRepository(ctx, repo, () => tree('main'));
    c.git(ctx,['switch','-q','-c','alt'],repo);
    tree('alt');
    c.git(ctx,['commit','-qam','alt'],repo);
    c.git(ctx,['switch','-q','main'],repo);
  } else {
    c.makeRepository(ctx,repo,dir => {
      for (let k=0;k<20;k++) writeFileSync(join(dir,`mod${k}.py`),c.pythonModule(k,`repo-${i}`));
    });
  }
  return c.session(ctx,id,repo);
});
function ok(hook) {
  if (hook.code !== 0) throw Error(`hook ${hook.code}: ${hook.err.slice(0,250)}`);
  return hook.ms;
}
async function event(s, hook_event_name, data) {
  return ok(await c.hook(ctx,s,{hook_event_name,...data}));
}
async function start() {
  const port = await c.setUpDaemon(ctx,sessions.map(s=>s.cwd));
  if (!quiet) {
    const script = fileURLToPath(new URL('./trace.cjs',import.meta.url)).replaceAll('\\','/');
    ctx.env.NODE_OPTIONS = `--require "${script}"`;
    ctx.env.WAIT_LOG = trace;
  }
  const result = c.cli(ctx,['daemon','start','--port',String(port)],ctx.home);
  delete ctx.env.NODE_OPTIONS;
  if (result.status !== 0) throw Error(`start ${result.status}: ${result.stderr.slice(-500)}`);
  ctx.pid = readState(ctx.env.RERAIL_HOME).pid;
  if (!windows && getPriority(ctx.pid) !== 19) throw Error('daemon not at nice 19');
  for (const s of sessions) {
    await event(s,'SessionStart',{source:'startup',model:'claude-opus'});
    await event(s,'UserPromptSubmit',{prompt:switching?'Switch branches.':'Read a file.',prompt_id:'p1'});
  }
}
async function mark() {
  if (readState(ctx.env.RERAIL_HOME).pid !== ctx.pid) throw Error('daemon replaced');
  const sample = await osSample(ctx.pid);
  if (!Number.isFinite(sample?.cpuSeconds) || !(sample.rssMb>0)) throw Error('bad process sample');
  const swap = windows ? null : Number(/VmSwap:\s+(\d+)/.exec(readFileSync(`/proc/${ctx.pid}/status`,'utf8'))?.[1])/1024;
  return {time:Date.now(),cpu:sample.cpuSeconds,rss:sample.rssMb,swap,bytes:statSync(log).size,load:loadavg()[0]};
}
async function begin() {
  const deadline = Date.now()+300000;
  while (!windows && loadavg()[0] > Number(process.env.WT_CORES)) {
    if (Date.now()>=deadline) throw Error('start load exceeds core count');
    await c.sleep(5000);
  }
  return mark();
}
function read(s,k) {
  const file = join(s.cwd,'mod1.py');
  const content = readFileSync(file,'utf8');
  const tool = {tool_name:'Read',tool_input:{file_path:file},tool_use_id:`toolu_${s.id.slice(0,8)}_${Math.floor(k/2)}`};
  if (k%2===0) return event(s,'PreToolUse',tool);
  return event(s,'PostToolUse',{...tool,tool_response:{type:'text',file:{filePath:file,content,numLines:25,startLine:1,totalLines:25}}});
}
async function reads(s,count) {
  const times=[];
  for (let k=0;k<count;k++) times.push(await read(s,k+10));
  return times;
}
async function idle() {
  await c.sleep(5000);
  const start = await begin();
  const samples=[start];
  const origin=performance.now();
  for (let k=0;k<n;k++) {
    if (performance.now()-origin-k*10000>1000) throw Error(`missed hook ${k}`);
    samples[k].hookAt=Date.now();
    samples[k].hookMs=await read(sessions[0],k);
    await c.sleep(Math.max(0,(k+1)*10000-(performance.now()-origin)));
    samples.push(await mark());
  }
  const end=samples.at(-1);
  writeFileSync(`${ctx.outPrefix}.samples.json`,JSON.stringify(samples));
  return {hooks:n,start,end,cpuSeconds:end.cpu-start.cpu,peakMiB:Math.max(...samples.map(s=>s.rss)),maxSwapMiB:Math.max(...samples.map(s=>s.swap))};
}
function gc(start,end) {
  const bytes = readFileSync(log);
  if (!(bytes.length>=end.bytes && end.bytes>=start.bytes) || /unrecognized flag/iu.test(bytes.toString())) throw Error('bad trace');
  const lines = bytes.subarray(start.bytes,end.bytes).toString().split(/\r?\n/).filter(l=>/Scavenge|Mark-|Minor M/.test(l));
  writeFileSync(`${ctx.outPrefix}.${mode}.gc.log`,lines.join('\n')+'\n');
  const result = {young:0,youngMs:0,major:0,majorMs:0,maxPauseMs:0,maxReducingPauseMs:null};
  for (const line of lines) {
    const match = /\[(\d+):[^\]]+\]\s+[\d.]+ ms: (Scavenge|Minor M[\w-]+|Mark-[\w-]+).*?,\s+([\d.]+) \/ [\d.]+ ms/.exec(line);
    if (!match || Number(match[1])!==ctx.pid) throw Error(`unparsed trace: ${line}`);
    const kind = match[2].startsWith('Mark-')?'major':'young';
    result[kind]++;
    const pause = Number(match[3]);
    result[kind+'Ms']+=pause;
    result.maxPauseMs = Math.max(result.maxPauseMs, pause);
    if (line.includes('(reduce)')) result.maxReducingPauseMs = Math.max(result.maxReducingPauseMs ?? 0, pause);
  }
  if (!lines.length && n>=1200) throw Error('empty trace');
  return result;
}
async function steady() {
  if (n%4) throw Error('need whole Read pairs');
  await Promise.all(sessions.map(async s=>{for(let k=0;k<10;k++) await read(s,k);}));
  await c.sleep(5000);
  const start=await begin();
  const times=(await Promise.all(sessions.map(s=>reads(s,n/2)))).flat();
  const end=await mark();
  writeFileSync(`${ctx.outPrefix}.hooks.json`,JSON.stringify(times));
  times.sort((a,b)=>a-b);
  return {hooks:times.length,start,end,cpuSeconds:end.cpu-start.cpu,p50Ms:(times[n/2-1]+times[n/2])/2,p95Ms:times[Math.ceil(n*.95)-1],...gc(start,end)};
}
async function change() {
  const [s,neighbor]=sessions;
  const git = args=>c.git(ctx,args,s.cwd);
  const warm=await c.bash(ctx,s,'git status --short',()=>git(['status','--short']));
  ok(warm.pre); ok(warm.post);
  const stop={now:false};
  const others=[];
  const loop=c.otherSessionLoop(ctx,neighbor,join(neighbor.cwd,'mod1.py'),others,stop);
  try {
    await c.sleep(20000);
    const start=await begin();
    const {pre,post}=await c.bash(ctx,s,'git switch -q alt',()=>git(['switch','-q','alt']));
    ok(pre); ok(post);
    if (git(['branch','--show-current']).trim()!=='alt') throw Error('switch failed');
    for (let k=0;k<1200;k++) {
      const waits=readFileSync(trace,'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.pid===ctx.pid && row.at>=post.at && row.at<=post.at+post.ms+1);
      if (waits.length===1) {
        const end=await mark();
        if (others.some(h=>h.code!==0) || !others.length) throw Error('neighbor hook failed');
        return {files:n,start,end,postMs:post.ms,commandWaitMs:waits[0].ms,cpuSeconds:end.cpu-start.cpu,...gc(start,end)};
      }
      if (waits.length>1) throw Error('ambiguous command wait');
      await c.sleep(250);
    }
    throw Error('no command wait');
  } finally {stop.now=true;await loop;}
}
let row;
try {
  await start();
  row=await (quiet?idle():switching?change():steady());
  if (!quiet) {
    const info=JSON.parse(readFileSync(trace,'utf8').split('\n')[0]);
    if (info.pid!==ctx.pid) throw Error('no daemon trace');
  }
  for (const s of sessions) await event(s,'SessionEnd',{reason:'other'});
} finally {
  if (ctx.pid!==undefined) await c.stopMeasured(ctx);
}
console.log('PROBE '+JSON.stringify({source:process.env.WT_SOURCE,mode,node:process.version,v8:process.versions.v8,...row}));

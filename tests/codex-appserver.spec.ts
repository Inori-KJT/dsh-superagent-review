import { afterEach, expect, it, vi } from 'vitest'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cliArguments, runCli, type CliRunRequest } from '../src/executor/cli-process.ts'

const directories: string[] = []
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const final = JSON.stringify({ state: 'ready', summary: '修复完成', human_action: null, question_for_trigger_id: null, pr_number: null, reply_to_trigger_id: null })
async function fixture(options: Record<string, unknown> = {}): Promise<CliRunRequest> {
  const directory = await mkdtemp(join(tmpdir(), 'codex-appserver-')); directories.push(directory)
  const binary = join(directory, 'codex custom')
  await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs'), readline = require('node:readline');
const options = ${JSON.stringify(options)};
const log = ${JSON.stringify(join(directory, 'requests.jsonl'))};
fs.writeFileSync(${JSON.stringify(join(directory, 'env.json'))}, JSON.stringify(Object.fromEntries(['HTTP_PROXY','http_proxy','HTTPS_PROXY','https_proxy','ALL_PROXY','all_proxy','NO_PROXY','no_proxy'].map(key=>[key,process.env[key]]))));
let queue=Promise.resolve();
const emit = value => {
 const data=Buffer.from(JSON.stringify(value)+'\\n');
 if(!options.fragmented)return process.stdout.write(data);
 queue=queue.then(async()=>{for(let i=0;i<data.length;i+=7){process.stdout.write(data.subarray(i,i+7));await new Promise(resolve=>setTimeout(resolve,1));}});
};
const notify = (method, params) => emit({method,params});
readline.createInterface({input:process.stdin}).on('line', line => {
 const message = JSON.parse(line); fs.appendFileSync(log, JSON.stringify(message)+'\\n');
 if (message.id == null) return;
 if (options.hang) return;
 const reply = result => emit({id:message.id,result});
 if(message.method==='initialize') return reply({});
 if(message.method==='thread/start'||message.method==='thread/resume') {
  if(options.resumeError && message.method==='thread/resume') return emit({id:message.id,error:{code:-1,message:'thread not found'}});
  return reply({thread:{id:options.wrongThread?'different':message.params.threadId||'durable-thread',ephemeral:!!options.ephemeral}});
 }
 if(message.method==='turn/start') {
  if(options.exit) return process.exit(7);
  if(options.malformed) return process.stdout.write('{broken\\n');
  const threadId=message.params.threadId,turnId='turn-1';
  const events = () => {
   if(options.interactive) return emit({id:99,method:'item/tool/requestUserInput',params:{threadId,turnId}});
   notify('item/completed',{threadId:'unrelated',turnId,item:{type:'agentMessage',text:'must ignore'}});
   notify('turn/completed',{threadId,turn:{id:'old-turn',status:'failed'}});
   notify('item/completed',{threadId,turnId,item:{type:'agentMessage',phase:'commentary',text:'开始检查'}});
   notify('item/completed',{threadId,turnId,item:{type:'commandExecution',command:'git status',aggregatedOutput:'clean'}});
   notify('item/completed',{threadId,turnId,item:{type:'agentMessage',phase:'final_answer',text:options.invalidReport?'bad':${JSON.stringify(final)}}});
   notify('turn/completed',{threadId,turn:{id:turnId,status:options.status||'completed',error:options.status?{message:'provider unavailable'}:null}});
  };
  if(options.early) { events(); reply({turn:{id:turnId}}); }
  else {reply({turn:{id:turnId}}); setTimeout(events,5);}
 }
});
`)
  await chmod(binary, 0o755); vi.stubEnv('DSH_CODEX_BIN', binary)
  return { agent: 'codex', model: 'test-model', ticketId: 't1', directory, temporaryDirectory: join(directory, 'tmp'), prompt: 'Fix it',
    bridgeEnvironment: { DSH_SUPERAGENT_TICKET: 't1', DSH_SUPERAGENT_BRIDGE_KEY: 'test-key' }, signal: new AbortController().signal }
}
async function requests(request: CliRunRequest) {
  return (await readFile(join(request.directory, 'requests.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as {method:string;params:any})
}
it('uses app-server stdio with the authenticated per-turn MCP bridge and no shell', async () => {
  const request = await fixture()
  const args = cliArguments(request, '/pkg/agent-bridge.js', '')
  expect(args.slice(0,3)).toEqual(['codex','app-server','--stdio'])
  expect(args).not.toContain('exec')
  expect(args).toContain('mcp_servers.dsh_superagent.args=["/pkg/agent-bridge.js"]')
  expect(args.some(value => value.includes('test-key'))).toBe(true)
})
it.each([false,true])('persists new threads and handles terminal notifications before turn/start returns: %s', async early => {
  const request = await fixture({early}), session = vi.fn(), started = vi.fn(), output = vi.fn()
  expect(await runCli({...request,session,started,output})).toEqual({sessionId:'durable-thread',report:{state:'ready',summary:'修复完成',human_action:null}})
  expect(session).toHaveBeenCalledWith('durable-thread'); expect(started).toHaveBeenCalledOnce()
  expect(output).toHaveBeenCalledTimes(3)
  expect(output.mock.calls.flat().join('')).toContain('开始检查')
  expect(output.mock.calls.flat().join('')).not.toContain('must ignore')
  const log = await requests(request)
  expect(log.map(item=>item.method)).toEqual(['initialize','initialized','thread/start','turn/start'])
  expect(log[2]!.params).toMatchObject({ephemeral:false,cwd:request.directory,model:'test-model',approvalPolicy:'never',sandbox:'danger-full-access'})
  const schema=log[3]!.params.outputSchema
  expect([...schema.required].sort()).toEqual(Object.keys(schema.properties).sort())
})
it('resumes the saved native thread rather than creating a replacement or replaying history', async () => {
  const request = await fixture(); request.sessionId='existing-exec-thread'
  expect((await runCli(request)).sessionId).toBe('existing-exec-thread')
  const log=await requests(request)
  expect(log[2]).toMatchObject({method:'thread/resume',params:{threadId:'existing-exec-thread'}})
  expect(log.some(item=>item.method==='thread/start')).toBe(false)
})
it.each([{status:'failed'}, {status:'interrupted'}, {exit:true}, {malformed:true}, {invalidReport:true}, {interactive:true}])('rejects failure instead of reporting success: %j', async options => {
  const request=await fixture(options)
  await expect(runCli(request)).rejects.toMatchObject({name:'CliProcessError',sessionId:'durable-thread'})
})
it.each([{ephemeral:true},{wrongThread:true}])('refuses an ephemeral or mismatched resumed thread: %j', async options => {
  const request=await fixture(options); request.sessionId='saved'
  const started=vi.fn()
  await expect(runCli({...request,started})).rejects.toThrow()
  expect(started).not.toHaveBeenCalled()
})
it('retains the durable ID and does not silently replace a missing resumed conversation', async () => {
  const request=await fixture({resumeError:true});request.sessionId='saved'
  await expect(runCli(request)).rejects.toMatchObject({sessionId:'saved',message:'thread not found'})
  expect((await requests(request)).some(item=>item.method==='thread/start')).toBe(false)
})
it('cancels startup, terminates the process group, and does not acknowledge an unaccepted input', async () => {
  const request=await fixture({hang:true}), controller=new AbortController(), started=vi.fn()
  const promise=runCli({...request,started,signal:controller.signal})
  const timer=setTimeout(()=>controller.abort(),100)
  try { await expect(promise).rejects.toMatchObject({aborted:true}) } finally {clearTimeout(timer)}
  expect(started).not.toHaveBeenCalled()
})
it('does not launch an already aborted turn', async () => {
  const request=await fixture(), started=vi.fn()
  await expect(runCli({...request,started,signal:AbortSignal.abort()})).rejects.toMatchObject({aborted:true})
  expect(started).not.toHaveBeenCalled()
})
it('diagnoses missing executables without inventing native conversations', async () => {
  const request=await fixture(), started=vi.fn(),session=vi.fn()
  vi.stubEnv('DSH_CODEX_BIN',join(request.directory,'missing'))
  await expect(runCli({...request,started,session})).rejects.toThrow('set DSH_CODEX_BIN to an absolute CLI path')
  expect(started).not.toHaveBeenCalled();expect(session).not.toHaveBeenCalled()
})

it('reassembles fragmented UTF-8 packets without losing assistant text', async () => {
  const request=await fixture({fragmented:true}), output=vi.fn()
  expect((await runCli({...request,output})).report?.summary).toBe('修复完成')
  expect(output.mock.calls.flat().join('')).toContain('开始检查')
})
it.each(['custom','direct'] as const)('applies the %s proxy only to the app-server child', async mode => {
  vi.stubEnv('HTTPS_PROXY','http://inherited.invalid:80')
  const request=await fixture()
  await runCli({...request,proxy:{mode,url:'http://127.0.0.1:8118',noProxy:'.internal'}})
  const env=JSON.parse(await readFile(join(request.directory,'env.json'),'utf8')) as Record<string,string>
  for(const key of ['HTTP_PROXY','http_proxy','HTTPS_PROXY','https_proxy','ALL_PROXY','all_proxy']) {
    expect(env[key]).toBe(mode==='custom'?'http://127.0.0.1:8118':undefined)
  }
  expect(env.NO_PROXY).toBe(mode==='custom'?'localhost,127.0.0.1,::1,.internal':'*')
  expect(env.no_proxy).toBe(env.NO_PROXY)
  expect(process.env.HTTPS_PROXY).toBe('http://inherited.invalid:80')
})
it('recreates a workspace removed after queue inspection before launching', async () => {
  const request=await fixture(),started=vi.fn()
  request.directory=join(request.directory,'missing')
  const result=await runCli({...request,started})
  expect(result.report?.summary).toBe('修复完成')
  expect(started).toHaveBeenCalledOnce()
})

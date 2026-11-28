import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile, readdir } from 'node:fs/promises';
import worker from '../src/worker.js';
const sql = new DatabaseSync(':memory:');
for (const name of (await readdir(new URL('../migrations/', import.meta.url))).sort()) sql.exec(await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8'));
const DB = {prepare(query) { let args = []; return {bind(...values) { args = values; return this },async first() { return sql.prepare(query).get(...args) },async all() { return {results:sql.prepare(query).all(...args)} },async raw() { const s=sql.prepare(query);s.setReturnArrays(true);return s.all(...args) },async run() { return {meta:{changes:sql.prepare(query).run(...args).changes}} }} },async batch(statements) { return Promise.all(statements.map(s=>s.run())) }};
async function call(path, method='GET', body, auth=true) { return worker.fetch(new Request('https://bloom.test/api'+path,{method,headers:auth?{authorization:'Bearer test-only-fixture-key'}:{},body:body?JSON.stringify(body):undefined}),{DB}) }
test('D1 migration and API retain review timing and reject invalid ratings', async () => {
 assert.equal((await call('/claim','POST',{key:['a','b','c','d','e','f','g','h','i','j','k','l']},false)).status,400);
 assert.equal((await call('/claim','POST',{key:'            '},false)).status,400);
 assert.equal((await call('/claim','POST',{key:'test-only-fixture-key'},false)).status,200);
 assert.equal((await call('/history','GET',null,false)).status,401);
 const added=await (await call('/cards','POST',{cards:[{id:'testcard',topic:'Test',q:'Question?',a:'Answer'}]})).json();assert.equal(added.added.length,1);
 const review={id:'testcard',ts:2000,grade:3,shown:1500,duration:500,state:{s:2,d:5,last:2000,due:900000,reps:1,lapses:0}};
 assert.equal((await call('/reviews','POST',[review])).status,200);
 assert.equal((await call('/reviews','POST',[review])).status,200);
 const rows=await (await call('/history')).json();assert.deepEqual(rows,[['testcard',2000,3,500,1500]]);
 assert.deepEqual(await (await call('/history?since=2001')).json(),[]);
 assert.equal((await call('/reviews','POST',[{...review,grade:5}])).status,400);
 assert.equal((await call('/reviews','POST',[{...review,shown:3000}])).status,400);
 const older={...review,ts:1000,shown:900,state:{...review.state,last:1000,reps:0}};
 await call('/reviews','POST',[older]);
 const incremental=await (await call('/history?after=1')).json();assert.deepEqual(incremental.rows,[['testcard',1000,3,500,900]]);assert.equal(incremental.cursor,2);
 const sync=await (await call('/sync')).json();assert.equal(sync.cards[0].last,2000);assert.equal(sync.cards[0].reps,1);
});

test('MCP smoke: discovery, rules, validation, add and in-place edit through the API', async () => {
 let seq=0;
 const rpc=async(method,params)=>{
  const r=await worker.fetch(new Request('https://bloom.test/mcp',{method:'POST',headers:{authorization:'Bearer test-only-fixture-key','content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:++seq,method,params})}),{DB});
  assert.equal(r.status,200);const v=await r.json();assert.equal(v.error,undefined);return v.result;
 };
 const invoke=async(name,args)=>{const r=await rpc('tools/call',{name,arguments:args});assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent;};
 assert.equal((await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'smoke',version:'1'}})).serverInfo.name,'bloom-cards');
 const tools=await rpc('tools/list',{});assert(tools.tools.some(t=>t.name==='add_cards'));assert(!tools.tools.some(t=>t.name.includes('reset')));
 assert((await rpc('resources/read',{uri:'bloom://guidelines'})).contents[0].text.includes('Minimum information'));
 assert.equal((await invoke('list_topics',{})).items[0].topic,'Test');
 const draft={topic:'Test',q:'MCP smoke question?',a:'One fact',source:'In-memory test fixture'};
 assert.equal((await invoke('validate_cards',{cards:[{...draft,topic:'Unapproved new topic'}]})).valid,false);
 const result=await invoke('add_cards',{cards:[draft]});assert.equal(result.added.length,1);const id=result.added[0].id;
 assert.equal((await invoke('add_cards',{cards:[draft]})).saved,false);
 await invoke('update_card',{id,changes:{a:'Corrected fact',flagged:false}});
 const found=await invoke('search_cards',{query:'MCP smoke question'});assert.equal(found.items[0].a,'Corrected fact');assert.equal(found.items[0].id,id);
 const noConfirm=await rpc('tools/call',{name:'delete_cards',arguments:{ids:[id]}});assert.equal(noConfirm.isError,true);
 for (const method of ['GET','DELETE']) {
  const res=await worker.fetch(new Request('https://bloom.test/mcp',{method,headers:{authorization:'Bearer test-only-fixture-key',accept:'text/event-stream'}}),{DB});
  assert.equal(res.status,405);assert.equal(res.headers.get('allow'),'POST');
 }
});

test('API validation: stats/wager merge, card batch safety, PATCH normalization, rename DAG & LIKE escaping', async () => {
 // Invalid stats payload returns 400 instead of 500.
 assert.equal((await worker.fetch(new Request('https://bloom.test/api/stats',{method:'PUT',headers:{authorization:'Bearer test-only-fixture-key'},body:'not-json'}),{DB})).status,400);

 // Stats whitelist strips unexpected keys and timestamped wager preserves XP deduction.
 const s1=await (await call('/stats','PUT',{xp:500,streak:3,wager:null,statsAt:1000,cards:{evil:true},outbox:['bad']})).json();
 assert.equal(s1.xp,500); assert.equal(s1.cards,undefined); assert.equal(s1.outbox,undefined);
 const s2=await (await call('/stats','PUT',{xp:400,streak:3,wager:{stake:100,payout:300,startStreak:3},statsAt:2000})).json();
 assert.equal(s2.xp,400); assert.deepEqual(s2.wager,{stake:100,payout:300,startStreak:3});
 // Stale device stats cannot overwrite newer server stats.
 const s3=await (await call('/stats','PUT',{xp:500,streak:3,wager:null,statsAt:1000})).json();
 assert.equal(s3.xp,400); assert.equal(s3.wager.stake,100);

 // POST /reviews rejects missing or invalid FSRS state with 400 instead of 500.
 assert.equal((await call('/reviews','POST',[{id:'testcard',ts:5000,grade:3}])).status,400);
 assert.equal((await call('/reviews','POST',[{id:'testcard',ts:5000,grade:3,state:{s:NaN,d:5,last:5000,due:9000,reps:1,lapses:0}}])).status,400);

 // POST /cards handles duplicate IDs in the same batch and non-string/null entries without 500.
 const batch=await (await call('/cards','POST',{cards:[
  null,
  {topic:'Misc',q:123,a:'bad'},
  {id:'dupbatch01',topic:'Misc',q:'First dup id?',a:'One'},
  {id:'dupbatch01',topic:'Misc',q:'Second dup id?',a:'Two'},
 ]})).json();
 assert.equal(batch.added.length,1);
 assert.equal(batch.skipped.length,3);
 assert.equal(batch.skipped[2].reason,'already added');

 // PATCH normalizes topic delimiters and rejects blank required fields.
 assert.equal((await call('/cards/dupbatch01','PATCH',{q:'   '})).status,400);
 assert.equal((await call('/cards/dupbatch01','PATCH',{topic:'   '})).status,400);
 assert.equal((await call('/cards/dupbatch01','PATCH',{topic:'Science / Physics'})).status,200);
 const patched=await (await call('/cards?topic=Science')).json();
 assert.equal(patched.find(c=>c.id==='dupbatch01')?.topic,'Science › Physics');

 // SQL LIKE wildcards (% and _) in topic names do not match or corrupt unrelated topics.
 await call('/cards','POST',{cards:[
  {id:'wildpct1',topic:'100%',q:'Literal percent?',a:'Yes'},
  {id:'wildpct2',topic:'100% › Sub',q:'Sub percent?',a:'Yes'},
  {id:'wildoth1',topic:'1000 › Other',q:'Unrelated topic?',a:'No'},
 ]});
 const pctCards=await (await call('/cards?topic='+encodeURIComponent('100%'))).json();
 assert.deepEqual(pctCards.map(c=>c.id).sort(),['wildpct1','wildpct2']);
 const ren=await (await call('/topics/rename','POST',{from:'100%',to:'Full'})).json();
 assert.equal(ren.moved,2);
 const afterRen=await (await call('/cards')).json();
 assert.equal(afterRen.find(c=>c.id==='wildoth1')?.topic,'1000 › Other');
 assert.equal(afterRen.find(c=>c.id==='wildpct2')?.topic,'Full › Sub');

 // Rename rejects merging topics that would break the prerequisite DAG (self-loop or cycle).
 await call('/cards','POST',{cards:[
  {id:'dag_a1',topic:'DagA',q:'QA?',a:'A'},
  {id:'dag_b1',topic:'DagB',q:'QB?',a:'B'},
  {id:'dag_c1',topic:'DagC',q:'QC?',a:'C'},
 ]});
 assert.equal((await call('/links','POST',{links:[{topic:'DagB',requires:'DagA'},{topic:'DagC',requires:'DagB'}]})).status,201);
 assert.equal((await call('/topics/rename','POST',{from:'DagA',to:'DagB'})).status,409);
 assert.equal((await call('/topics/rename','POST',{from:'DagC',to:'DagA'})).status,409);
 // Cards and links remain intact after rejected rename.
 const dagCards=await (await call('/cards?topic=DagA')).json();
 assert.equal(dagCards.length,1);
});

'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const online=require('../src/services/transportOnlineService'),truckHelper=require('../src/services/transportTruckService'),delegation=require('../src/services/transportDelegationService');
const now=Date.parse('2026-12-26T17:00:00Z'),session='12345678-2222-4222-8222-123456789abc',key='12345678-1111-4111-8111-123456789abc';
const sample={lat:-17.78435,lng:-63.18345,source:'gps',observed_at:'2026-12-26T16:59:00Z',accuracy_m:20};
const truck={id:24,user_id:2,is_available:true,is_active:true};
const body={target_truck_id:24,target_request_key:key,origin:'A',destination:'B',quantity:14,animal_type:'bovino'};
function harness(fn,uid=2){
 const calls=[],notifications=[];
 const client={query:async(q,p=[])=>{q=q.replace(/\s+/g,' ').trim();p=JSON.parse(JSON.stringify(p));calls.push({q,p});
   if(['BEGIN','COMMIT','ROLLBACK'].includes(q))return {rows:[]};
   return {rows:await fn(q,p)}},release:()=>calls.push({q:'RELEASE'})};
 const pool={query:client.query,connect:async()=>client};
 const handlers=online.createOnlineHandlers(pool,{now:()=>now,newSession:()=>session});
 const source=fs.readFileSync(path.join(__dirname,'../src/controllers/transportController.js'),'utf8');
 const module={exports:{}};
 vm.runInNewContext(source,{module,exports:module.exports,console:{log(){},error(){}},process,require(n){
  if(n==='../config/db')return {pool};if(n==='../services/transportTruckService')return truckHelper;
  if(n==='../services/transportDelegationService')return delegation;if(n==='../services/transportTrackingService')return require('../src/services/transportTrackingService');if(n==='../services/transportOnlineService')return online;
  if(n==='../services/notificationService')return {sendUserNotification:async v=>notifications.push(v),sendSlaughterhouseOperatorNotification:async v=>notifications.push(v)};
  if(n==='crypto')return require('node:crypto');return {};
 }});
 async function call(name,b={},params={},query={},controller=false){
  const res={code:200,value:null,headers:{},status(v){this.code=v;return this},json(v){this.value=v;return this},set(k,v){this.headers[k]=v}};
  await (controller?module.exports:handlers)[name]({user:{user_id:uid},body:b,params,query},res);return res;
 }
 return {calls,pool,call,notifications};
}
const params={truck_id:24};
test('GPS snaps to 0.01 degrees and does not retain accuracy or precise coordinates',()=>{
 const p=online.position(sample,now);
 assert.deepEqual(p,{lat:-17.78,lng:-63.18,source:'gps',observed_at:'2026-12-26T16:59:00.000Z'});
});
test('GPS stale, future, invalid, or very inaccurate points are rejected',()=>{
 for(const bad of [{lat:91},{lng:181},{lat:''},{lat:true},{observed_at:'2026-12-26T16:30:00Z'},{observed_at:'2026-12-26T17:05:00Z'},{accuracy_m:5001},{observed_at:'bad'}])
 assert.throws(()=>online.position({...sample,...bad},now),e=>e.httpStatus===400);
});
test('manual pin is supported without GPS or device observation timestamp',()=>{
 assert.deepEqual(online.position({lat:-17.78,lng:-63.18,source:'manual'},now),{lat:-17.78,lng:-63.18,source:'manual',observed_at:'2026-12-26T17:00:00.000Z'});
});
test('map default bounds cover Bolivia, viewport all-or-nothing',()=>{
 assert.deepEqual(online.bounds({}),[-23,-9.5,-70,-57]);
 assert.deepEqual(online.bounds({min_lat:-18,max_lat:-17,min_lng:-64,max_lng:-63}),[-18,-17,-64,-63]);
 assert.throws(()=>online.bounds({min_lat:-18}));
 assert.throws(()=>online.bounds({min_lat:-17,max_lat:-18,min_lng:-64,max_lng:-63}));
});
function startSql(q,p){
 if(q.includes('FROM users'))return [{id:2}];
 if(q.includes('FROM transporter_trucks')){assert.deepEqual(p,[2,24]);assert.match(q,/FOR UPDATE/);return [truck]}
 if(q.includes('FROM transport_negotiations'))return [];
 if(q.startsWith('INSERT INTO transport_truck_online')){
  assert.deepEqual(p.slice(0,6),[24,2,session,-17.78,-63.18,'gps']);assert.match(q,/interval '30 minutes'/);
  return [{truck_id:24,session_id:session}];
 }
 throw Error(q);
}
test('explicit consent required; no write if consent missing',async()=>{
 const h=harness(startSql);
 assert.equal((await h.call('start',sample,params)).code,400);
 assert(!h.calls.some(c=>c.q.startsWith('INSERT')));
});
test('owner publishes only approximate coordinates for temporary session',async()=>{
 const h=harness(startSql);
 const r=await h.call('start',{...sample,consent:true,user_id:99},params);
 assert.equal(r.code,200);assert.equal(r.value.session_id,session);assert(h.calls.some(c=>c.q==='COMMIT'));
});
test('another user cannot publish an associated truck without ownership',async()=>{
 const h=harness(q=>q.includes('FROM users')?[{id:1}]:[],1);
 assert.equal((await h.call('start',{...sample,consent:true},params)).code,404);
 assert(!h.calls.some(c=>c.q.startsWith('INSERT')));
});
test('unavailable or committed truck cannot publish',async()=>{
 for(const available of [false,true]){
  const h=harness(q=>q.includes('FROM users')?[{id:2}]:q.includes('FROM transporter_trucks')?[{...truck,is_available:available}]:[{id:88}]);
  assert.equal((await h.call('start',{...sample,consent:true},params)).code,409);
  assert(!h.calls.some(c=>c.q.startsWith('INSERT')));
 }
});
test('refresh cannot recreate a stopped, expired or superseded session',async()=>{
 const h=harness((q,p)=>{
  if(q.includes('FROM users'))return [{id:2}];
  if(q.includes('FROM transporter_trucks'))return [truck];
  if(q.includes('FROM transport_negotiations'))return [];
  assert.match(q,/UPDATE transport_truck_online/);assert.match(q,/session_id=\$3 AND expires_at>clock_timestamp/);
  assert.match(q,/observed_at<\$7/);assert.equal(p[2],session);return [];
 });
 assert.equal((await h.call('refresh',{...sample,session_id:session},params)).code,409);
 assert(!h.calls.some(c=>c.q.startsWith('INSERT')));
});
test('stop serializes with publication and deletes only own position',async()=>{
 const h=harness((q,p)=>{
  if(q.includes('FROM users'))return [{id:2}];
  if(q.includes('FROM transporter_trucks')){assert.deepEqual(p,[24,2]);return [truck]}
  assert.match(q,/DELETE FROM transport_truck_online WHERE truck_id=\$1 AND owner_user_id=\$2/);
  return [{truck_id:24}];
 });
 assert.equal((await h.call('stop',{},params)).value.removed,true);
 assert(h.calls.some(c=>c.q==='COMMIT'));
});
test('map returns only public fields, hides occupied, stale or inactive, caps response',async()=>{
 const h=harness((q,p)=>{
  if(q.includes('FROM users WHERE'))return [{id:3}];
  if(q.startsWith('DELETE')){assert.match(q,/expires_at<=clock_timestamp/);return []}
  assert.match(q,/o.expires_at>clock_timestamp/);assert.match(q,/t.is_available=true/);
  assert.match(q,/NOT EXISTS\(SELECT 1 FROM transport_negotiations/);
  assert(!/t\.plate|t\.ownership_doc|t\.front_photo|o\.session_id/.test(q));
  assert.deepEqual(p,[-23,-9.5,-70,-57,2]);
  return [{truck_id:24,lat:-17.78,lng:-63.18},{truck_id:25,lat:-18,lng:-63}];
 },3);
 const r=await h.call('list',{}, {},{limit:1});
 assert.equal(r.code,200);assert.equal(r.value.trucks.length,1);assert.equal(r.value.truncated,true);assert.equal(r.headers['Cache-Control'],'no-store');
});
test('invalid viewport or oversized response is rejected before querying map',async()=>{
 const h=harness(q=>q.includes('FROM users')?[{id:2}]:[]);
 assert.equal((await h.call('list',{}, {},{limit:201})).code,400);
 assert.equal((await h.call('list',{}, {},{min_lat:-18})).code,400);
 assert(!h.calls.some(c=>c.q.includes('transport_truck_online')));
});
test('detail does not expose stopped or stale truck',async()=>{
 const h=harness(q=>q.includes('FROM users WHERE')?[{id:3}]:[],3);
 assert.equal((await h.call('detail',{},params)).code,404);
});
function directed(q,p){
 if(q.includes('FROM users'))return [{id:3}];
 if(q.includes('FROM transport_requests'))return [];
 if(q.startsWith('SELECT id,user_id FROM transporter_trucks'))return [truck];
 if(q.includes('FROM transport_truck_online'))return [{truck_id:24}];
 if(q.includes('FROM transport_fleet_memberships'))return [{admin_user_id:1}];
 if(q.startsWith('INSERT INTO transport_requests')){
  assert.match(q,/'truck_targeted'/);assert.equal(p[18],24);assert.equal(p[19],key);
  return [{id:5,target_truck_id:24,visibility_scope:'truck_targeted'}];
 }
 throw Error(q);
}
test('directed request uses actual target truck and notifies only owner and administrator',async()=>{
 const h=harness(directed,3);
 const r=await h.call('createTransportRequest',body,{}, {},true);
 assert.equal(r.code,200);assert.equal(r.value.target_truck_id,24);
 assert.deepEqual(h.notifications.map(n=>n.userId),[2,1]);
 assert(!h.calls.some(c=>c.q.startsWith('INSERT INTO transport_negotiations')));
});
test('direct request idempotent replay returns existing without push or checking map expiry',async()=>{
 const h=harness(q=>q.includes('FROM users')?[{id:3}]:[{id:5,target_truck_id:24}],3);
 const r=await h.call('createTransportRequest',body,{}, {},true);
 assert.equal(r.value.id,5);assert.equal(h.notifications.length,0);
 assert(!h.calls.some(c=>c.q.startsWith('INSERT')));
});
test('cannot reuse request key for another truck',async()=>{
 const h=harness(q=>q.includes('FROM users')?[{id:3}]:[{id:5,target_truck_id:25}],3);
 assert.equal((await h.call('createTransportRequest',body,{}, {},true)).code,409);
});
test('directed request rejects owner and own fleet administrator',async()=>{
 for(const uid of [2,1]){
  const h=harness(directed,uid);
  assert.equal((await h.call('createTransportRequest',body,{}, {},true)).code,400);
  assert(!h.calls.some(c=>c.q.startsWith('INSERT')));
 }
});
test('stale publication cannot receive a new directed request',async()=>{
 const h=harness(q=>q.includes('FROM users')?[{id:3}]:q.startsWith('SELECT id,user_id FROM transporter_trucks')?[truck]:[],3);
 assert.equal((await h.call('createTransportRequest',body,{}, {},true)).code,409);
});
test('new request cannot attach a saved location belonging to someone else',async()=>{
 const h=harness(q=>q.includes('FROM users')?[{id:3}]:[],3);
 assert.equal((await h.call('createTransportRequest',{...body,approx_pickup_saved_location_id:98},{},{},true)).code,403);
 assert(!h.calls.some(c=>c.q.startsWith('INSERT')));
});
test('targeted scope available only for exact truck owner or fleet-selected truck',async()=>{
 const h=harness((q,p)=>{
  assert.match(q,/tr.visibility_scope='truck_targeted'/);
  assert.match(q,/target.user_id=\$1 AND target.is_active=true/);
  assert.match(q,/target.id=\$2/);
  return [{id:5,target_truck_id:24,target_request_key:key,contact_phone:'12345678'}];
 },2);
 const r=await h.call('getOpenTransportRequests',{}, {},{},true);
 assert.equal(r.code,200);assert.equal(r.value[0].contact_phone,null);assert(!('target_request_key' in r.value[0]));
});
test('cannot negotiate directed request with a different truck',async()=>{
 const h=harness(q=>q.includes('FROM transport_requests')?[{id:5,user_id:3,visibility_scope:'truck_targeted',target_truck_id:25}]:[truck],2);
 assert.equal((await h.call('createTransportNegotiation',{request_id:5,truck_id:24},{},{},true)).code,403);
 assert(!h.calls.some(c=>c.q.startsWith('INSERT')));
});
test('owner can negotiate correct targeted request after map publication expires',async()=>{
 const h=harness((q,p)=>{
  if(q.includes('FROM transport_requests'))return [{id:5,user_id:3,visibility_scope:'truck_targeted',target_truck_id:24}];
  if(q.includes('FROM transporter_trucks'))return [truck];
  if(q.includes('FROM transport_negotiations'))return [];
  if(q.startsWith('INSERT INTO transport_negotiations')){assert.deepEqual(p,[5,24,3,2]);return [{id:8,truck_id:24}]}
  throw Error(q);
 },2);
 assert.equal((await h.call('createTransportNegotiation',{request_id:5,truck_id:24},{},{},true)).value.id,8);
 assert(!h.calls.some(c=>c.q.includes('transport_truck_online')));
});
test('migration enforces target and auto-hides location on commitment or unavailable',()=>{
 const sql=fs.readFileSync(path.join(__dirname,'../sql/20261226_PT03_online.sql'),'utf8');
 assert.match(sql,/lat numeric\(5,2\)/);assert.match(sql,/visibility_scope='truck_targeted' AND target_truck_id IS NOT NULL/);
 assert.match(sql,/target<>NEW.truck_id/);assert.match(sql,/pt04_hide_busy_truck AFTER INSERT OR UPDATE OF status,truck_id/);
 assert.match(sql,/DELETE FROM public.transport_truck_online WHERE truck_id=NEW.truck_id/);
 assert(!sql.includes('transport_trip_tracking'));
});
test('all six online endpoints require auth and no trip tracking route changes',()=>{
 const s=fs.readFileSync(path.join(__dirname,'../src/routes/transportRoutes.js'),'utf8');
 const routes=s.split('\n').filter(l=>/router\.(get|post|put|delete)\('\/(online-trucks|trucks\/:truck_id\/online)/.test(l));
 assert.equal(routes.length,6);assert(routes.every(l=>l.includes('requireAuth')));
});

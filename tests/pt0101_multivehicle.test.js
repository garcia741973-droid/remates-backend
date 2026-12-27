'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const helper = require('../src/services/transportTruckService');
const source = fs.readFileSync(path.join(__dirname,'../src/controllers/transportController.js'),'utf8');

function harness(handler, notifications = []) {
  const calls = [];
  const db = {query:async(sql,params=[])=>{
    sql = sql.replace(/\s+/g,' ').trim();
    calls.push([sql,params]);
    if (['BEGIN','COMMIT','ROLLBACK'].includes(sql)) return {rows:[]};
    return {rows:await handler(sql,params)};
  },release:()=>calls.push(['RELEASE'])};
  const pool={query:db.query,connect:async()=>db};
  const module={exports:{}};
  vm.runInNewContext(source,{module,exports:module.exports,console:{log(){},error(){}},process,
    require(name){
      if(name==='../config/db')return {pool};
      if(name==='../services/transportTruckService')return helper;
      if(name==='../services/transportDelegationService')return require('../src/services/transportDelegationService');
      if(name==='../services/transportTrackingService')return require('../src/services/transportTrackingService');
      if(name==='../services/transportOnlineService')return require('../src/services/transportOnlineService');
      if(name==='crypto')return require('node:crypto');
      if(name==='../services/notificationService')return {
        sendUserNotification:async(v)=>notifications.push(v),
        sendSlaughterhouseOperatorNotification:async(v)=>notifications.push(v),
      };
      return {};
    }});
  async function call(name,body={},query={},params={}) {
    const res={statusCode:200,value:undefined,status(n){this.statusCode=n;return this},json(v){this.value=v;return this}};
    await module.exports[name]({user:{user_id:1},body,query,params},res);
    return res;
  }
  return {call,calls};
}
const truck = {id:12,user_id:1,plate:'123ABC',is_active:true};
const truck2 = {...truck,id:13,plate:'567DEF'};
test('old registration stays single-truck, no insert when one exists',async()=>{
 const h=harness(sql=>sql.includes('FROM users')?[{id:1}]:[truck]);
 const r=await h.call('registerTruck',{plate:'123ABC'});
 assert.equal(r.statusCode,400); assert(!h.calls.some(([s])=>s.startsWith('INSERT')));
 assert(h.calls.some(([s])=>s==='ROLLBACK'));
});
test('new registration stores a separate truck, owner comes from auth',async()=>{
 const h=harness((sql,args)=>{if(sql.includes('FROM users'))return [{id:1}];assert(sql.startsWith('INSERT'));assert.equal(args[0],1);assert.equal(args[1],'567DEF');return [truck2]});
 const r=await h.call('registerFleetTruck',{plate:' 567def ',user_id:99});
 assert.equal(r.value.id,13);assert(h.calls.some(([s])=>s==='COMMIT'));
});
test('availability legacy works with exactly one truck',async()=>{
 const h=harness((s,p)=>s.includes('FROM transporter_trucks')?[truck]:s.includes('FROM transport_negotiations')?[]:(assert.deepEqual(Array.from(p),[true,12,1]),[truck]));
 assert.equal((await h.call('toggleTruckAvailability',{is_available:true})).statusCode,200);
});
test('ambiguity rejected without UPDATE',async()=>{
 const h=harness(()=>[truck,truck2]);
 assert.equal((await h.call('toggleTruckAvailability',{is_available:false})).statusCode,409);
 assert(!h.calls.some(([s])=>s.startsWith('UPDATE')));
});
test('foreign truck unavailable, no UPDATE',async()=>{
 const h=harness((s,p)=>{assert.deepEqual(Array.from(p),[1,99]);return []});
 assert.equal((await h.call('toggleTruckAvailability',{is_available:false,truck_id:99})).statusCode,404);
});
test('truck 13 can be enabled independently of truck 12',async()=>{
 const h=harness((s,p)=>{if(s.includes('FROM transporter_trucks')){assert.deepEqual(Array.from(p),[1,13]);return [truck2]}if(s.includes('FROM transport_negotiations')){assert.equal(p[0],13);return []}assert.deepEqual(Array.from(p),[true,13,1]);return [truck2]});
 assert.equal((await h.call('toggleTruckAvailability',{is_available:true,truck_id:13})).value.id,13);
});
test('busy truck cannot be set available or edited',async()=>{
 const h=harness(s=>s.includes('FROM transporter_trucks')?[truck]:[{id:77}]);
 assert.equal((await h.call('toggleTruckAvailability',{is_available:true,truck_id:12})).statusCode,409);
 assert.equal((await h.call('updateMyTruck',{plate:'123ABC',truck_id:12})).statusCode,409);
 assert(!h.calls.some(([s])=>s.startsWith('UPDATE')));
});
test('duplicate normalized plate conflict maps to 409',async()=>{
 const h=harness(s=>{if(s.includes('FROM users'))return [{id:1}];throw Object.assign(Error('duplicate'),{code:'23505',constraint:'pt01_unique_active_plate'})});
 assert.equal((await h.call('registerFleetTruck',{plate:'123ABC'})).statusCode,409);
});
test('new proposal uses exact truck and notifies once',async()=>{
 const notifications=[];
 const h=harness((s,p)=>{
  if(s.includes('FROM transport_requests'))return [{id:5,user_id:2,status:'open'}];
  if(s.includes('FROM transporter_trucks'))return [truck2];
  if(s.includes('FROM transport_negotiations'))return [];
  assert(s.startsWith('INSERT INTO transport_negotiations'));
  assert.deepEqual(Array.from(p),[5,13,2,1]);return [{id:100,truck_id:13}];
 },notifications);
 assert.equal((await h.call('createTransportNegotiation',{request_id:5,truck_id:13})).value.truck_id,13);
 assert.equal(notifications.length,1);
});
test('existing proposal by truck is idempotent with no notification',async()=>{
 const notifications=[];
 const h=harness((s,p)=>s.includes('FROM transport_requests')?[{id:5,user_id:2,status:'open'}]:s.includes('FROM transporter_trucks')?[truck2]:(assert.equal(p[1],13),[{id:100,truck_id:13}]),notifications);
 assert.equal((await h.call('createTransportNegotiation',{request_id:5,truck_id:13})).value.id,100);
 assert.equal(notifications.length,0);assert(!h.calls.some(([s])=>s.startsWith('INSERT')));
});
test('guide rejects a mismatched truck or foreign negotiation',async()=>{
 const h=harness(()=>[truck2]);
 assert.equal((await h.call('createGuide',{negotiation_id:5,truck_id:12})).statusCode,409);
 const f=harness(()=>[]);
 assert.equal((await f.call('createGuide',{negotiation_id:5})).statusCode,404);
});
test('cashbox is per negotiation and rejects another user',async()=>{
 const h=harness((s,p)=>{
  if(s.includes('FROM transport_negotiations')){assert.deepEqual(Array.from(p),[5,1]);return [{id:5}]}
  if(s.includes('FROM transport_trip_cashboxes'))return [];
  if(s.startsWith('INSERT INTO transport_trip_cashboxes'))return [{id:9}];
  throw Error(s);
 });
 assert.equal((await h.call('createTripCashbox',{negotiation_id:5})).value.id,9);
 const f=harness(()=>[]);
 assert.equal((await f.call('createTripCashbox',{negotiation_id:5})).statusCode,404);
 assert.equal((await f.call('addTripCashboxItem',{cashbox_id:9})).statusCode,404);
});
test('migration statuses match the code and rollback leaves data intact',()=>{
 const sql=fs.readFileSync(path.join(__dirname,'../sql/20261226_PT0101_multivehicle.sql'),'utf8');
 assert(sql.includes(helper.BUSY_SQL));assert(sql.includes(helper.PROPOSAL_SQL));
 assert(sql.indexOf('CREATE UNIQUE INDEX pt01_unique_busy_truck')<sql.indexOf('DROP INDEX public.unique_active_truck_per_user'));
 assert(!/\b(DELETE|UPDATE|TRUNCATE)\b/i.test(sql));
});
test('acceptance rejects when the truck is already reserved on a different request',async()=>{
 const h=harness((s,p)=>{
  if(s.includes('FROM transport_negotiations') && s.includes("status = 'open'"))return [{id:55,request_id:5,truck_id:13,transporter_id:2}];
  if(s.includes('FROM transport_requests'))return [{id:5,user_id:1,status:'open',requester_company_id:null}];
  if(s.includes('FROM transporter_trucks')){assert.deepEqual(Array.from(p),[2,13]);return [{...truck2,user_id:2}]}
  if(s.includes('FROM transport_negotiations')){assert.deepEqual(Array.from(p),[13,55]);return [{id:56}]}
  throw Error(s);
 });
 assert.equal((await h.call('acceptTransportNegotiation',{negotiation_id:55})).statusCode,409);
 assert(h.calls.some(([s])=>s==='ROLLBACK'));assert(!h.calls.some(([s])=>s.startsWith('UPDATE')));
});
test('private request still rejects a non-approved transporter',async()=>{
 const h=harness(s=>s.includes('FROM transport_requests')?[{id:5,user_id:2,status:'open',requester_company_id:8,visibility_scope:'company_network'}]:[{allowed:false}]);
 assert.equal((await h.call('createTransportNegotiation',{request_id:5,truck_id:13})).statusCode,403);
 assert(!h.calls.some(([s])=>s.startsWith('INSERT')));
});
test('list returns separate trucks with busy flag from negotiation',async()=>{
 const h=harness((s,p)=>{
  assert(s.includes('n.truck_id = t.id'));assert(s.includes('AS is_busy'));assert.equal(p[0],1);
  return [{...truck,is_busy:true},{...truck2,is_busy:false}];
 });
 const r=await h.call('getMyTrucks');
 assert.equal(r.value.length,2);assert.equal(r.value[0].is_busy,true);assert.equal(r.value[1].is_busy,false);
});
test('new route handlers exist and are protected by auth',()=>{
 const routes=fs.readFileSync(path.join(__dirname,'../src/routes/transportRoutes.js'),'utf8');
 assert.match(routes,/router\.post\('\/trucks', requireAuth, registerFleetTruck\)/);
 assert.match(routes,/router\.get\('\/my-trucks', requireAuth, getMyTrucks\)/);
});

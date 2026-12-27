'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const truckHelper=require('../src/services/transportTruckService');
const delegate=require('../src/services/transportDelegationService');
const source=fs.readFileSync(path.join(__dirname,'../src/controllers/transportController.js'),'utf8');
const truck={id:24,user_id:2,is_available:true,fleet_membership_id:8,fleet_id:7};
const request={id:5,user_id:3,status:'open',visibility_scope:'public',requester_company_id:null};
const negotiation={id:42,request_id:5,truck_id:24,transporter_id:2,requester_id:3,status:'open',fleet_membership_id:8,fleet_admin_user_id:1,requester_company_id:null};
function harness(handler,uid=1){
 const calls=[],notifications=[],firestore=[];
 const client={query:async(s,p=[])=>{s=s.replace(/\s+/g,' ').trim();calls.push({s,p:Array.from(p)});
   if(['BEGIN','COMMIT','ROLLBACK'].includes(s))return {rows:[]};
   return {rows:await handler(s,Array.from(p))}},release:()=>calls.push({s:'RELEASE'})};
 const pool={query:client.query,connect:async()=>client};
 const chain={collection:()=>chain,doc:()=>chain,add:async(v)=>firestore.push(v)};
 const firebase={firestore:Object.assign(()=>chain,{FieldValue:{serverTimestamp:()=>123}})};
 const module={exports:{}};
 vm.runInNewContext(source,{module,exports:module.exports,console:{log(){},error(){}},process,
 require(name){
  if(name==='../config/db')return {pool};
  if(name==='firebase-admin')return firebase;
  if(name==='../services/transportTruckService')return truckHelper;
  if(name==='../services/transportDelegationService')return delegate;
      if(name==='../services/transportTrackingService')return require('../src/services/transportTrackingService');
      if(name==='../services/transportOnlineService')return require('../src/services/transportOnlineService');
  if(name==='../services/notificationService')return {sendUserNotification:async v=>notifications.push(v),sendSlaughterhouseOperatorNotification:async v=>notifications.push(v)};
  if(name==='crypto')return require('node:crypto');
  return {};
 }});
 async function call(name,body={},query={},params={}){
  const res={code:200,value:null,status(n){this.code=n;return this},json(v){this.value=v;return this}};
  await module.exports[name]({user:{user_id:uid},body,query,params},res); return res;
 }
 return {calls,notifications,firestore,call};
}
function proposal(q,p){
 if(q.includes('FROM transport_requests'))return [request];
 if(q.includes('FROM transport_fleet_memberships'))return [truck];
 if(q.includes('FROM transport_negotiations'))return [];
 if(q.startsWith('INSERT INTO transport_negotiations')){assert.deepEqual(p,[5,24,3,2,8,1]);return [negotiation]}
 throw Error(q);
}
test('delegated proposal persists owner and separate authenticated admin; sends owner a notification without confirmation',async()=>{
 const h=harness(proposal);
 const r=await h.call('createTransportNegotiation',{fleet_id:7,truck_id:24,request_id:5,transporter_id:99});
 assert.equal(r.code,200);assert.equal(r.value.transporter_id,2);assert.equal(r.value.fleet_admin_user_id,1);
 assert.deepEqual(h.notifications.map(n=>n.userId),[3,2]);assert(h.calls.some(c=>c.s==='COMMIT'));
});
test('foreign fleet/absent membership is denied before insert',async()=>{
 const h=harness(q=>q.includes('FROM transport_requests')?[request]:[]);
 assert.equal((await h.call('createTransportNegotiation',{fleet_id:7,truck_id:24,request_id:5})).code,404);
 assert(!h.calls.some(c=>c.s.startsWith('INSERT')));
});
test('unavailable truck is denied with no negotiation write',async()=>{
 const h=harness(q=>q.includes('FROM transport_requests')?[request]:[{...truck,is_available:false}]);
 assert.equal((await h.call('createTransportNegotiation',{fleet_id:7,truck_id:24,request_id:5})).code,409);
 assert(!h.calls.some(c=>c.s.startsWith('INSERT')));
});
test('owner and admin may not negotiate own request',async()=>{
 for(const requester of [1,2]){
  const h=harness(q=>q.includes('FROM transport_requests')?[{...request,user_id:requester}]:[truck]);
  assert.equal((await h.call('createTransportNegotiation',{fleet_id:7,truck_id:24,request_id:5})).code,400);
 }
});
test('private company access requires both identities, not only administrator or truck owner',async()=>{
 const h=harness((q,p)=>{
  if(q.includes('FROM transport_requests'))return [{...request,visibility_scope:'company_network',requester_company_id:10}];
  if(q.includes('FROM transport_fleet_memberships'))return [truck];
  if(q.includes('FROM slaughterhouse_company_transporters'))return [{allowed:p[1]===2}];
  throw Error(q);
 });
 assert.equal((await h.call('createTransportNegotiation',{fleet_id:7,truck_id:24,request_id:5})).code,403);
 assert(!h.calls.some(c=>c.s.startsWith('INSERT')));
 assert.deepEqual(h.calls.filter(c=>c.s.includes('FROM slaughterhouse_company_transporters')).map(c=>c.p[1]),[2,1]);
});
test('selected private request also requires both invitations',async()=>{
 const h=harness((q,p)=>{
  if(q.includes('FROM transport_requests'))return [{...request,visibility_scope:'selected',requester_company_id:10}];
  if(q.includes('FROM transport_fleet_memberships'))return [truck];
  if(q.includes('FROM transport_request_invites'))return [{allowed:p[2]===2}];
  throw Error(q);
 });
 assert.equal((await h.call('createTransportNegotiation',{fleet_id:7,truck_id:24,request_id:5})).code,403);
});
test('existing independent proposal cannot be adopted or exposed to fleet admin',async()=>{
 const h=harness(q=>q.includes('FROM transport_requests')?[request]:q.includes('FROM transport_fleet_memberships')?[truck]:[{...negotiation,fleet_membership_id:null,fleet_admin_user_id:null}]);
 assert.equal((await h.call('createTransportNegotiation',{fleet_id:7,truck_id:24,request_id:5})).code,409);
 assert.equal(h.notifications.length,0);
});
test('repeat same delegated proposal is idempotent',async()=>{
 const h=harness(q=>q.includes('FROM transport_requests')?[request]:q.includes('FROM transport_fleet_memberships')?[truck]:[negotiation]);
 assert.equal((await h.call('createTransportNegotiation',{fleet_id:7,truck_id:24,request_id:5})).value.id,42);
 assert.equal(h.notifications.length,0);assert(!h.calls.some(c=>c.s.startsWith('INSERT')));
});
test('fleet open requests filter both users and hide phone before payment',async()=>{
 const h=harness((q,p)=>{
  if(q.includes('FROM transport_fleet_memberships'))return [truck];
  assert.deepEqual([p[0],p[1],Array.from(p[2]),p[3]],[2,24,[2,1],1]);assert.equal((q.match(/HAVING count\(DISTINCT sp.user_id\)/g)||[]).length,2);
  return [{...request,contact_phone:'1234567'}];
 });
 const r=await h.call('getOpenTransportRequests',{}, {fleet_id:7,truck_id:24});
 assert.equal(r.code,200);assert.equal(r.value[0].contact_phone,null);
});
test('customer can accept delegated proposal directly; driver confirmation not required',async()=>{
 const h=harness((q,p)=>{
  if(q.includes("FROM transport_negotiations WHERE id = $1 AND status = 'open'"))return [negotiation];
  if(q.includes('FROM transport_requests'))return [request];
  if(q.includes('FROM transporter_trucks'))return [truck];
  if(q.includes('FROM transport_fleet_memberships'))return [{id:8}];
  if(q.includes('FROM transport_negotiations'))return [];
  if(q.includes('FROM system_payment_configs'))return [{amount:75}];
  if(q.startsWith('UPDATE'))return [];
  throw Error(q);
 },3);
 const r=await h.call('acceptTransportNegotiation',{negotiation_id:42});
 assert.equal(r.code,200);assert.equal(r.value.status,'payment_pending');assert(h.calls.some(c=>c.s==='COMMIT'));
 assert.deepEqual(h.notifications.map(n=>n.userId),[2,1]);
});
test('revoked fleet assignment cannot be accepted by client',async()=>{
 const h=harness(q=>q.includes('FROM transport_negotiations')?[negotiation]:q.includes('FROM transport_requests')?[request]:q.includes('FROM transporter_trucks')?[truck]:[],3);
 assert.equal((await h.call('acceptTransportNegotiation',{negotiation_id:42})).code,409);
 assert(!h.calls.some(c=>c.s.startsWith('UPDATE')));
});
test('administrator cannot accept on behalf of client',async()=>{
 const h=harness(q=>q.includes('FROM transport_negotiations')?[negotiation]:[request]);
 assert.equal((await h.call('acceptTransportNegotiation',{negotiation_id:42})).code,403);
});
function chatRead(q){
 if(q.includes('FROM transport_negotiations tn'))return [negotiation];
 if(q.includes('FROM transport_fleet_memberships'))return [{id:8}];
 if(q.includes('FROM transport_negotiation_messages'))return [{id:3,sender_id:2,message:'Carga lista'}];
 throw Error(q);
}
test('active administrator can read delegated chat but not archive owner chat',async()=>{
 const h=harness(chatRead);
 assert.equal((await h.call('getTransportMessages',{}, {},{negotiation_id:42})).code,200);
 assert.equal((await h.call('archiveTransportNegotiation',{negotiation_id:42})).code,403);
 assert(!h.calls.some(c=>c.s.startsWith('UPDATE')));
});
test('admin cannot read associated independent chat',async()=>{
 const h=harness(q=>q.includes('FROM transport_negotiations tn')?[{...negotiation,fleet_membership_id:null,fleet_admin_user_id:null}]:[]);
 assert.equal((await h.call('getTransportMessages',{}, {},{negotiation_id:42})).code,403);
});
test('admin revoked after proposal loses access to chat',async()=>{
 const h=harness(q=>q.includes('FROM transport_negotiations tn')?[negotiation]:[]);
 assert.equal((await h.call('getTransportMessages',{}, {},{negotiation_id:42})).code,403);
});
test('owner retains independent access after revocation',async()=>{
 const h=harness(q=>q.includes('FROM transport_negotiations tn')?[negotiation]:[{id:3,message:'Carga'}],2);
 assert.equal((await h.call('getTransportMessages',{}, {},{negotiation_id:42})).code,200);
});
function send(q,p){
 if(q.includes('FROM transport_negotiations tn'))return [negotiation];
 if(q.includes('FROM transport_fleet_memberships'))return [{id:8}];
 if(q.includes('SELECT status, chat_available_until'))return [{status:'open'}];
 if(q.startsWith('INSERT INTO transport_negotiation_messages')){
  assert.match(q,/sender_role/);assert.equal(p[1],1);assert.equal(p[8],'fleet_admin');return [{id:88,sender_id:1,sender_role:'fleet_admin'}];
 }
 throw Error(q);
}
test('chat writes true admin actor and marks role in SQL and Firestore',async()=>{
 const h=harness(send);
 const r=await h.call('sendTransportMessage',{negotiation_id:42,message:'Camion disponible'});
 assert.equal(r.code,200);assert.equal(h.firestore[0].sender_id,1);assert.equal(h.firestore[0].sender_role,'fleet_admin');
 assert.equal(h.notifications[0].userId,3);
});
test('existing anti-contact rules remain for delegated chat',async()=>{
 const h=harness(send);
 assert.equal((await h.call('sendTransportMessage',{negotiation_id:42,message:'https://example.com'})).code,400);
 assert(!h.calls.some(c=>c.s.startsWith('INSERT')));
});
test('administrator cannot operate independent dispatch as driver',async()=>{
 const h=harness(q=>q.includes('FROM transport_negotiations')?[negotiation]:[]);
 assert.equal((await h.call('createDispatch',{negotiation_id:42})).code,403);
});
test('fleet list filters active membership, actor, owner and delegated negotiations',async()=>{
 const h=harness((q,p)=>{
  if(q.startsWith('SELECT id FROM transport_fleets'))return [{id:7}];
  assert.deepEqual(p,[7,1]);assert.match(q,/n.fleet_admin_user_id=\$2 AND m.ended_at IS NULL/);
  return [negotiation];
 });
 assert.equal((await h.call('getFleetNegotiations',{}, {},{fleet_id:7})).value[0].id,42);
});
test('delegated admin cannot view map before payment',async()=>{
 const h=harness(chatRead);
 assert.equal((await h.call('getTripMapData',{}, {},{negotiationId:42})).code,403);
});
test('migration safeguards authority and open proposal withdrawal without modifying accepted trips',()=>{
 const sql=fs.readFileSync(path.join(__dirname,'../sql/20261226_PT02_delegation.sql'),'utf8');
 assert.match(sql,/FOREIGN KEY\(fleet_membership_id,truck_id\)/);
 assert.match(sql,/WHERE fleet_membership_id=NEW.id AND status='open'/);
 assert.match(sql,/t.user_id=NEW.transporter_id AND f.admin_user_id=NEW.fleet_admin_user_id/);
 assert.match(sql,/pt03_guard_fleet_message BEFORE INSERT/);
 assert.match(sql,/FOR UPDATE OF f,m,t/);
});

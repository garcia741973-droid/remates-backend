'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {createFleetHandlers,tokenHash,fleetFields}=require('../src/services/transportFleetService');
const token='a'.repeat(48);
const fleet={id:7,admin_user_id:1,name:'Salvatierra',fleet_type:'company'};
const own={id:23,user_id:1,plate:'123ABC'};
const associated={id:24,user_id:2,plate:'456DEF'};
const invite={id:9,fleet_id:7,expires_at:'2027-01-02'};
const membership={id:8,fleet_id:7,truck_id:24,joined_at:'2026-12-26'};

function harness(fn,uid=1) {
 const calls=[];
 const client={query:async(q,p=[])=>{
  q=q.replace(/\s+/g,' ').trim();calls.push({q,p});
  if(['BEGIN','COMMIT','ROLLBACK'].includes(q))return {rows:[]};
  if(q.startsWith('SELECT id FROM users'))return {rows:[{id:uid}]};
  return {rows:await fn(q,p)};
 },release:()=>calls.push({q:'RELEASE',p:[]})};
 const handlers=createFleetHandlers({query:client.query,connect:async()=>client},{makeToken:()=>token});
 async function call(name,body={},params={}) {
  const res={code:0,value:null,status(code){this.code=code;return this},json(value){this.value=value;return this}};
  await handlers[name]({user:{user_id:uid},body,params},res);
  return res;
 }
 return {calls,call};
}
const match=(q,...parts)=>parts.every(p=>q.includes(p));
const fparam={fleet_id:7};
test('create fleet gets owner from auth, accepts supported type',async()=>{
 const h=harness((q,p)=>{assert.match(q,/INSERT INTO transport_fleets/);assert.deepEqual(p,[1,'Salvatierra','company']);return [fleet]});
 assert.equal((await h.call('create',{name:' Salvatierra ',fleet_type:'company',admin_user_id:99})).code,201);
});
test('invalid fleet types and names fail without writing',async()=>{
 const h=harness(()=>{throw Error('unexpected query')});
 assert.equal((await h.call('create',{name:' ',fleet_type:'company'})).code,400);
 assert.equal((await h.call('create',{name:'X',fleet_type:'admin'})).code,400);
 assert.throws(()=>fleetFields({name:'x'.repeat(121),fleet_type:'other'}));
});
test('admin attaches own existing truck, does not update ownership or negotiation',async()=>{
 const h=harness((q,p)=>{
  if(match(q,'FROM transport_fleets','admin_user_id=$2','FOR UPDATE')){assert.deepEqual(p,[7,1]);return [fleet]}
  if(match(q,'FROM transporter_trucks','FOR UPDATE')){assert.deepEqual(p,[1,23]);return [own]}
  if(q.includes('FROM transport_fleet_memberships'))return [];
  assert.match(q,/INSERT INTO transport_fleet_memberships/);assert.deepEqual(p,[7,23,1,null]);return [{...membership,truck_id:23}];
 });
 const r=await h.call('linkOwn',{truck_id:23},fparam);
 assert.equal(r.code,200);assert.equal(r.value.truck_id,23);
 assert(h.calls.some(c=>c.q==='COMMIT'));assert(!h.calls.some(c=>/UPDATE transporter_trucks|UPDATE transport_negotiations/.test(c.q)));
});
test('foreign owner cannot be attached using admin link endpoint',async()=>{
 const h=harness(q=>q.includes('FROM transport_fleets')?[fleet]:[]);
 assert.equal((await h.call('linkOwn',{truck_id:24},fparam)).code,404);
 assert(h.calls.some(c=>c.q==='ROLLBACK'));assert(!h.calls.some(c=>c.q.startsWith('INSERT')));
});
test('nonadmin cannot link a truck to another fleet',async()=>{
 const h=harness(()=>[],2);
 assert.equal((await h.call('linkOwn',{truck_id:24},fparam)).code,404);
 assert(!h.calls.some(c=>c.q.includes('FROM transporter_trucks')));
});
test('repeat link of own truck is idempotent',async()=>{
 const h=harness(q=>q.includes('FROM transport_fleets')?[fleet]:q.includes('FROM transporter_trucks')?[own]:
  [{...membership,truck_id:23,linked_owner_user_id:1,invitation_id:99}]);
 const r=await h.call('linkOwn',{truck_id:23},fparam);
 assert.equal(r.code,200);assert(!('invitation_id' in r.value));assert(!h.calls.some(c=>c.q.startsWith('INSERT')));
});
test('existing active membership in other fleet cannot be replaced by invitation',async()=>{
 const h=harness(q=>q.includes('FROM transport_fleets')?[fleet]:q.includes('FROM transport_fleet_invitations')?[invite]:
  q.includes('FROM transporter_trucks')?[associated]:[{...membership,fleet_id:6,linked_owner_user_id:2}],2);
 assert.equal((await h.call('acceptInvite',{code:token,truck_id:24})).code,409);
 assert(!h.calls.some(c=>c.q.startsWith('UPDATE transport_fleet_invitations')));
 assert(h.calls.some(c=>c.q==='ROLLBACK'));
});
test('admin invitation contains random code, only hash persists',async()=>{
 const h=harness((q,p)=>{
  if(q.includes('FROM transport_fleets'))return [fleet];
  assert.match(q,/INSERT INTO transport_fleet_invitations/);assert.equal(p[2],tokenHash(token));assert.notEqual(p[2],token);
  assert.match(q,/interval '7 days'/);return [invite];
 });
 const r=await h.call('invite',{},fparam);
 assert.equal(r.code,201);assert.equal(r.value.code,token);
 assert(!h.calls.some(c=>c.p.includes(token)));
});
test('invite preview identifies fleet but no credentials or owner details',async()=>{
 const h=harness((q,p)=>{assert.deepEqual(p,[tokenHash(token)]);assert.match(q,/used_at IS NULL/);assert.match(q,/revoked_at IS NULL/);
  return [{fleet_id:7,name:'Salvatierra',fleet_type:'company',expires_at:invite.expires_at}]},2);
 assert.deepEqual((await h.call('previewInvite',{code:token})).value,{fleet_id:7,name:'Salvatierra',fleet_type:'company',expires_at:invite.expires_at});
});
test('acceptance uses logged in owner and consumes code atomically',async()=>{
 const h=harness((q,p)=>{
  if(q.includes('SELECT id,fleet_id,expires_at FROM transport_fleet_invitations')){assert.deepEqual(p,[tokenHash(token)]);return [invite]}
  if(q.includes('FROM transport_fleets'))return [fleet];
  if(q.includes('FROM transporter_trucks')){assert.deepEqual(p,[2,24]);return [associated]}
  if(q.includes('FROM transport_fleet_memberships'))return [];
  if(q.startsWith('INSERT INTO transport_fleet_memberships')){assert.deepEqual(p,[7,24,2,9]);return [membership]}
  assert.match(q,/UPDATE transport_fleet_invitations/);assert.deepEqual(p,[9,2]);return [{id:9}];
 },2);
 const r=await h.call('acceptInvite',{code:token,truck_id:24,user_id:1});
 assert.equal(r.code,201);assert(h.calls.some(c=>c.q==='COMMIT'));assert(!h.calls.some(c=>c.q.includes('UPDATE transporter_trucks')));
});
test('expired, used or revoked token cannot attach',async()=>{
 const h=harness((q,p)=>{assert.match(q,/expires_at > clock_timestamp\(\)/);assert.match(q,/used_at IS NULL AND revoked_at IS NULL/);return []},2);
 assert.equal((await h.call('acceptInvite',{code:token,truck_id:24})).code,404);
 assert(!h.calls.some(c=>c.q.startsWith('INSERT')));
});
test('wrong truck cannot consume invitation',async()=>{
 const h=harness(q=>q.includes('FROM transport_fleet_invitations')?[invite]:q.includes('FROM transport_fleets')?[fleet]:[],2);
 assert.equal((await h.call('acceptInvite',{code:token,truck_id:23})).code,404);
 assert(!h.calls.some(c=>c.q.startsWith('UPDATE transport_fleet_invitations')));
});
test('if code expires during write, transaction rolls back membership',async()=>{
 const h=harness(q=>q.includes('SELECT id,fleet_id,expires_at FROM')?[invite]:q.includes('FROM transport_fleets')?[fleet]:
 q.includes('FROM transporter_trucks')?[associated]:q.startsWith('INSERT INTO transport_fleet_memberships')?[membership]:[],2);
 assert.equal((await h.call('acceptInvite',{code:token,truck_id:24})).code,409);
 assert(h.calls.some(c=>c.q==='ROLLBACK'));assert(!h.calls.some(c=>c.q==='COMMIT'));
});
test('admin list derives availability by individual truck, no private documents',async()=>{
 const h=harness((q,p)=>{assert.deepEqual(p,[7,1]);assert.match(q,/n.truck_id=t.id/);assert.match(q,/f.admin_user_id=\$2/);
  assert(!q.includes('ownership_doc'));assert(!q.includes('front_photo'));return [
  {truck_id:23,is_active:true,is_available:true,is_busy:true},{truck_id:24,is_active:true,is_available:true,is_busy:false},
  {truck_id:25,is_active:true,is_available:false,is_busy:false},{truck_id:26,is_active:false,is_available:true,is_busy:false}];});
 const r=await h.call('trucks',{},fparam);
 assert.deepEqual(r.value.map(x=>x.availability_status),['busy','available','unavailable','inactive']);
 assert.deepEqual(r.value.map(x=>x.available_for_new_trip),[false,true,false,false]);
});
test('empty fleet returns [] and nonadmin cannot view fleet truck list',async()=>{
 const h=harness(()=>[{fleet_id:7,truck_id:null}]);
 assert.deepEqual((await h.call('trucks',{},fparam)).value,[]);
 const f=harness(()=>[],2);
 assert.equal((await f.call('trucks',{},fparam)).code,404);
});
test('associated owner can leave without changing independent trips',async()=>{
 const h=harness((q,p)=>{
  if(q.includes('FROM transport_fleets'))return [fleet];
  if(q.includes('FROM transport_fleet_memberships'))return [{id:8,user_id:2,linked_owner_user_id:2}];
  assert.match(q,/UPDATE transport_fleet_memberships/);assert.deepEqual(p,[8,2]);return [];
 },2);
 assert.equal((await h.call('unlink',{}, {...fparam,truck_id:24})).code,200);
 assert(!h.calls.some(c=>/UPDATE transporter_trucks|UPDATE transport_negotiations/.test(c.q)));
});
test('unrelated person cannot unlink',async()=>{
 const h=harness(q=>q.includes('FROM transport_fleets')?[fleet]:[{id:8,user_id:2,linked_owner_user_id:2}],3);
 assert.equal((await h.call('unlink',{}, {...fparam,truck_id:24})).code,404);
 assert(!h.calls.some(c=>c.q.startsWith('UPDATE')));
});
test('cannot archive fleet while trucks remain linked',async()=>{
 const h=harness(q=>q.includes('FROM transport_fleets')?[fleet]:[{id:8}]);
 assert.equal((await h.call('archive',{},fparam)).code,409);
 assert(!h.calls.some(c=>c.q.startsWith('UPDATE')));
});
test('revoke and accept serialize via fleet row; revocation cannot alter accepted invite',async()=>{
 const h=harness((q,p)=>{
  if(q.includes('FROM transport_fleets')){assert.match(q,/FOR UPDATE/);return [fleet]}
  assert.match(q,/used_at IS NULL AND revoked_at IS NULL/);assert.deepEqual(p,[7,9]);return [];
 });
 assert.equal((await h.call('revokeInvite',{}, {...fparam,invite_id:9})).code,404);
});
test('unmigrated deployment returns service unavailable on fleet route',async()=>{
 const h=harness(()=>{throw Object.assign(Error('missing'),{code:'42P01'})});
 assert.equal((await h.call('list')).code,503);
});
test('migration adds only fleet tables, guards one active fleet, rollback refuses data',()=>{
 const sql=fs.readFileSync(path.join(__dirname,'../sql/20261226_PT0102_fleets.sql'),'utf8');
 assert.match(sql,/CREATE UNIQUE INDEX pt02_one_active_fleet_per_truck[\s\S]*\(truck_id\) WHERE ended_at IS NULL/);
 assert.match(sql,/FOREIGN KEY \(invitation_id,fleet_id\)/);assert(!/\b(UPDATE|DELETE FROM|ALTER TABLE)\s+public\.(transporter_trucks|transport_negotiations|users)\b/i.test(sql));
 const rollback=fs.readFileSync(path.join(__dirname,'../sql/rollback/20261226_PT0102_rollback.sql'),'utf8');
 assert(rollback.indexOf('RAISE EXCEPTION')<rollback.indexOf('DROP TABLE'));
});
test('routes require auth and no existing route was removed',()=>{
 const s=fs.readFileSync(path.join(__dirname,'../src/routes/transportRoutes.js'),'utf8');
 const lines=s.split('\n').filter(l=>l.includes("'/fleets"));
 assert.equal(lines.length,13);
 assert(lines.some(l=>l.includes("'/fleets/:fleet_id/negotiations'") && l.includes('getFleetNegotiations')));
 assert(lines.every(l=>l.includes('requireAuth')));
 assert(s.includes("router.post('/trucks', requireAuth, registerFleetTruck)"));
});
test('fleet list only includes administered or personally associated fleets',async()=>{
 const h=harness((q,p)=>{
  assert.deepEqual(p,[2]);
  if(q.includes('FROM transport_fleets f WHERE')){assert.match(q,/admin_user_id=\$1/);return []}
  assert.match(q,/m.linked_owner_user_id=\$1 AND t.user_id=\$1/);return [{fleet_id:7,truck_id:24}];
 },2);
 assert.deepEqual((await h.call('list')).value,{administered:[],memberships:[{fleet_id:7,truck_id:24}]});
});
test('update is scoped by admin and returns 404 outside fleet',async()=>{
 const h=harness((q,p)=>{
  assert.match(q,/WHERE id=\$1 AND admin_user_id=\$2/);assert.deepEqual(p,[7,2,'Other','cooperative']);return [];
 },2);
 assert.equal((await h.call('update',{name:'Other',fleet_type:'cooperative'},fparam)).code,404);
});
test('invitation list filters states and excludes code and hash',async()=>{
 const h=harness((q,p)=>{
  assert.deepEqual(p,[7,1]);assert.match(q,/admin_user_id=\$2/);assert(!q.includes('token_hash'));assert.match(q,/used_at IS NOT NULL THEN 'accepted'/);
  return [{id:9,fleet_id:7,status:'pending'}];
 });
 assert.deepEqual((await h.call('invitations',{},fparam)).value,[{id:9,fleet_id:7,status:'pending'}]);
});
test('empty fleet archive revokes pending codes and retains records',async()=>{
 const h=harness(q=>{
  if(q.includes('FROM transport_fleets'))return [fleet];
  if(q.includes('FROM transport_fleet_memberships'))return [];
  assert.match(q,/^UPDATE transport_fleet_(invitations|fleets)|^UPDATE transport_fleets/);return [];
 });
 assert.equal((await h.call('archive',{},fparam)).code,200);
 assert(h.calls.some(c=>c.q.includes('SET revoked_at')));assert(h.calls.some(c=>c.q.includes('SET is_active=false')));
 assert(!h.calls.some(c=>c.q.startsWith('DELETE')));
});
test('admin can end association without writing truck or trip',async()=>{
 const h=harness(q=>q.includes('FROM transport_fleets')?[fleet]:q.includes('FROM transport_fleet_memberships')?[{id:8,user_id:2,linked_owner_user_id:2}]:[]);
 assert.equal((await h.call('unlink',{}, {...fparam,truck_id:24})).code,200);
 assert(!h.calls.some(c=>/UPDATE transporter_trucks|UPDATE transport_negotiations/.test(c.q)));
});

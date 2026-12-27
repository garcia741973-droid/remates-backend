'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const t=require('../src/services/transportTrackingService');
function harness(n={id:9,transporter_id:2,status:'paid',tracking_mode:'internal'},opts={}){
 const calls=[];
 const db={query:async(q,p=[])=>{
  q=q.replace(/\s+/g,' ').trim();calls.push({q,p});
  if(q.startsWith('SELECT * FROM transport_negotiations'))return {rows:[n]};
  if(q.startsWith('SELECT m.id'))return {rows:opts.delegate?[{id:5}]:[]};
  if(q.startsWith('SELECT external_url'))return {rows:opts.url?[{external_url:opts.url}]:[]};
  if(q.startsWith('INSERT INTO transport_negotiation_messages'))return {rows:[{id:88}]};
  if(q.startsWith('INSERT INTO transport_trip_tracking'))return {rows:[{id:99}]};
  return {rows:[]};
 },release(){}};
 return {calls,pool:{connect:async()=>db}};
}
const url='https://gps.example.com/map?token=abc';
const own={isTransporter:true};
const requester={isRequesterSide:true};
const n=(status='paid',tracking_mode='internal')=>({id:9,transporter_id:2,status,tracking_mode});
const status=code=>e=>e.httpStatus===code;
test('only ordinary HTTPS URLs; rejects credential, IP, local, scheme, whitespace and port forms',()=>{
 assert.equal(t.externalUrl(url),url);
 for(const x of ['http://gps.example.com','https://user:pw@gps.example.com','https://127.0.0.1','https://[::1]','https://localhost','https://foo.local','https://foo.internal','javascript:alert(1)','https://gps.example.com:9000','https://gps.example.com/a b','https://gps.example.com\\x',true,'https://2130706433'])assert.throws(()=>t.externalUrl(x),status(400));
});
test('coordinate pair is optional only when both absent',()=>{
 assert.deepEqual(t.coordinates(null,undefined,true),[null,null]);
 assert.deepEqual(t.coordinates('0',0),[0,0]);
 for(const pair of [[null,-63],[-91,0],[0,181],['',0],[true,0]])assert.throws(()=>t.coordinates(...pair,true),status(400));
});
test('owner changes mode and stores secret only in separate table, not chat',async()=>{
 const h=harness();const r=await t.settings(h.pool,9,2,own,{tracking_mode:'external',external_url:url});
 assert.equal(r.data.external_url,url);assert.equal(r.notice.sender_id,2);
 assert(!JSON.stringify(r.notice).includes(url));
 assert.equal(h.calls.filter(c=>JSON.stringify(c.p).includes(url)).length,1);
 assert(h.calls.some(c=>c.q==='COMMIT'));
});
test('requester reads external link, cannot change mode',async()=>{
 const h=harness(n('paid','external'),{url});
 const r=await t.settings(h.pool,9,3,requester);assert.equal(r.data.external_url,url);assert.equal(r.data.can_edit,false);
 await assert.rejects(t.settings(h.pool,9,3,requester,{tracking_mode:'manual'}),status(403));
});
test('unrelated and revoked admin cannot read link',async()=>{
 const h=harness({...n('paid','external'),fleet_membership_id:5,fleet_admin_user_id:4},{url});
 for(const a of [{},{isFleetAdmin:true}])await assert.rejects(t.settings(h.pool,9,4,a),status(403));
 assert(!h.calls.some(c=>c.q.startsWith('SELECT external_url')));
});
test('active delegate can share link but cannot turn on owner device tracking',async()=>{
 const h=harness({...n('paid','manual'),fleet_membership_id:5,fleet_admin_user_id:4},{delegate:true});
 const a={isFleetAdmin:true};
 await assert.rejects(t.settings(h.pool,9,4,a,{tracking_mode:'internal'}),status(403));
 const r=await t.settings(h.pool,9,4,a,{tracking_mode:'external',external_url:url});
 assert.equal(r.notice.sender_role,'fleet_admin');assert.equal(r.data.can_enable_internal,false);
});
test('no settings disclosure before formal contract or after cancellation',async()=>{
 for(const s of ['open','payment_pending','cancelled','rejected']){
  const h=harness(n(s,'external'),{url});await assert.rejects(t.settings(h.pool,9,2,own),status(409));
  assert(!h.calls.some(c=>c.q.startsWith('SELECT external_url')));
 }
});
test('delivered shows mode only and cannot change settings',async()=>{
 const h=harness(n('delivered','external'),{url});const r=await t.settings(h.pool,9,2,own);
 assert.equal(r.data.external_url,null);assert.equal(r.data.can_edit,false);
 await assert.rejects(t.settings(h.pool,9,2,own,{tracking_mode:'manual'}),status(409));
});
test('same link and mode are idempotent',async()=>{
 const h=harness(n('paid','external'),{url});
 const r=await t.settings(h.pool,9,2,own,{tracking_mode:'external',external_url:url});
 assert(!r.notice);assert(!h.calls.some(c=>/^(UPDATE|INSERT|DELETE)/.test(c.q)));
});
test('explicit null revokes link without requiring GPS',async()=>{
 const h=harness(n('paid','external'),{url});
 const r=await t.settings(h.pool,9,2,own,{tracking_mode:'external',external_url:null});
 assert.equal(r.data.external_url,null);assert(h.calls.some(c=>c.q.startsWith('DELETE FROM transport_trip_external_tracking')));
});
test('manual/external prepare and finish work without coordinates',async()=>{
 for(const m of ['manual','external']){
 const h=harness(n('paid',m));assert.equal((await t.progress(h.pool,2,{negotiation_id:9},'prepare')).tracking_mode,m);
 const a=harness(n('trip_active',m));assert.equal((await t.progress(a.pool,2,{negotiation_id:9},'finish')).success,true);
 assert.deepEqual(a.calls.find(c=>c.q.startsWith('UPDATE')).p,[9,null,null]);
 }
});
test('late GPS in manual/external cannot write, returns explicit conflict',async()=>{
 for(const m of ['manual','external']){
 const h=harness(n('trip_active',m));await assert.rejects(t.progress(h.pool,2,{negotiation_id:9,latitude:0,longitude:0},'point'),e=>e.httpStatus===409&&e.publicCode==='TRACKING_DISABLED');
 assert(!h.calls.some(c=>/^(UPDATE|INSERT)/.test(c.q)));
 }
});
test('unpaid, rejected, cancelled and delivered trips cannot restart or receive GPS',async()=>{
 for(const s of ['open','payment_pending','rejected','cancelled','delivered'])for(const action of ['prepare','start','point','finish']){
 const h=harness(n(s));await assert.rejects(t.progress(h.pool,2,{negotiation_id:9,latitude:0,longitude:0},action),status(409));
 assert(!h.calls.some(c=>/^(UPDATE|INSERT)/.test(c.q)));
 }
});
test('only truck owner sends GPS or changes operational state',async()=>{
 const h=harness();await assert.rejects(t.progress(h.pool,4,{negotiation_id:9},'start'),status(403));
});
test('GPS after dispatch preserves delivery_pending, lock precedes write',async()=>{
 const h=harness(n('delivery_pending'));const r=await t.progress(h.pool,2,{negotiation_id:9,latitude:-17,longitude:-63},'point');
 assert.equal(r.id,99);assert.match(h.calls[1].q,/FOR UPDATE/);
 const q=h.calls.find(c=>c.q.startsWith('UPDATE')).q;assert.match(q,/CASE WHEN status IN \('paid','loading_completed'\) THEN 'trip_active' ELSE status END/);
});
test('invalid GPS and finishing paid trip rejected',async()=>{
 const h=harness();await assert.rejects(t.progress(h.pool,2,{negotiation_id:9},'finish'),status(409));
 for(const v of [{latitude:91},{speed:-1},{tracked_at:'garbage'}])await assert.rejects(t.progress(h.pool,2,{negotiation_id:9,latitude:0,longitude:0,...v},'point'),status(400));
});
test('legacy negotiation before migration still defaults internal, settings disabled',async()=>{
 const h=harness({id:9,transporter_id:2,status:'paid'});
 assert.equal((await t.progress(h.pool,2,{negotiation_id:9},'prepare')).tracking_mode,'internal');
 await assert.rejects(t.settings(h.pool,9,2,own),status(503));
});
test('route authentication and public token expiry/state checks; chat still blocks arbitrary links',()=>{
 const router=fs.readFileSync('src/routes/transportRoutes.js','utf8'), controller=fs.readFileSync('src/controllers/transportController.js','utf8');
 assert.match(router,/router.get\('\/trip-tracking-settings\/:negotiation_id',requireAuth/);
 assert.match(router,/router.put\('\/trip-tracking-settings\/:negotiation_id',requireAuth/);
 assert.match(controller,/COALESCE\(tpt.expires_at,tpt.created_at\+interval '48 hours'\)>NOW\(\)/);
 assert.match(controller,/COALESCE\(to_jsonb\(tn\)->>'tracking_mode','internal'\)='internal'/);
 assert.match(controller,/\/https\?:/);
 const sql=fs.readFileSync('sql/20261227_PT04_tracking.sql','utf8');
 assert.match(sql,/BEFORE INSERT ON public.transport_trip_tracking/);assert.match(sql,/DELETE FROM public.transport_trip_external_tracking/);
});
test('delivery SQL writes are committed before external notifications and missing GPS is not invented',()=>{
 const code=fs.readFileSync('src/controllers/transportController.js','utf8');
 const d=code.slice(code.indexOf('const createDeliveryReport ='),code.indexOf('const getTripTracking ='));
 assert.match(d,/LIMIT 1 FOR UPDATE/);
 assert.match(d,/tracking.coordinates\(delivery_lat,delivery_lng,true\)/);
 assert(d.indexOf("client.query('COMMIT')")<d.indexOf('await admin'));
 assert.match(d,/lat: delivery_lat \?\? null/);
 assert.match(d,/client.query\('ROLLBACK'\)/);
 const dispatch=code.slice(code.indexOf('const createDispatch ='),code.indexOf('const tripAction='));
 assert.match(dispatch,/tracking.formal\(negotiation\)/);
 assert.match(dispatch,/tracking.coordinates\(pickup_lat,pickup_lng,true\)/);
 assert.match(dispatch,/slaughterhouse_troops/);
});

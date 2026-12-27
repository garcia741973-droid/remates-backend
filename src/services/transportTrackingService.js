'use strict';
const {isIP}=require('node:net');
const {httpError,positiveId,transaction}=require('./transportTruckService');
const {activeDelegate}=require('./transportDelegationService');
const FORMAL=['paid','loading_completed','trip_active','in_trip','delivery_pending'];
const MODES=['internal','external','manual'];
const formal=n=>FORMAL.includes(n.status);
const mode=n=>n.tracking_mode||'internal';
function externalUrl(value){
 if(value===null)return null;
 if(typeof value!=='string'||value.length>2048||/[\s\x00-\x1f\x7f\\]/.test(value))throw httpError(400,'Enlace HTTPS inválido');
 let u;try{u=new URL(value)}catch{throw httpError(400,'Enlace HTTPS inválido')}
 const h=u.hostname.toLowerCase().replace(/\.$/,'');
 if(u.protocol!=='https:'||u.username||u.password||u.port||isIP(h)||h.includes(':')||!h.includes('.')||
 /(?:^|\.)(localhost|local|internal|test|invalid|onion|home|lan)$/.test(h))throw httpError(400,'Usa un enlace HTTPS público sin credenciales');
 return u.toString();
}
function coordinates(lat,lng,optional=false){
 if(lat==null&&lng==null&&optional)return [null,null];
 const valid=(v,min,max)=>['number','string'].includes(typeof v)&&String(v).trim()!==''&&Number.isFinite(Number(v))&&Number(v)>=min&&Number(v)<=max;
 if(!valid(lat,-90,90)||!valid(lng,-180,180))throw httpError(400,'Coordenadas inválidas');
 return [Number(lat),Number(lng)];
}
async function locked(db,id){
 const r=await db.query('SELECT * FROM transport_negotiations WHERE id=$1 FOR UPDATE',[positiveId(id,'negotiation_id')]);
 if(!r.rows.length)throw httpError(404,'Viaje no encontrado');
 return r.rows[0];
}
function owner(n,uid){if(Number(n.transporter_id)!==Number(uid))throw httpError(403,'Solo el camionero puede realizar esta operación')}
function requireFormal(n){if(!formal(n))throw httpError(409,'El viaje no está contratado o ya finalizó')}
async function settings(pool,id,uid,access,body){
 return transaction(pool,async db=>{
  const n=await locked(db,id);
  const own=Number(n.transporter_id)===Number(uid);
  const delegate=!own&&Boolean(access.isFleetAdmin)&&await activeDelegate(db,n,uid,{lock:true});
  if(!own&&!delegate&&!access.isRequesterSide)throw httpError(403,'No autorizado');
  if(!formal(n)&&n.status!=='delivered')throw httpError(409,'Seguimiento disponible después de contratar');
  if(n.tracking_mode===undefined)throw httpError(503,'Configuración de seguimiento aún no habilitada');
  let current=null;
  if(formal(n)&&mode(n)==='external'){
   const r=await db.query('SELECT external_url FROM transport_trip_external_tracking WHERE negotiation_id=$1',[n.id]);
   current=r.rows[0]?.external_url||null;
  }
  const canEdit=formal(n)&&(own||delegate);
  const result={tracking_mode:mode(n),external_url:current,can_edit:canEdit,can_enable_internal:formal(n)&&own};
  if(body===undefined)return {data:result};
  requireFormal(n);
  if(!canEdit)throw httpError(403,'Solo el transportista o administrador delegado puede modificar el seguimiento');
  const next=body.tracking_mode;
  if(!MODES.includes(next))throw httpError(400,'Modo de seguimiento inválido');
  if(next==='internal'&&!own&&mode(n)!=='internal')throw httpError(403,'Solo el camionero puede activar su GPS');
  if(next!=='external'&&body.external_url!=null)throw httpError(400,'El enlace requiere modo externo');
  const url=next==='external'?(Object.hasOwn(body,'external_url')?externalUrl(body.external_url):current):null;
  if(next===mode(n)&&url===current)return {data:result};
  await db.query('UPDATE transport_negotiations SET tracking_mode=$2,tracking_mode_updated_at=NOW(),tracking_mode_updated_by=$3 WHERE id=$1',[n.id,next,uid]);
  if(url)await db.query('INSERT INTO transport_trip_external_tracking(negotiation_id,external_url,updated_by) VALUES($1,$2,$3) ON CONFLICT(negotiation_id) DO UPDATE SET external_url=EXCLUDED.external_url,updated_by=EXCLUDED.updated_by,updated_at=NOW()',[n.id,url,uid]);
  else await db.query('DELETE FROM transport_trip_external_tracking WHERE negotiation_id=$1',[n.id]);
  const message=next==='external'?(url?'Seguimiento externo disponible. Consulta el enlace en este viaje.':'Seguimiento externo sin enlace compartido.'):next==='manual'?'Seguimiento del viaje sin GPS en Plaza Ganadera.':'Seguimiento GPS de Plaza Ganadera habilitado.';
  const r=await db.query("INSERT INTO transport_negotiation_messages(negotiation_id,sender_id,message,message_kind,sender_role) VALUES($1,$2,$3,'tracking_settings',$4) RETURNING id",[n.id,uid,message,delegate?'fleet_admin':null]);
  return {data:{...result,tracking_mode:next,external_url:url},notice:{id:r.rows[0].id,message,sender_id:uid,...(delegate?{sender_role:'fleet_admin'}:{})}};
 });
}
async function progress(pool,uid,body,action){
 return transaction(pool,async db=>{
  const n=await locked(db,body.negotiation_id);owner(n,uid);requireFormal(n);
  if(action==='finish'){
   if(n.status==='paid')throw httpError(409,'Inicia el viaje antes de finalizarlo');
   const [lat,lng]=coordinates(body.latitude,body.longitude,true);
   await db.query("UPDATE transport_negotiations SET status='delivery_pending', delivered_at=COALESCE(delivered_at,NOW()), real_destination_lat=COALESCE($2,real_destination_lat),real_destination_lng=COALESCE($3,real_destination_lng) WHERE id=$1",[n.id,lat,lng]);
   return {success:true};
  }
  if(action==='point'){
   if(mode(n)!=='internal')throw Object.assign(httpError(409,'GPS desactivado para este viaje'),{publicCode:'TRACKING_DISABLED'});
   const [lat,lng]=coordinates(body.latitude,body.longitude);
   const speed=body.speed==null?0:body.speed;
   if(!['number','string'].includes(typeof speed)||String(speed).trim()===''||!Number.isFinite(Number(speed))||Number(speed)<0)throw httpError(400,'Velocidad inválida');
   const time=body.tracked_at==null?new Date():new Date(body.tracked_at);
   if((body.tracked_at!=null&&typeof body.tracked_at!=='string')||!Number.isFinite(time.getTime())||time.getTime()>Date.now()+300000)throw httpError(400,'Fecha GPS inválida');
   await db.query("UPDATE transport_negotiations SET status=CASE WHEN status IN ('paid','loading_completed') THEN 'trip_active' ELSE status END, trip_started_at=COALESCE(trip_started_at,NOW()),real_origin_lat=COALESCE(real_origin_lat,$2),real_origin_lng=COALESCE(real_origin_lng,$3) WHERE id=$1",[n.id,lat,lng]);
   const r=await db.query('INSERT INTO transport_trip_tracking(negotiation_id,latitude,longitude,speed,tracked_at) VALUES($1,$2,$3,$4,$5) RETURNING *',[n.id,lat,lng,Number(speed),time]);
   return r.rows[0];
  }
  await db.query("UPDATE transport_negotiations SET status=CASE WHEN status='paid' THEN 'trip_active' ELSE status END, trip_started_at=CASE WHEN $2 THEN COALESCE(trip_started_at,NOW()) ELSE trip_started_at END WHERE id=$1",[n.id,action==='start'||mode(n)!=='internal']);
  return {success:true,tracking_mode:mode(n)};
 });
}
function trackingError(res,e){
 if(e.publicCode)return res.status(e.httpStatus).json({error:e.message,code:e.publicCode});
 if(e.httpStatus)return res.status(e.httpStatus).json({error:e.message});
 if(['42P01','42703'].includes(e.code))return res.status(503).json({error:'Seguimiento aún no habilitado'});
 if(e.code==='23514'&&String(e.message).startsWith('PT04:'))return res.status(409).json({error:e.message});
 if(['40P01','40001'].includes(e.code))return res.status(409).json({error:'El viaje cambió. Vuelve a intentarlo.'});
 // Do not log URL-bearing query parameters or exception details.
 console.error('PT04 tracking error',e.code||'unknown');
 return res.status(500).json({error:'Error gestionando seguimiento'});
}
module.exports={FORMAL,formal,mode,externalUrl,coordinates,locked,owner,requireFormal,settings,progress,trackingError};

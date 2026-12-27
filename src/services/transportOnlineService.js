'use strict';
const crypto=require('node:crypto');
const {positiveId,httpError,ownedTruck,busyTrip,transaction,respondTruckError,BUSY_SQL}=require('./transportTruckService');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TTL_MINUTES=30;
const BOLIVIA_BOUNDS=Object.freeze([-23,-9.5,-70,-57]);
function uuid(value,label){
 if(typeof value!=='string'||!UUID.test(value))throw httpError(400,label+' inválido');
 return value.toLowerCase();
}
function finite(value,min,max,label){
 if(!['string','number'].includes(typeof value)||String(value).trim()===''||!Number.isFinite(Number(value))||
    Number(value)<min||Number(value)>max)throw httpError(400,label+' inválido');
 return Number(value);
}
function position(body,now=Date.now()){
 const lat=finite(body.lat,-90,90,'lat'),lng=finite(body.lng,-180,180,'lng');
 if(!['gps','manual'].includes(body.source))throw httpError(400,'Origen de ubicación inválido');
 let observed=now;
 if(body.source==='gps'){
   if(typeof body.observed_at!=='string'||!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(body.observed_at))
     throw httpError(400,'Fecha GPS inválida');
   observed=Date.parse(body.observed_at);
   if(!Number.isFinite(observed)||observed<now-5*60*1000||observed>now+60*1000)
     throw httpError(400,'Ubicación GPS vencida o futura');
   if(body.accuracy_m!=null)finite(body.accuracy_m,0,5000,'Precisión GPS');
 }
 // No raw coordinate or history is persisted. 0.01° grid is approximately 1 km.
 return {lat:Math.round(lat*100)/100,lng:Math.round(lng*100)/100,source:body.source,
  observed_at:new Date(Math.min(observed,now)).toISOString()};
}
function bounds(q){
 const names=['min_lat','max_lat','min_lng','max_lng'];
 if(names.every(k=>q[k]==null))return [...BOLIVIA_BOUNDS];
 if(names.some(k=>q[k]==null))throw httpError(400,'Completa los cuatro límites del mapa');
 const v=names.map((k,i)=>finite(q[k],i<2?-90:-180,i<2?90:180,k));
 if(v[0]>=v[1]||v[2]>=v[3])throw httpError(400,'Límites de mapa inválidos');
 return v;
}
function onlineError(res,error,fallback){
 if(['42P01','42703'].includes(error.code))return res.status(503).json({error:'Camiones en línea aún no habilitado'});
 if(error.code==='23514' && /PT03:/.test(error.message||''))return res.status(409).json({error:error.message});
 return respondTruckError(res,error,fallback);
}
async function availableOwned(db,uid,truckId){
 const truck=await ownedTruck(db,uid,truckId,{lock:true});
 if(truck.is_available!==true||await busyTrip(db,truck.id))throw httpError(409,'El camión no está disponible para publicar');
 return truck;
}
const PUBLIC_FIELDS=`t.id AS truck_id,t.truck_type,t.capacity_large,t.capacity_small,t.has_trailer,t.trailer_capacity,
 t.is_verified,o.lat::float8 AS lat,o.lng::float8 AS lng,o.source,date_trunc('minute',o.updated_at) AS updated_at`;
const VISIBLE=`t.is_active=true AND t.is_available=true AND o.owner_user_id=t.user_id
 AND o.expires_at>clock_timestamp() AND NOT EXISTS(SELECT 1 FROM transport_negotiations n WHERE n.truck_id=t.id AND n.status IN (${BUSY_SQL}))`;
function createOnlineHandlers(pool,{now=()=>Date.now(),newSession=()=>crypto.randomUUID()}={}){
 let nextCleanupAt=0;
 const handle=fn=>async(req,res)=>{
  try{
   const uid=positiveId(req.user?.user_id,'usuario');
   const a=await pool.query('SELECT id FROM users WHERE id=$1 AND is_active=true',[uid]);
   if(!a.rows.length)throw httpError(403,'Cuenta no disponible');
   const data=await fn(uid,req.body||{},req.params||{},req.query||{});
   res.set?.('Cache-Control','no-store');
   return res.json(data);
  }catch(e){return onlineError(res,e,'Error gestionando camiones en línea');}
 };
 return {
  start:handle(async(uid,body,params)=>{
   if(body.consent!==true)throw httpError(400,'Activa voluntariamente la publicación del camión');
   const tid=positiveId(params.truck_id),p=position(body,now()),session=newSession();
   // An explicit start is the only action that can create/recreate a publication.
   return transaction(pool,async(db)=>{
    await availableOwned(db,uid,tid);
    const r=await db.query(`INSERT INTO transport_truck_online(truck_id,owner_user_id,session_id,lat,lng,source,observed_at,updated_at,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp(),clock_timestamp()+interval '${TTL_MINUTES} minutes')
      ON CONFLICT(truck_id) DO UPDATE SET owner_user_id=EXCLUDED.owner_user_id,session_id=EXCLUDED.session_id,
       lat=EXCLUDED.lat,lng=EXCLUDED.lng,source=EXCLUDED.source,observed_at=EXCLUDED.observed_at,
       updated_at=EXCLUDED.updated_at,expires_at=EXCLUDED.expires_at
      RETURNING truck_id,session_id,lat::float8 AS lat,lng::float8 AS lng,source,updated_at,expires_at`,
      [tid,uid,session,p.lat,p.lng,p.source,p.observed_at]);
    return r.rows[0];
   });
  }),
  refresh:handle(async(uid,body,params)=>{
   const tid=positiveId(params.truck_id),session=uuid(body.session_id,'Sesión'),p=position(body,now());
   return transaction(pool,async(db)=>{
    await availableOwned(db,uid,tid);
    const r=await db.query(`UPDATE transport_truck_online SET lat=$4,lng=$5,source=$6,observed_at=$7,
      updated_at=clock_timestamp(),expires_at=clock_timestamp()+interval '${TTL_MINUTES} minutes'
      WHERE truck_id=$1 AND owner_user_id=$2 AND session_id=$3 AND expires_at>clock_timestamp()
       AND observed_at<$7::timestamptz
      RETURNING truck_id,session_id,lat::float8 AS lat,lng::float8 AS lng,source,updated_at,expires_at`,
      [tid,uid,session,p.lat,p.lng,p.source,p.observed_at]);
    if(!r.rows.length)throw httpError(409,'Publicación vencida, desactivada o actualización anterior; vuelve a publicar si corresponde');
    return r.rows[0];
   });
  }),
  stop:handle(async(uid,body,params)=>{
   const tid=positiveId(params.truck_id);
   // Allow own inactive truck to be removed, too; never remove another user's position.
   return transaction(pool,async(db)=>{
    const t=await db.query('SELECT id FROM transporter_trucks WHERE id=$1 AND user_id=$2 FOR UPDATE',[tid,uid]);
    if(!t.rows.length)throw httpError(404,'Camión no disponible');
    const r=await db.query('DELETE FROM transport_truck_online WHERE truck_id=$1 AND owner_user_id=$2 RETURNING truck_id',[tid,uid]);
    return {success:true,removed:r.rows.length>0};
   });
  }),
  mine:handle(async(uid,body,params)=>{
   const tid=positiveId(params.truck_id);
   await ownedTruck(pool,uid,tid);
   const r=await pool.query(`SELECT o.truck_id,o.session_id,o.lat::float8 AS lat,o.lng::float8 AS lng,o.source,o.updated_at,o.expires_at
     FROM transport_truck_online o JOIN transporter_trucks t ON t.id=o.truck_id
     WHERE o.truck_id=$1 AND o.owner_user_id=$2 AND ${VISIBLE}`,[tid,uid]);
   return r.rows[0]||null;
  }),
  list:handle(async(uid,body,params,q)=>{
   const b=bounds(q);
   const limit=q.limit==null?200:positiveId(q.limit,'limit');
   if(limit>200)throw httpError(400,'Máximo 200 camiones por consulta');
   // Opportunistic cleanup at most once/minute per backend instance, regardless of map pan frequency.
   if(now()>=nextCleanupAt){
    nextCleanupAt=now()+60000;
    try { await pool.query('DELETE FROM transport_truck_online WHERE expires_at<=clock_timestamp()'); }
    catch(error){ nextCleanupAt=0; throw error; }
   }
   const r=await pool.query(`SELECT ${PUBLIC_FIELDS} FROM transport_truck_online o JOIN transporter_trucks t ON t.id=o.truck_id
     JOIN users u ON u.id=t.user_id AND u.is_active=true
     WHERE ${VISIBLE} AND o.lat BETWEEN $1 AND $2 AND o.lng BETWEEN $3 AND $4
     ORDER BY o.updated_at DESC,t.id LIMIT $5`,[...b,limit+1]);
   return {trucks:r.rows.slice(0,limit),truncated:r.rows.length>limit,ttl_minutes:TTL_MINUTES,approximate:true};
  }),
  detail:handle(async(uid,body,params)=>{
   const tid=positiveId(params.truck_id);
   const r=await pool.query(`SELECT ${PUBLIC_FIELDS} FROM transport_truck_online o JOIN transporter_trucks t ON t.id=o.truck_id
     JOIN users u ON u.id=t.user_id AND u.is_active=true WHERE t.id=$1 AND ${VISIBLE}`,[tid]);
   if(!r.rows.length)throw httpError(404,'Camión ya no visible');
   return r.rows[0];
  })
 };
}
async function createDirectedRequest(pool,uid,body){
 const truckId=positiveId(body.target_truck_id,'target_truck_id'), key=uuid(body.target_request_key,'Clave de solicitud');
 // Validates essential fields for the new path without changing the legacy form's validation.
 if(typeof body.origin!=='string'||!body.origin.trim()||typeof body.destination!=='string'||!body.destination.trim()||
   typeof body.animal_type!=='string'||!body.animal_type.trim())throw httpError(400,'Completa origen, destino y tipo de carga');
 const quantity=positiveId(body.quantity,'cantidad');
 return transaction(pool,async(db)=>{
  const user=await db.query('SELECT id FROM users WHERE id=$1 AND is_active=true FOR UPDATE',[uid]);
  if(!user.rows.length)throw httpError(403,'Cuenta no disponible');
  const replay=await db.query('SELECT * FROM transport_requests WHERE user_id=$1 AND target_request_key=$2',[uid,key]);
  if(replay.rows.length){
    if(replay.rows[0].target_truck_id!==truckId)throw httpError(409,'La clave corresponde a otro camión');
    return {request:replay.rows[0],created:false,recipients:[]};
  }
  const savedIds=[...new Set([body.approx_pickup_saved_location_id,body.approx_dropoff_saved_location_id].filter(v=>v!=null).map(v=>positiveId(v,'Ubicación guardada')))];
  if(savedIds.length){
   const locations=await db.query('SELECT id FROM transport_saved_locations WHERE id=ANY($1::integer[]) AND user_id=$2 AND company_id IS NULL',[savedIds,uid]);
   if(locations.rows.length!==savedIds.length)throw httpError(403,'Ubicación guardada no autorizada');
  }
  // Lock truck, then recheck online publication. Do not reserve the vehicle at this point.
  const locked=await db.query('SELECT id,user_id FROM transporter_trucks WHERE id=$1 AND is_active=true AND is_available=true FOR UPDATE',[truckId]);
  if(!locked.rows.length)throw httpError(409,'Camión ya no disponible');
  const owner=locked.rows[0].user_id;
  if(Number(owner)===Number(uid))throw httpError(400,'No puedes solicitar tu propio camión');
  const online=await db.query(`SELECT o.truck_id FROM transport_truck_online o JOIN transporter_trucks t ON t.id=o.truck_id
    JOIN users u ON u.id=t.user_id AND u.is_active=true WHERE o.truck_id=$1 AND ${VISIBLE} FOR UPDATE OF o`,[truckId]);
  if(!online.rows.length)throw httpError(409,'Camión ya no visible o comprometido');
  const f=await db.query(`SELECT f.admin_user_id FROM transport_fleet_memberships m JOIN transport_fleets f ON f.id=m.fleet_id
    JOIN users u ON u.id=f.admin_user_id AND u.is_active=true
    WHERE m.truck_id=$1 AND m.linked_owner_user_id=$2 AND m.ended_at IS NULL AND f.is_active=true`,[truckId,owner]);
  // No self-request through an associated truck of the requester's own fleet.
  if(f.rows.some(x=>Number(x.admin_user_id)===Number(uid)))throw httpError(400,'No puedes solicitar un camión que administras');
  const r=await db.query(`INSERT INTO transport_requests(user_id,origin,destination,quantity,animal_type,travel_date,notes,contact_phone,
    approx_pickup_source,approx_pickup_saved_location_id,approx_pickup_lat,approx_pickup_lng,approx_pickup_notes,
    approx_dropoff_source,approx_dropoff_saved_location_id,approx_dropoff_lat,approx_dropoff_lng,approx_dropoff_notes,
    visibility_scope,target_truck_id,target_request_key)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'truck_targeted',$19,$20) RETURNING *`,
    [uid,body.origin.trim(),body.destination.trim(),quantity,body.animal_type.trim(),body.travel_date||null,body.notes||null,body.contact_phone||null,
     body.approx_pickup_source||null,body.approx_pickup_saved_location_id||null,body.approx_pickup_lat??null,body.approx_pickup_lng??null,body.approx_pickup_notes||null,
     body.approx_dropoff_source||null,body.approx_dropoff_saved_location_id||null,body.approx_dropoff_lat??null,body.approx_dropoff_lng??null,body.approx_dropoff_notes||null,truckId,key]);
  return {request:r.rows[0],created:true,recipients:[...new Set([owner,...f.rows.map(x=>x.admin_user_id)])]};
 });
}
module.exports={createOnlineHandlers,createDirectedRequest,position,bounds,uuid,onlineError,TTL_MINUTES};

'use strict';
const {positiveId,httpError,BUSY_SQL}=require('./transportTruckService');
async function fleetTruck(db, actorId, rawFleetId, rawTruckId, {lock=false, available=false}={}) {
  const fleetId=positiveId(rawFleetId,'fleet_id'), truckId=positiveId(rawTruckId);
  const r=await db.query(`SELECT t.id,t.user_id,t.is_available,m.id AS fleet_membership_id,f.id AS fleet_id,f.name AS fleet_name
    FROM transport_fleet_memberships m
    JOIN transport_fleets f ON f.id=m.fleet_id
    JOIN transporter_trucks t ON t.id=m.truck_id AND t.user_id=m.linked_owner_user_id
    JOIN users a ON a.id=f.admin_user_id AND a.is_active=true
    JOIN users u ON u.id=t.user_id AND u.is_active=true
    WHERE f.id=$1 AND f.admin_user_id=$2 AND f.is_active=true
      AND m.truck_id=$3 AND m.ended_at IS NULL AND t.is_active=true ${lock?'FOR UPDATE OF f,m,t':''}`,
    [fleetId,actorId,truckId]);
  if(!r.rows.length)throw httpError(404,'Camión no disponible en esta flota');
  const t=r.rows[0];
  if(available && t.is_available!==true)throw httpError(409,'El camión no está disponible');
  return t;
}
async function activeDelegate(db,n,actorId,{available=false,lock=false}={}) {
  if(!n.fleet_membership_id || Number(n.fleet_admin_user_id)!==Number(actorId))return false;
  const r=await db.query(`SELECT m.id FROM transport_fleet_memberships m
    JOIN transport_fleets f ON f.id=m.fleet_id AND f.is_active=true
    JOIN transporter_trucks t ON t.id=m.truck_id AND t.user_id=m.linked_owner_user_id
    JOIN users a ON a.id=f.admin_user_id AND a.is_active=true
    JOIN users u ON u.id=t.user_id AND u.is_active=true
    WHERE m.id=$1 AND m.truck_id=$2 AND m.linked_owner_user_id=$3
      AND f.admin_user_id=$4 AND m.ended_at IS NULL
      ${available?'AND t.is_active=true AND t.is_available=true':''} ${lock?'FOR UPDATE OF f,m,t':''}`,
    [n.fleet_membership_id,n.truck_id,n.transporter_id,actorId]);
  return r.rows.length>0;
}
async function requestVisible(db,r,userId) {
  const scope=r.visibility_scope||'public';
  if(scope==='public')return true;
  let q,p;
  if(scope==='company_network'){
    q=`SELECT EXISTS(SELECT 1 FROM slaughterhouse_company_transporters sct
      JOIN slaughterhouse_people sp ON sp.id=sct.person_id
      WHERE sct.company_id=$1 AND sct.status='approved' AND sp.user_id=$2 AND sp.is_active=true) AS allowed`;
    p=[r.requester_company_id,userId];
  }else if(scope==='selected'){
    q=`SELECT EXISTS(SELECT 1 FROM transport_request_invites tri
      JOIN slaughterhouse_company_transporters sct ON sct.id=tri.company_transporter_id
      JOIN slaughterhouse_people sp ON sp.id=sct.person_id WHERE tri.request_id=$1
      AND sct.company_id=$2 AND sct.status='approved' AND sp.user_id=$3 AND sp.is_active=true
      AND tri.status IN ('pending','viewed','accepted')) AS allowed`;
    p=[r.id,r.requester_company_id,userId];
  }else return false;
  const result=await db.query(q,p);
  return result.rows[0]?.allowed===true;
}
async function fleetNegotiations(db,actorId,rawFleetId) {
  const id=positiveId(rawFleetId,'fleet_id');
  const f=await db.query('SELECT id FROM transport_fleets WHERE id=$1 AND admin_user_id=$2 AND is_active=true',[id,actorId]);
  if(!f.rows.length)throw httpError(404,'Flota no disponible');
  const r=await db.query(`SELECT n.id,n.status,n.created_at,n.request_id,n.truck_id,n.transporter_id,
    n.fleet_membership_id,n.fleet_admin_user_id,f.name AS fleet_name,
    t.plate,t.brand,t.model,r.origin,r.destination,r.quantity,r.animal_type,r.travel_date,
    (n.status IN (${BUSY_SQL})) AS is_busy
    FROM transport_negotiations n JOIN transport_fleet_memberships m ON m.id=n.fleet_membership_id
    JOIN transport_fleets f ON f.id=m.fleet_id AND f.is_active=true
    JOIN transporter_trucks t ON t.id=n.truck_id AND t.id=m.truck_id AND t.user_id=m.linked_owner_user_id AND t.user_id=n.transporter_id
    JOIN transport_requests r ON r.id=n.request_id
    JOIN users a ON a.id=f.admin_user_id AND a.is_active=true
    WHERE f.id=$1 AND f.admin_user_id=$2 AND n.fleet_admin_user_id=$2 AND m.ended_at IS NULL
    ORDER BY n.id DESC LIMIT 200`,[id,actorId]);
  return r.rows;
}
async function withFleetNames(db,rows) {
  const ids=[...new Set(rows.map(n=>n.fleet_membership_id).filter(Boolean))];
  if(!ids.length)return rows;
  const result=await db.query('SELECT m.id,f.name FROM transport_fleet_memberships m JOIN transport_fleets f ON f.id=m.fleet_id WHERE m.id=ANY($1::integer[])',[ids]);
  const names=new Map(result.rows.map(r=>[r.id,r.name]));
  return rows.map(n=>n.fleet_membership_id?{...n,fleet_name:names.get(n.fleet_membership_id)||null}:n);
}
function delegationError(res,error, fallback) {
  if(error.code==='42703' || error.code==='42P01')return res.status(503).json({error:'Asignaciones de flota aún no habilitadas'});
  if(error.code==='23514' && /PT02:/.test(error.message||''))return res.status(409).json({error:'El camión o la autorización de flota ya no está disponible'});
  return require('./transportTruckService').respondTruckError(res,error,fallback);
}
module.exports={fleetTruck,activeDelegate,requestVisible,fleetNegotiations,delegationError,withFleetNames};

'use strict';
const crypto = require('node:crypto');
const {BUSY_SQL,httpError,positiveId,ownedTruck,transaction,respondTruckError} = require('./transportTruckService');
const TYPES = new Set(['company','cooperative','association','other']);
const FLEET_FIELDS = 'id, name, fleet_type, is_active, created_at, updated_at';
function fleetFields(body) {
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 120)
    throw httpError(400,'Nombre de flota inválido');
  if (!TYPES.has(body.fleet_type)) throw httpError(400,'Tipo de flota inválido');
  return [body.name.trim(),body.fleet_type];
}
function tokenHash(token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{48}$/.test(token))
    throw httpError(400,'Código de invitación inválido');
  return crypto.createHash('sha256').update(token).digest('hex');
}
async function activeFleet(db,id,lock=false) {
  const r = await db.query(`SELECT * FROM transport_fleets WHERE id=$1 AND is_active=true ${lock?'FOR UPDATE':''}`,[id]);
  if (!r.rows.length) throw httpError(404,'Flota no disponible');
  return r.rows[0];
}
async function adminFleet(db,id,userId,lock=false) {
  const r = await db.query(`SELECT * FROM transport_fleets WHERE id=$1 AND admin_user_id=$2 AND is_active=true ${lock?'FOR UPDATE':''}`,[id,userId]);
  if (!r.rows.length) throw httpError(404,'Flota no disponible');
  return r.rows[0];
}
async function linkTruck(db,fleetId,truck,userId,inviteId=null) {
  // Truck row is already locked by ownedTruck. No change to truck owner/availability.
  const prior = await db.query('SELECT * FROM transport_fleet_memberships WHERE truck_id=$1 AND ended_at IS NULL FOR UPDATE',[truck.id]);
  if (prior.rows.length) {
    const current=prior.rows[0];
    if (current.fleet_id===fleetId && current.linked_owner_user_id===userId && inviteId===null) return current;
    throw httpError(409,'El camión ya pertenece a una flota activa');
  }
  const r=await db.query(`INSERT INTO transport_fleet_memberships (fleet_id,truck_id,linked_owner_user_id,joined_by,invitation_id)
    VALUES ($1,$2,$3,$3,$4) RETURNING id, fleet_id, truck_id, joined_at`,[fleetId,truck.id,userId,inviteId]);
  return r.rows[0];
}
function availableInviteSql(lock=false) {
  return `SELECT id,fleet_id,expires_at FROM transport_fleet_invitations WHERE token_hash=$1
    AND used_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp() ${lock?'FOR UPDATE':''}`;
}
async function findInvite(db,hash,lock=false) {
  const r=await db.query(availableInviteSql(lock),[hash]);
  if(!r.rows.length) throw httpError(404,'Invitación vencida, revocada o no disponible');
  return r.rows[0];
}

function createFleetHandlers(pool,{makeToken=()=>crypto.randomBytes(24).toString('hex')}={}) {
  const handle = (fn) => async (req,res) => {
    try {
      const userId=positiveId(req.user?.user_id,'usuario');
      const active=await pool.query('SELECT id FROM users WHERE id=$1 AND is_active=true',[userId]);
      if (!active.rows.length) throw httpError(403,'Cuenta no disponible');
      const result=await fn(userId,req.body||{},req.params||{});
      return res.status(result.status||200).json(result.data);
    } catch(error) {
      if(error.code==='42P01') return res.status(503).json({error:'Administración de flotas aún no habilitada'});
      return respondTruckError(res,error,'Error gestionando flota');
    }
  };
  return {
    create:handle(async(uid,body)=>{
      const [name,type]=fleetFields(body);
      const r=await pool.query(`INSERT INTO transport_fleets (admin_user_id,name,fleet_type)
        VALUES ($1,$2,$3) RETURNING ${FLEET_FIELDS}`,[uid,name,type]);
      return {status:201,data:r.rows[0]};
    }),
    list:handle(async(uid)=>{
      const r=await pool.query(`SELECT f.id,f.name,f.fleet_type,f.is_active,f.created_at,
        (SELECT count(*)::int FROM transport_fleet_memberships m WHERE m.fleet_id=f.id AND m.ended_at IS NULL) AS truck_count
        FROM transport_fleets f WHERE f.admin_user_id=$1 AND f.is_active=true ORDER BY f.id`,[uid]);
      const m=await pool.query(`SELECT f.id AS fleet_id,f.name,f.fleet_type,m.id AS membership_id,m.truck_id,t.plate,m.joined_at
        FROM transport_fleet_memberships m JOIN transport_fleets f ON f.id=m.fleet_id
        JOIN transporter_trucks t ON t.id=m.truck_id
        WHERE m.linked_owner_user_id=$1 AND t.user_id=$1 AND m.ended_at IS NULL AND f.is_active=true
        ORDER BY f.id,m.truck_id`,[uid]);
      return {data:{administered:r.rows,memberships:m.rows}};
    }),
    update:handle(async(uid,body,params)=>{
      const id=positiveId(params.fleet_id,'fleet_id');
      const [name,type]=fleetFields(body);
      const r=await pool.query(`UPDATE transport_fleets SET name=$3,fleet_type=$4,updated_at=now()
        WHERE id=$1 AND admin_user_id=$2 AND is_active=true RETURNING ${FLEET_FIELDS}`,[id,uid,name,type]);
      if(!r.rows.length) throw httpError(404,'Flota no disponible');
      return {data:r.rows[0]};
    }),
    trucks:handle(async(uid,body,params)=>{
      const id=positiveId(params.fleet_id,'fleet_id');
      // Authorization within the same SELECT, so revocation cannot leak a later row.
      const r=await pool.query(`SELECT f.id AS fleet_id, m.id AS membership_id, m.joined_at,
        t.id AS truck_id,t.plate,t.brand,t.model,t.year,t.truck_type,t.capacity_large,
        t.capacity_small,t.has_trailer,t.trailer_capacity,t.is_active,t.is_available,t.is_verified,
        (t.user_id=f.admin_user_id) AS owned_by_admin,
        EXISTS (SELECT 1 FROM transport_negotiations n WHERE n.truck_id=t.id AND n.status IN (${BUSY_SQL})) AS is_busy
        FROM transport_fleets f
        LEFT JOIN transport_fleet_memberships m ON m.fleet_id=f.id AND m.ended_at IS NULL
        LEFT JOIN transporter_trucks t ON t.id=m.truck_id AND t.user_id=m.linked_owner_user_id
        WHERE f.id=$1 AND f.admin_user_id=$2 AND f.is_active=true ORDER BY t.id`,[id,uid]);
      if(!r.rows.length) throw httpError(404,'Flota no disponible');
      return {data:r.rows.filter(t=>t.truck_id!==null).map(t=>({
        ...t,availability_status:!t.is_active?'inactive':t.is_busy?'busy':t.is_available?'available':'unavailable',
        available_for_new_trip:t.is_active===true && t.is_available===true && !t.is_busy
      }))};
    }),
    linkOwn:handle(async(uid,body,params)=>{
      const id=positiveId(params.fleet_id,'fleet_id'),tid=positiveId(body.truck_id);
      const membership=await transaction(pool,async(db)=>{
        await adminFleet(db,id,uid,true);
        const truck=await ownedTruck(db,uid,tid,{lock:true});
        return linkTruck(db,id,truck,uid);
      });
      // Do not return internal IDs (owner, invitation, actor) even on idempotent replay.
      return {data:{id:membership.id,fleet_id:membership.fleet_id,truck_id:membership.truck_id,joined_at:membership.joined_at}};
    }),
    invite:handle(async(uid,body,params)=>{
      const id=positiveId(params.fleet_id,'fleet_id');
      const code=makeToken(),hash=tokenHash(code);
      const invitation=await transaction(pool,async(db)=>{
        await adminFleet(db,id,uid,true);
        const r=await db.query(`INSERT INTO transport_fleet_invitations (fleet_id,created_by,token_hash,expires_at)
          VALUES ($1,$2,$3,now()+interval '7 days') RETURNING id,fleet_id,expires_at`,[id,uid,hash]);
        return r.rows[0];
      });
      return {status:201,data:{...invitation,code}};
    }),
    invitations:handle(async(uid,body,params)=>{
      const id=positiveId(params.fleet_id,'fleet_id');
      const r=await pool.query(`SELECT f.id AS fleet_id,i.id,i.created_at,i.expires_at,
        CASE WHEN i.used_at IS NOT NULL THEN 'accepted' WHEN i.revoked_at IS NOT NULL THEN 'revoked'
          WHEN i.expires_at <= clock_timestamp() THEN 'expired' ELSE 'pending' END AS status
        FROM transport_fleets f LEFT JOIN transport_fleet_invitations i ON i.fleet_id=f.id
        WHERE f.id=$1 AND f.admin_user_id=$2 AND f.is_active=true ORDER BY i.id DESC LIMIT 100`,[id,uid]);
      if(!r.rows.length) throw httpError(404,'Flota no disponible');
      return {data:r.rows.filter(i=>i.id!==null)};
    }),
    previewInvite:handle(async(uid,body)=>{
      const hash=tokenHash(body.code);
      const r=await pool.query(`SELECT f.id AS fleet_id,f.name,f.fleet_type,i.expires_at FROM transport_fleet_invitations i
        JOIN transport_fleets f ON f.id=i.fleet_id AND f.is_active=true
        WHERE i.token_hash=$1 AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()`,[hash]);
      if(!r.rows.length) throw httpError(404,'Invitación vencida, revocada o no disponible');
      return {data:r.rows[0]};
    }),
    acceptInvite:handle(async(uid,body)=>{
      const hash=tokenHash(body.code),tid=positiveId(body.truck_id);
      const membership=await transaction(pool,async(db)=>{
        // Lock order: fleet, invite, truck, membership. Preliminary lookup does not lock.
        const initial=await findInvite(db,hash);
        await activeFleet(db,initial.fleet_id,true);
        const invite=await findInvite(db,hash,true);
        if(invite.fleet_id!==initial.fleet_id) throw httpError(409,'Invitación modificada');
        const truck=await ownedTruck(db,uid,tid,{lock:true});
        const membership=await linkTruck(db,invite.fleet_id,truck,uid,invite.id);
        const consumed=await db.query(`UPDATE transport_fleet_invitations SET used_at=clock_timestamp(),used_by=$2
          WHERE id=$1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at>clock_timestamp() RETURNING id`,[invite.id,uid]);
        if(!consumed.rows.length) throw httpError(409,'Invitación ya no disponible');
        return membership;
      });
      return {status:201,data:membership};
    }),
    revokeInvite:handle(async(uid,body,params)=>{
      const id=positiveId(params.fleet_id,'fleet_id'),iid=positiveId(params.invite_id,'invite_id');
      await transaction(pool,async(db)=>{
        await adminFleet(db,id,uid,true);
        const r=await db.query(`UPDATE transport_fleet_invitations SET revoked_at=clock_timestamp()
          WHERE fleet_id=$1 AND id=$2 AND used_at IS NULL AND revoked_at IS NULL RETURNING id`,[id,iid]);
        if(!r.rows.length) throw httpError(404,'Invitación no disponible');
      });
      return {data:{success:true}};
    }),
    unlink:handle(async(uid,body,params)=>{
      const id=positiveId(params.fleet_id,'fleet_id'),tid=positiveId(params.truck_id);
      await transaction(pool,async(db)=>{
        const fleet=await activeFleet(db,id,true);
        const r=await db.query(`SELECT m.id,t.user_id,m.linked_owner_user_id FROM transport_fleet_memberships m
          JOIN transporter_trucks t ON t.id=m.truck_id WHERE m.fleet_id=$1 AND m.truck_id=$2 AND m.ended_at IS NULL
          FOR UPDATE OF m`,[id,tid]);
        const m=r.rows[0];
        if(!m || (fleet.admin_user_id!==uid && !(m.user_id===uid && m.linked_owner_user_id===uid)))
          throw httpError(404,'Camión no disponible en esta flota');
        await db.query('UPDATE transport_fleet_memberships SET ended_at=clock_timestamp(),ended_by=$2 WHERE id=$1',[m.id,uid]);
      });
      // Leave truck, trip, negotiation, payments and cashboxes intact.
      return {data:{success:true}};
    }),
    archive:handle(async(uid,body,params)=>{
      const id=positiveId(params.fleet_id,'fleet_id');
      await transaction(pool,async(db)=>{
        await adminFleet(db,id,uid,true);
        const r=await db.query('SELECT id FROM transport_fleet_memberships WHERE fleet_id=$1 AND ended_at IS NULL LIMIT 1',[id]);
        if(r.rows.length) throw httpError(409,'Retira los camiones antes de archivar la flota');
        await db.query('UPDATE transport_fleet_invitations SET revoked_at=clock_timestamp() WHERE fleet_id=$1 AND used_at IS NULL AND revoked_at IS NULL',[id]);
        await db.query('UPDATE transport_fleets SET is_active=false,updated_at=now() WHERE id=$1',[id]);
      });
      return {data:{success:true}};
    }),
  };
}
module.exports={createFleetHandlers,tokenHash,fleetFields};

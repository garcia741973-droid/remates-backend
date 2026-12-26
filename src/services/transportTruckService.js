'use strict';

// PT01.01: keep ownership, availability and reservation separate.
const BUSY = Object.freeze(['payment_pending','paid','loading_completed','trip_active','in_trip','delivery_pending']);
const OPEN_OR_BUSY = Object.freeze(['open', ...BUSY]);
const BUSY_SQL = BUSY.map(s => "'" + s + "'").join(',');
const PROPOSAL_SQL = OPEN_OR_BUSY.map(s => "'" + s + "'").join(',');

function httpError(status, message) {
  return Object.assign(new Error(message), { httpStatus: status });
}
function positiveId(value, name = 'truck_id') {
  if (!['number','string'].includes(typeof value) || !/^\d+$/.test(String(value)) ||
      !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > 2147483647) {
    throw httpError(400, name + ' inválido');
  }
  return Number(value);
}
function normalizedPlate(value) {
  if (typeof value !== 'string' || !value.trim() ||
      !/[A-Za-z0-9]/.test(value) || value.trim().length > 20) {
    throw httpError(400, 'Placa inválida');
  }
  return value.trim().toUpperCase();
}

// A caller omitting truck_id is supported only if exactly one active truck exists.
// All mutations use the returned ID, never UPDATE by user_id alone.
async function ownedTruck(db, userId, rawId, { lock = false } = {}) {
  const explicit = rawId !== undefined && rawId !== null;
  const params = [userId];
  if (explicit) params.push(positiveId(rawId));
  const result = await db.query(
    `SELECT * FROM transporter_trucks WHERE user_id = $1 AND is_active = true
      ${explicit ? 'AND id = $2' : ''} ORDER BY id LIMIT 2 ${lock ? 'FOR UPDATE' : ''}`,
    params
  );
  if (result.rows.length === 0) throw httpError(explicit ? 404 : 400, 'No tienes ese camión activo');
  if (result.rows.length > 1) throw httpError(409, 'Selecciona el camión mediante truck_id');
  return result.rows[0];
}
async function busyTrip(db, truckId, exceptId = null) {
  const r = await db.query(
    `SELECT id FROM transport_negotiations WHERE truck_id = $1
      AND status IN (${BUSY_SQL}) AND ($2::integer IS NULL OR id <> $2)
      LIMIT 1`, [truckId, exceptId]
  );
  return r.rows[0] || null;
}
async function transaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    client.release();
  }
}
function respondTruckError(res, error, fallback) {
  if (error.httpStatus) return res.status(error.httpStatus).json({error: error.message});
  if (error.code === '23505') {
    const messages = {
      unique_active_truck_per_user: 'La cuenta ya tiene un camión activo; la migración multivehículo aún no está instalada',
      pt01_unique_active_plate: 'La placa ya está registrada en un camión activo',
      pt01_unique_busy_truck: 'Este camión ya está comprometido en otro viaje',
      pt01_unique_request_truck: 'Este camión ya tiene una propuesta para esta solicitud',
      transport_trip_cashboxes_negotiation_id_key: 'La caja ya existe',
    };
    return res.status(409).json({error: messages[error.constraint] || 'Conflicto con un registro existente'});
  }
  if (error.code === '40P01' || error.code === '40001') {
    return res.status(409).json({error: 'La operación cambió mientras se procesaba. Vuelve a intentarlo.'});
  }
  console.error(fallback, error);
  return res.status(500).json({error: fallback});
}
module.exports = { BUSY, OPEN_OR_BUSY, BUSY_SQL, PROPOSAL_SQL, httpError, positiveId, normalizedPlate, ownedTruck, busyTrip, transaction, respondTruckError };

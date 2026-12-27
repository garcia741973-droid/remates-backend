const { pool } = require('../config/db');

const crypto = require('crypto');

const cloudinary =
  require('../config/cloudinary');

const streamifier =
  require('streamifier');

const admin = require('firebase-admin');

const {
  analyzeTransportPayment,
} = require('../services/transportAiService');

const {
  analyzePaymentProof,
} = require('../services/paymentAiService');

const {
  buildPaymentAudit,
} = require('../services/paymentAuditService');

const {
  sendUserNotification,
  sendAdminNotification,
  sendSlaughterhouseOperatorNotification,
} = require('../services/notificationService');

// PT01.01 — API antigua de un vehículo y API explícita multivehículo.
const {
  BUSY_SQL, PROPOSAL_SQL, httpError, positiveId, normalizedPlate,
  ownedTruck, busyTrip, transaction, respondTruckError,
} = require('../services/transportTruckService');
const {fleetTruck,activeDelegate,requestVisible,fleetNegotiations,delegationError,withFleetNames} = require('../services/transportDelegationService');
const {createDirectedRequest,onlineError}=require('../services/transportOnlineService');

const truckPayload = (body) => [
  normalizedPlate(body.plate), body.brand, body.model, body.year,
  body.truck_type, body.capacity_large, body.capacity_small,
  body.has_trailer, body.trailer_capacity, body.front_photo,
  body.side_photo, body.ownership_doc,
];

async function registerTruckInternal(req, res, multiple) {
  try {
    const userId = req.user.user_id;
    const fields = truckPayload(req.body);
    const truck = await transaction(pool, async (db) => {
      // Serialize first registration for older clients even after the old index is removed.
      const owner = await db.query('SELECT id FROM users WHERE id = $1 AND is_active = true FOR UPDATE', [userId]);
      if (!owner.rows.length) throw httpError(403, 'Cuenta no disponible');
      if (!multiple) {
        const existing = await db.query('SELECT id FROM transporter_trucks WHERE user_id = $1 AND is_active = true LIMIT 1', [userId]);
        if (existing.rows.length) throw httpError(400, 'Ya tienes un camión registrado');
      }
      const r = await db.query(
        `INSERT INTO transporter_trucks
          (user_id,plate,brand,model,year,truck_type,capacity_large,capacity_small,
           has_trailer,trailer_capacity,front_photo,side_photo,ownership_doc)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [userId, ...fields]);
      return r.rows[0];
    });
    return res.json(truck);
  } catch (error) {
    return respondTruckError(res, error, 'Error registrando camión');
  }
}
const registerTruck = (req, res) => registerTruckInternal(req, res, false);
const registerFleetTruck = (req, res) => registerTruckInternal(req, res, true);

const getMyTruck = async (req, res) => {
  try {
    // Preserve object/null response for the published client.
    const r = await pool.query(
      'SELECT * FROM transporter_trucks WHERE user_id = $1 AND is_active = true ORDER BY id LIMIT 1',
      [req.user.user_id]);
    return res.json(r.rows[0] || null);
  } catch (error) {
    return respondTruckError(res, error, 'Error obteniendo camión');
  }
};
const getMyTrucks = async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT t.*, EXISTS (
          SELECT 1 FROM transport_negotiations n
          WHERE n.truck_id = t.id AND n.status IN (${BUSY_SQL})
        ) AS is_busy
        FROM transporter_trucks t WHERE t.user_id = $1 AND t.is_active = true ORDER BY t.id`,
      [req.user.user_id]);
    return res.json(r.rows);
  } catch (error) {
    return respondTruckError(res, error, 'Error obteniendo camiones');
  }
};

const toggleTruckAvailability = async (req, res) => {
  try {
    const userId = req.user.user_id;
    const {is_available, truck_id} = req.body;
    if (typeof is_available !== 'boolean') throw httpError(400, 'is_available debe ser booleano');
    const result = await transaction(pool, async (db) => {
      const truck = await ownedTruck(db, userId, truck_id, {lock:true});
      if (is_available && await busyTrip(db, truck.id)) {
        throw httpError(409, 'No puedes activar este camión mientras tiene un viaje en curso');
      }
      const r = await db.query(
        'UPDATE transporter_trucks SET is_available = $1 WHERE id = $2 AND user_id = $3 AND is_active = true RETURNING *',
        [is_available, truck.id, userId]);
      return r.rows[0];
    });
    return res.json(result);
  } catch (error) {
    return respondTruckError(res, error, 'Error actualizando disponibilidad');
  }
};

const updateMyTruck = async (req, res) => {
  try {
    const userId = req.user.user_id;
    const fields = truckPayload(req.body);
    const result = await transaction(pool, async (db) => {
      const truck = await ownedTruck(db, userId, req.body.truck_id, {lock:true});
      // Do not change identity or capacity during an already confirmed journey.
      if (await busyTrip(db, truck.id)) throw httpError(409, 'No puedes editar este camión mientras tiene un viaje en curso');
      const r = await db.query(
        `UPDATE transporter_trucks SET plate=$1,brand=$2,model=$3,year=$4,truck_type=$5,
          capacity_large=$6,capacity_small=$7,has_trailer=$8,trailer_capacity=$9,
          front_photo=COALESCE($10,front_photo),side_photo=COALESCE($11,side_photo),
          ownership_doc=COALESCE($12,ownership_doc)
          WHERE user_id=$13 AND id=$14 AND is_active=true RETURNING *`,
        [...fields, userId, truck.id]);
      return r.rows[0];
    });
    return res.json(result);
  } catch (error) {
    return respondTruckError(res, error, 'Error actualizando camión');
  }
};

const createTripCashbox = async (req, res) => {
  try {
    const transporterId = req.user.user_id;
    const {negotiation_id, trip_total, advance_received} = req.body;
    const id = positiveId(negotiation_id, 'negotiation_id');
    const cashbox = await transaction(pool, async (db) => {
      const negotiation = await db.query(
        'SELECT id FROM transport_negotiations WHERE id = $1 AND transporter_id = $2 FOR UPDATE',
        [id,transporterId]);
      if (!negotiation.rows.length) throw httpError(404, 'Negociación no encontrada');
      const existing = await db.query('SELECT id FROM transport_trip_cashboxes WHERE negotiation_id = $1', [id]);
      if (existing.rows.length) throw httpError(400, 'La caja ya existe');
      const result = await db.query(
        `INSERT INTO transport_trip_cashboxes (negotiation_id,transporter_id,trip_total,advance_received)
        VALUES ($1,$2,$3,$4) RETURNING *`, [id,transporterId,trip_total || 0,advance_received || 0]);
      if (Number(advance_received) > 0) {
        await db.query(
          `INSERT INTO transport_trip_cashbox_items (cashbox_id,type,category,amount,notes)
          VALUES ($1,$2,$3,$4,$5)`, [result.rows[0].id,'income','advance',advance_received,'Adelanto inicial']);
      }
      return result.rows[0];
    });
    return res.json(cashbox);
  } catch (error) {
    return respondTruckError(res, error, 'Error creando caja');
  }
};

const addTripCashboxItem = async (req, res) => {
  try {
    const {cashbox_id,type,category,amount,notes} = req.body;
    const item = await transaction(pool, async (db) => {
      const box = await db.query(
        'SELECT * FROM transport_trip_cashboxes WHERE id = $1 AND transporter_id = $2 FOR UPDATE',
        [positiveId(cashbox_id,'cashbox_id'),req.user.user_id]);
      if (!box.rows.length) throw httpError(404, 'Caja no encontrada');
      if (box.rows[0].is_closed) throw httpError(400, 'Caja cerrada');
      const result = await db.query(
        `INSERT INTO transport_trip_cashbox_items (cashbox_id,type,category,amount,notes)
          VALUES ($1,$2,$3,$4,$5) RETURNING *`, [cashbox_id,type,category,amount,notes || null]);
      return result.rows[0];
    });
    return res.json(item);
  } catch (error) {
    return respondTruckError(res, error, 'Error agregando movimiento');
  }
};

const getTripCashbox =
  async (req, res) => {
    try {
      const { negotiation_id } =
        req.params;

      const cashbox =
        await pool.query(
          `
          SELECT *
          FROM transport_trip_cashboxes
          WHERE negotiation_id = $1 AND transporter_id = $2
          LIMIT 1
          `,
          [negotiation_id, req.user.user_id]
        );

      if (
        cashbox.rows.length === 0
      ) {
        return res.json(null);
      }

      const items =
        await pool.query(
          `
          SELECT *
          FROM transport_trip_cashbox_items
          WHERE cashbox_id = $1
          ORDER BY created_at DESC
          `,
          [cashbox.rows[0].id]
        );

      const totals =
        await pool.query(
          `
          SELECT
            COALESCE(SUM(
              CASE
                WHEN type='income'
                THEN amount
              END
            ),0) AS total_income,

            COALESCE(SUM(
              CASE
                WHEN type='expense'
                THEN amount
              END
            ),0) AS total_expenses
          FROM transport_trip_cashbox_items
          WHERE cashbox_id = $1
          `,
          [cashbox.rows[0].id]
        );

      res.json({
        cashbox:
          cashbox.rows[0],
        items:
          items.rows,
        total_income:
          totals.rows[0]
              .total_income,
        total_expenses:
          totals.rows[0]
              .total_expenses,
        result:
          Number(
            totals.rows[0]
                .total_income,
          ) -
          Number(
            totals.rows[0]
                .total_expenses,
          ),
      });

    } catch (error) {
      console.error(error);

      res.status(500).json({
        error:
          'Error obteniendo caja',
      });
    }
  };

const getMyTripCashboxes =
  async (req, res) => {
    try {
      const userId = req.user.user_id;

      console.log('');
      console.log('============================');
      console.log('MY CASHBOXES');
      console.log('USER:', userId);
      console.log('============================');

      const result =
        await pool.query(
          `
          SELECT
            tc.*,
            tr.origin,
            tr.destination,

            COALESCE((
              SELECT SUM(amount)
              FROM transport_trip_cashbox_items
              WHERE cashbox_id = tc.id
              AND type = 'income'
            ),0) AS total_income,

            COALESCE((
              SELECT SUM(amount)
              FROM transport_trip_cashbox_items
              WHERE cashbox_id = tc.id
              AND type = 'expense'
            ),0) AS total_expenses,

            (
              COALESCE((
                SELECT SUM(amount)
                FROM transport_trip_cashbox_items
                WHERE cashbox_id = tc.id
                  AND type = 'income'
              ),0)
              -
              COALESCE((
                SELECT SUM(amount)
                FROM transport_trip_cashbox_items
                WHERE cashbox_id = tc.id
                  AND type = 'expense'
              ),0)
            ) AS result

          FROM transport_trip_cashboxes tc
          JOIN transport_negotiations tn
            ON tn.id = tc.negotiation_id
          JOIN transport_requests tr
            ON tr.id = tn.request_id

          WHERE tc.transporter_id = $1
          ORDER BY
            tc.is_closed ASC,
            tc.id DESC
          `,
          [userId]
        );

        console.log('Encontradas:', result.rows.length);

        result.rows.forEach(c => {
            console.log(
                c.id,
                c.negotiation_id,
                c.is_closed,
                c.transporter_id
            );
        });

        console.log('============================');

      res.json(result.rows);

    } catch (error) {
      console.error(error);

      res.status(500).json({
        error:
          'Error obteniendo cajas',
      });
    }
  };

const getMyTruckReviews =
  async (req, res) => {
    try {
      const userId = req.user.user_id;

      const result =
        await pool.query(
          `
          SELECT *
          FROM transport_reviews
          WHERE transporter_id = $1
          ORDER BY id DESC
          `,
          [userId]
        );

      const avg =
        await pool.query(
          `
          SELECT
            COALESCE(
              ROUND(AVG(rating),1),
              0
            ) AS avg_rating
          FROM transport_reviews
          WHERE transporter_id = $1
          `,
          [userId]
        );

      res.json({
        avg_rating:
          avg.rows[0].avg_rating,
        reviews:
          result.rows,
      });

    } catch (error) {
      console.error(error);

      res.status(500).json({
        error:
          'Error obteniendo calificaciones',
      });
    }
  };

const closeTripCashbox = async (req,res) => {
  try {
    const result = await pool.query(
      `UPDATE transport_trip_cashboxes SET is_closed = true, closed_at = NOW()
        WHERE id = $1 AND transporter_id = $2 AND is_closed = false RETURNING *`,
      [positiveId(req.body.cashbox_id,'cashbox_id'), req.user.user_id]);
    if (!result.rows.length) throw httpError(409, 'Caja no disponible o ya cerrada');
    return res.json(result.rows[0]);
  } catch (error) {
    return respondTruckError(res,error,'Error cerrando caja');
  }
};

const createGuide = async (req, res) => {
  try {
    const userId = req.user.user_id;

    const {
      negotiation_id,
      origin,
      destination,
      driver_name,
      driver_ci,

      male_0_12,
      female_0_12,

      male_13_24,
      female_13_24,

      male_25_36,
      female_25_36,

      male_36_plus,
      female_36_plus,

      guide_image_url,
    } = req.body;

    const negotiationId = positiveId(negotiation_id, 'negotiation_id');
    const truckRes = await pool.query(
      `SELECT t.* FROM transport_negotiations n JOIN transporter_trucks t ON t.id = n.truck_id
        WHERE n.id = $1 AND n.transporter_id = $2 AND t.user_id = $2 AND t.is_active = true`,
      [negotiationId, userId]);
    if (!truckRes.rows.length) throw httpError(404, 'Negociación o camión no disponible');
    const truck = truckRes.rows[0];
    if (req.body.truck_id != null && positiveId(req.body.truck_id) !== truck.id) {
      throw httpError(409, 'El camión no corresponde a la negociación');
    }

    const shareToken =
    crypto.randomBytes(8)
        .toString('hex');

    const result = await pool.query(
      `
      INSERT INTO transport_guides (
        truck_id,
        user_id,
        origin,
        destination,
        driver_name,
        driver_ci,
        plate,

        male_0_12,
        female_0_12,

        male_13_24,
        female_13_24,

        male_25_36,
        female_25_36,

        male_36_plus,
        female_36_plus,

        guide_image_url,
        share_token,
        negotiation_id
      )
      VALUES (
        $1,$2,$3,$4,$5,$6,$7,
        $8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18
      )
      RETURNING *
      `,
      [
        truck.id,
        userId,
        origin,
        destination,
        driver_name,
        driver_ci,
        truck.plate,

        male_0_12,
        female_0_12,

        male_13_24,
        female_13_24,

        male_25_36,
        female_25_36,

        male_36_plus,
        female_36_plus,

        guide_image_url,
        shareToken,
        negotiation_id,
      ]
    );

    const guideMessage =
`📄 Manifiesto de transporte generado.

🚛 Placa: ${truck.plate}

👤 Conductor: ${driver_name}

🪪 CI: ${driver_ci}

📍 Origen: ${origin}

📍 Destino: ${destination}

🐂 MACHOS

0-12: ${male_0_12}

13-24: ${male_13_24}

25-36: ${male_25_36}

+36: ${male_36_plus}

🐄 HEMBRAS

0-12: ${female_0_12}

13-24: ${female_13_24}

25-36: ${female_25_36}

+36: ${female_36_plus}

CON ESTOS DATOS PUEDE GENERAR LA GUIA

PUEDE ADJUNTAR EN ESTE CHAT ARRIBA

CON EL BOTON 📄 SERA ENVIADO AL CAMIONERO

CUANDO ESTE TENGA SEÑAL

🔗 Ver manifiesto:

${process.env.APP_URL}/transport/shared-guide/${shareToken}`;

    // ===================================================
    // CHAT SQL: historial visible en web
    // ===================================================

    try {

      await pool.query(
        `
        INSERT INTO transport_negotiation_messages (
          negotiation_id,
          sender_id,
          message,
          photo_url
        )
        VALUES ($1,$2,$3,NULL)
        `,
        [
          negotiation_id,
          userId,
          guideMessage,
        ]
      );

    } catch (chatSqlError) {

      console.error(
        'CREATE GUIDE SQL CHAT ERROR:',
        chatSqlError
      );

    }

    // ===================================================
    // FIRESTORE: chat móvil en tiempo real
    // ===================================================

    await admin
      .firestore()
      .collection('transport_negotiations')
      .doc(negotiation_id.toString())
      .collection('messages')
      .add({
        sender_id: userId,
        system: true,
        message: guideMessage,
        guide_url:
          `${process.env.APP_URL}/transport/shared-guide/${shareToken}`,
        created_at:
          admin.firestore.FieldValue.serverTimestamp(),
      });
      
    // =====================================================
    // 🔔 FRIGOSI WEB — NOTIFICAR MANIFIESTO EN EL CHAT
    // =====================================================
    // El manifiesto ya fue registrado en SQL y Firestore.
    // Notificamos usando el mismo mecanismo del chat normal.
    //
    // No debe fallar la creación del manifiesto si el
    // servicio de notificaciones presenta un problema.
    // =====================================================

    try {
      if (negotiation_id) {
        const notificationContext = await pool.query(
          `
          SELECT
            tr.id AS request_id,
            tr.requester_company_id
          FROM transport_negotiations tn
          JOIN transport_requests tr
            ON tr.id = tn.request_id
          WHERE tn.id = $1
            AND tn.transporter_id = $2
          LIMIT 1
          `,
          [
            negotiation_id,
            userId,
          ]
        );

        if (notificationContext.rows.length > 0) {
          const notificationData =
            notificationContext.rows[0];

          if (notificationData.requester_company_id) {
            await sendSlaughterhouseOperatorNotification({
              companyId:
                Number(notificationData.requester_company_id),

              permissionCode:
                'transport.negotiate',

              title:
                '📄 Nuevo manifiesto de transporte',

              body:
                `El camionero generó un manifiesto. Revisa el chat de la negociación ${negotiation_id}.`,

              data: {
                type:
                  'transport_negotiation',

                negotiation_id:
                  Number(negotiation_id),

                request_id:
                  Number(notificationData.request_id),

                source:
                  'transport_chat',

                guide_id:
                  result.rows[0].id,
              },

              eventKey:
                `slaughterhouse_transport_manifest:${negotiation_id}:${result.rows[0].id}`,
            });
          }
        }
      }
    } catch (notificationError) {
      console.error(
        'CREATE GUIDE WEB NOTIFICATION ERROR:',
        notificationError
      );
    }

    res.json(result.rows[0]);

  } catch (error) {
    return respondTruckError(res, error, 'Error creando guía');
  }
};

const getMyGuides = async (req, res) => {
  try {
    const userId = req.user.user_id;

    const result = await pool.query(
      `
      SELECT *
      FROM transport_guides
      WHERE user_id = $1
      ORDER BY id DESC
      `,
      [userId]
    );

    res.json(result.rows);

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: 'Error obteniendo manifiestos',
    });
  }
};

const getSharedGuide = async (req, res) => {
  try {
    const { token } = req.params;

    const result = await pool.query(
      `
      SELECT *
      FROM transport_guides
      WHERE share_token = $1
      LIMIT 1
      `,
      [token]
    );

    if (result.rows.length === 0) {
      return res
        .status(404)
        .send(
          '<h1>Manifiesto no encontrado</h1>'
        );
    }

    const g = result.rows[0];

    const statusMap = {
    draft: 'Pendiente',
    guide_uploaded: 'Guía cargada',
    trip_active: 'En viaje',
    delivered: 'Entregado',
    };

    const statusText =
    statusMap[g.status] || 'Pendiente';

    res.send(`
      <html>
      <head>
        <title>Manifiesto de Carga</title>
        <style>
          body {
            font-family: Arial, sans-serif;
            background: #111;
            color: #fff;
            padding: 30px;
          }

          .box {
            max-width: 700px;
            margin: auto;
            background: #1b1b1b;
            padding: 25px;
            border-radius: 12px;
            border: 1px solid #2d7d46;
          }

          h1 {
            color: #d4af37;
          }

          h2 {
            color: #2d7d46;
            margin-top: 25px;
          }

          .line {
            margin-bottom: 10px;
          }

          .status {
            padding: 8px 12px;
            background: #2d7d46;
            display: inline-block;
            border-radius: 8px;
            margin-top: 15px;
          }
        </style>
      </head>

      <body>
        <div class="box">
          <h1>Manifiesto de Carga #${g.id}</h1>

          <div class="line"><b>Placa:</b> ${g.plate}</div>
          <div class="line"><b>Conductor:</b> ${g.driver_name}</div>
          <div class="line"><b>CI:</b> ${g.driver_ci}</div>

          <div class="line"><b>Origen:</b> ${g.origin}</div>
          <div class="line"><b>Destino:</b> ${g.destination}</div>

          <h2>Machos</h2>
          <div class="line">0-12 meses: ${g.male_0_12}</div>
          <div class="line">13-24 meses: ${g.male_13_24}</div>
          <div class="line">25-36 meses: ${g.male_25_36}</div>
          <div class="line">+36 meses: ${g.male_36_plus}</div>

          <h2>Hembras</h2>
          <div class="line">0-12 meses: ${g.female_0_12}</div>
          <div class="line">13-24 meses: ${g.female_13_24}</div>
          <div class="line">25-36 meses: ${g.female_25_36}</div>
          <div class="line">+36 meses: ${g.female_36_plus}</div>

          <div class="status">
            Estado: ${statusText}
          </div>

          <div style="margin-top:20px;">
            Fecha: ${new Date(
            g.created_at
            ).toLocaleDateString()}
          </div>
        </div>
      </body>
      </html>
    `);

  } catch (error) {
    console.error(error);

    res
      .status(500)
      .send(
        '<h1>Error cargando manifiesto</h1>'
      );
  }
};

const createPublicTracking = async (req, res) => {

  try {

    const {
      negotiation_id,
    } = req.params;

    const {
      driver_name,
    } = req.body;


    const userId =
      req.user.user_id;


    const authCompanyId =
      req.user.company_id || null;


    // =====================================================
    // 🔐 VALIDAR ACCESO
    // =====================================================

    const access =
      await getTransportNegotiationAccess(
        negotiation_id,
        userId,
        authCompanyId
      );


    if (
      !access.exists
    ) {

      return res.status(404).json({

        error:
          'Negociación no encontrada',
      });
    }


    if (
      !access.allowed
    ) {

      return res.status(403).json({

        error:
          'No autorizado',
      });
    }


    // =====================================================
    // 🔗 SI YA EXISTE UNO ACTIVO, DEVOLVERLO
    // =====================================================

    const existing =
      await pool.query(
        `
        SELECT *
        FROM transport_public_tracking
        WHERE negotiation_id = $1
          AND active = true
        LIMIT 1
        `,
        [
          negotiation_id,
        ]
      );


    if (
      existing.rows.length > 0
    ) {

      return res.json(
        existing.rows[0]
      );
    }


    // =====================================================
    // 🔑 CREAR NUEVO ENLACE
    // =====================================================

    const token =
      crypto
        .randomBytes(16)
        .toString('hex');


    const result =
      await pool.query(
        `
        INSERT INTO transport_public_tracking (
          negotiation_id,
          token,
          driver_name
        )
        VALUES ($1,$2,$3)
        RETURNING *
        `,
        [
          negotiation_id,
          token,
          driver_name,
        ]
      );


    res.json(
      result.rows[0]
    );


  } catch (error) {

    console.error(
      'CREATE PUBLIC TRACKING ERROR:',
      error
    );


    res.status(500).json({

      error:
        'Error creando tracking público',
    });
  }
};

const getPublicTracking = async (req, res) => {
  try {
    const { token } = req.params;

    const trackingRes = await pool.query(
      `
      SELECT
        tpt.token,
        tn.id AS negotiation_id,
        tn.status,

        NULL AS plate,
        tpt.driver_name,
        tr.origin,
        tr.destination,

        ttt.latitude,
        ttt.longitude,
        ttt.speed,
        ttt.tracked_at

      FROM transport_public_tracking tpt

      INNER JOIN transport_negotiations tn
        ON tn.id = tpt.negotiation_id

      LEFT JOIN transport_requests tr
        ON tr.id = tn.request_id

      LEFT JOIN LATERAL (
        SELECT *
        FROM transport_trip_tracking
        WHERE negotiation_id = tn.id
        ORDER BY tracked_at DESC
        LIMIT 1
      ) ttt ON true

      WHERE tpt.token = $1
      AND tpt.active = true
      LIMIT 1
      `,
      [token]
    );

    if (trackingRes.rows.length === 0) {
      return res.status(404).json({
        error: 'Tracking no encontrado',
      });
    }

    res.json(trackingRes.rows[0]);

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error:
        'Error obteniendo tracking público',
    });
  }
};

const disablePublicTracking = async (req, res) => {

  try {

    const userId =
      req.user.user_id;


    const {
      negotiation_id,
    } = req.body;


    const authCompanyId =
      req.user.company_id || null;


    // =====================================================
    // 🔐 VALIDAR ACCESO
    // =====================================================

    const access =
      await getTransportNegotiationAccess(
        negotiation_id,
        userId,
        authCompanyId
      );


    if (
      !access.exists
    ) {

      return res.status(404).json({

        error:
          'Negociación no encontrada',
      });
    }


    if (
      !access.allowed
    ) {

      return res.status(403).json({

        error:
          'No autorizado',
      });
    }


    // =====================================================
    // 🔒 DESACTIVAR ENLACE
    // =====================================================

    await pool.query(
      `
      UPDATE transport_public_tracking
      SET active = false
      WHERE negotiation_id = $1
      `,
      [
        negotiation_id,
      ]
    );


    res.json({

      success: true,
    });


  } catch (error) {

    console.error(
      'DISABLE PUBLIC TRACKING ERROR:',
      error
    );


    res.status(500).json({

      error:
        'Error desactivando tracking',
    });
  }
};

const createTransportRequest = async (req, res) => {
  try {

    const userId =
      req.user.user_id;

    const authCompanyId =
      req.user.company_id || null;


    // =====================================================
    // 🏭 IDENTIFICAR SI LA SOLICITUD
    // SE ESTÁ CREANDO DESDE UN FRIGORÍFICO
    //
    // IMPORTANTE:
    // - NO confiamos en company_id enviado por Flutter.
    // - Usamos la empresa autenticada en el token.
    // - Verificamos además que el usuario realmente
    //   pertenezca a esa empresa.
    // =====================================================

    let requesterCompanyId = null;


    if (authCompanyId) {

      const companyResult =
        await pool.query(
          `
          SELECT
            c.id,
            c.company_type

          FROM user_companies uc

          JOIN companies c
            ON c.id = uc.company_id

          WHERE
            uc.user_id = $1

            AND uc.company_id = $2

            AND uc.company_status = 'approved'

            AND c.company_type = 'slaughterhouse'

            AND c.is_active = true

          LIMIT 1
          `,
          [
            userId,
            authCompanyId,
          ]
        );


      if (
        companyResult.rows.length > 0
      ) {

        requesterCompanyId =
          companyResult.rows[0].id;
      }
    }


    console.log(
      '🏭 TRANSPORT REQUEST COMPANY 👉',
      requesterCompanyId,
    );


    const {
      origin,
      destination,
      quantity,
      animal_type,
      travel_date,
      notes,
      contact_phone,

      /// ORIGEN
      approx_pickup_source,
      approx_pickup_saved_location_id,
      approx_pickup_lat,
      approx_pickup_lng,
      approx_pickup_notes,

      /// DESTINO
      approx_dropoff_source,
      approx_dropoff_saved_location_id,
      approx_dropoff_lat,
      approx_dropoff_lng,
      approx_dropoff_notes,
    } = req.body;


    if(req.body.target_truck_id != null || req.body.target_request_key != null) {
      if(requesterCompanyId) throw httpError(400,'Las solicitudes corporativas se gestionan desde su flujo actual');
      const directed=await createDirectedRequest(pool,positiveId(userId,'usuario'),req.body);
      if(directed.created) {
        for(const recipient of directed.recipients){
          try {
            await sendUserNotification({userId:recipient,title:'Solicitud para tu camión',
              body:'Un cliente seleccionó tu camión en el mapa.',
              data:{type:'new_transport_request',request_id:directed.request.id,truck_id:directed.request.target_truck_id,directed:true}});
          } catch(notificationError) { console.error('DIRECTED REQUEST NOTIFICATION ERROR',notificationError); }
        }
      }
      return res.json(directed.request);
    }

    const result =
      await pool.query(
        `
        INSERT INTO transport_requests (

          user_id,

          requester_company_id,

          origin,
          destination,
          quantity,
          animal_type,
          travel_date,
          notes,
          contact_phone,

          approx_pickup_source,
          approx_pickup_saved_location_id,
          approx_pickup_lat,
          approx_pickup_lng,
          approx_pickup_notes,

          approx_dropoff_source,
          approx_dropoff_saved_location_id,
          approx_dropoff_lat,
          approx_dropoff_lng,
          approx_dropoff_notes

        )

        VALUES (

          $1,$2,

          $3,$4,$5,$6,$7,$8,$9,

          $10,$11,$12,$13,$14,

          $15,$16,$17,$18,$19

        )

        RETURNING *
        `,
        [

          userId,

          requesterCompanyId,

          origin,
          destination,
          quantity,
          animal_type,
          travel_date,
          notes,
          contact_phone || null,

          /// ORIGEN
          approx_pickup_source || null,
          approx_pickup_saved_location_id || null,
          approx_pickup_lat || null,
          approx_pickup_lng || null,
          approx_pickup_notes || null,

          /// DESTINO
          approx_dropoff_source || null,
          approx_dropoff_saved_location_id || null,
          approx_dropoff_lat || null,
          approx_dropoff_lng || null,
          approx_dropoff_notes || null,
        ]
      );


    const request =
      result.rows[0];


    const availableTrucks =
      await pool.query(
        `
        SELECT DISTINCT t.user_id
        FROM transporter_trucks t
        WHERE t.is_available = true
          AND t.is_active = true
          AND NOT EXISTS (SELECT 1 FROM transport_negotiations n WHERE n.truck_id = t.id AND n.status IN (${BUSY_SQL}))
        `
      );


    for (
      const truck
      of availableTrucks.rows
    ) {

      await sendUserNotification({

        userId:
          truck.user_id,

        title:
          'Nueva carga disponible',

        body:
          'Hay una nueva solicitud de transporte disponible.',

        data: {

          type:
            'new_transport_request',

          request_id:
            request.id,
        },
      });
    }


    res.json(request);


  } catch (error) {

    console.error(
      'CREATE TRANSPORT REQUEST ERROR:',
      error,
    );


    return onlineError(res,error,'Error creando solicitud');
  }
};

function calculateDistanceKm(
  lat1,
  lon1,
  lat2,
  lon2
) {

  const toRad = (value) =>
    value * Math.PI / 180;

  const R = 6371;

  const dLat =
    toRad(lat2 - lat1);

  const dLon =
    toRad(lon2 - lon1);

  const a =
      Math.sin(dLat / 2) *
      Math.sin(dLat / 2) +

      Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *

      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);

  const c =
      2 *
      Math.atan2(
        Math.sqrt(a),
        Math.sqrt(1 - a),
      );

  return R * c;

}

const getOpenTransportRequests = async (req, res) => {
  try {
    const actorId = positiveId(req.user.user_id, "usuario");

    const { lat, lng, radius, truck_id, fleet_id } = req.query;
    const selectedTruck = fleet_id != null
      ? await fleetTruck(pool,actorId,fleet_id,truck_id,{available:true})
      : truck_id == null ? null : await ownedTruck(pool,actorId,truck_id);
    const userId = selectedTruck?.user_id ?? actorId;
    const requiredUsers = [...new Set([Number(userId),actorId])];

    const currentLat =
      lat ? parseFloat(lat) : null;

    const currentLng =
      lng ? parseFloat(lng) : null;

    const radiusKm =
      radius ? parseFloat(radius) : null;

    const result = await pool.query(
      `
      SELECT
        tr.*,
        pickup.name AS approx_pickup_location_name,
        dropoff.name AS approx_dropoff_location_name
      FROM transport_requests tr
      LEFT JOIN transport_saved_locations pickup
        ON tr.approx_pickup_saved_location_id = pickup.id
      LEFT JOIN transport_saved_locations dropoff
        ON tr.approx_dropoff_saved_location_id = dropoff.id
      WHERE tr.status = 'open'

      AND tr.user_id != $1 AND tr.user_id != $4

      -- =====================================================
      -- VISIBILIDAD DE SOLICITUD
      -- =====================================================

      AND (
        -- Solicitudes públicas:
        -- visibles para cualquier transportista.
        COALESCE(
          tr.visibility_scope,
          'public'
        ) = 'public'

        OR
        (
          tr.visibility_scope='truck_targeted'
          AND EXISTS (
            SELECT 1 FROM transporter_trucks target
            WHERE target.id=(to_jsonb(tr)->>'target_truck_id')::integer
              AND target.user_id=$1 AND target.is_active=true
              AND ($2::integer IS NULL OR target.id=$2)
          )
        )

        OR

        (
          -- Red privada:
          -- solo transportistas aprobados
          -- de la empresa solicitante.
          tr.visibility_scope =
            'company_network'

          AND tr.requester_company_id
            IS NOT NULL

          AND EXISTS (
            SELECT 1
            FROM slaughterhouse_company_transporters sct

            JOIN slaughterhouse_people sp
              ON sp.id =
                sct.person_id

            WHERE
              sct.company_id =
                tr.requester_company_id

              AND sct.status =
                'approved'

              AND sp.user_id = ANY($3::integer[])

              AND sp.is_active =
                true
            HAVING count(DISTINCT sp.user_id) = cardinality($3::integer[])
          )
        )

        OR

        (
          -- Selección específica:
          -- solo transportistas invitados.
          tr.visibility_scope =
            'selected'

          AND EXISTS (
            SELECT 1
            FROM transport_request_invites tri

            JOIN slaughterhouse_company_transporters sct
              ON sct.id =
                tri.company_transporter_id

            JOIN slaughterhouse_people sp
              ON sp.id =
                sct.person_id

            WHERE
              tri.request_id =
                tr.id

              AND sct.company_id =
                tr.requester_company_id

              AND sct.status =
                'approved'

              AND sp.user_id = ANY($3::integer[])

              AND sp.is_active =
                true

              AND tri.status IN (
                'pending',
                'viewed',
                'accepted'
              )
            HAVING count(DISTINCT sp.user_id) = cardinality($3::integer[])
          )
        )
      )

      AND tr.id NOT IN (
          SELECT request_id
          FROM transport_request_rejections
          WHERE transporter_id = $1
        )
        AND tr.id NOT IN (
          SELECT request_id
          FROM transport_negotiations
          WHERE transporter_id = $1
          AND ($2::integer IS NULL OR truck_id = $2)
          AND status IN (
            'open',
            'payment_pending',
            'paid',
            'loading_completed',
            'trip_active',
            'in_trip',
            'delivery_pending'
          )
        )
      ORDER BY tr.id DESC
      `,
      [userId, selectedTruck?.id ?? null, requiredUsers, actorId]
    );

    let requests = result.rows.map(({target_request_key,...r})=>({...r,contact_phone:null}));

    // Sin filtro: comportamiento actual.
    if (
      currentLat == null ||
      currentLng == null ||
      radiusKm == null
    ) {
      return res.json(requests);
    }

    // Con filtro.
    requests = requests
      .map((request) => {

        // No tiene coordenadas:
        // siempre mostrar.
        if (
          request.approx_pickup_lat == null ||
          request.approx_pickup_lng == null
        ) {

          request.distance_km = null;

          return request;

        }

        const distanceKm =
          calculateDistanceKm(
            currentLat,
            currentLng,
            parseFloat(request.approx_pickup_lat),
            parseFloat(request.approx_pickup_lng),
          );

        request.distance_km = Number(
          distanceKm.toFixed(1),
        );

        return request;

      })
      .filter((request) => {

        // Sin coordenadas:
        // siempre aparece.
        if (request.distance_km == null) {
          return true;
        }

        return request.distance_km <= radiusKm;

      });

    return res.json(requests);

  } catch (error) {
    return delegationError(res, error, 'Error obteniendo solicitudes');
  }
};

const createTransportNegotiation = async (req, res) => {
  try {
    const actorId = positiveId(req.user.user_id,'usuario');
    const request_id = positiveId(req.body.request_id,'request_id');
    const delegated = req.body.fleet_id != null;
    const outcome = await transaction(pool, async (db) => {
      const fresh = await db.query(
        "SELECT * FROM transport_requests WHERE id = $1 AND status = 'open' FOR UPDATE",
        [request_id]);
      if (!fresh.rows.length) throw httpError(404, 'Solicitud no encontrada o cerrada');
      const request = fresh.rows[0];
      // For an associated truck its actual owner remains the contractual transporter.
      const truck = delegated
        ? await fleetTruck(db,actorId,req.body.fleet_id,req.body.truck_id,{lock:true,available:true})
        : await ownedTruck(db,actorId,req.body.truck_id,{lock:true});
      const transporterId=Number(truck.user_id ?? actorId);
      if (Number(request.user_id)===transporterId || Number(request.user_id)===actorId)
        throw httpError(400,'No puedes negociar tu propia solicitud');
      if(request.visibility_scope==='truck_targeted') {
        if(Number(request.target_truck_id)!==Number(truck.id))
          throw httpError(403,'Solicitud dirigida a otro camión');
      } else if (!(await requestVisible(db,request,transporterId)) ||
          (delegated && actorId!==transporterId && !(await requestVisible(db,request,actorId))))
        throw httpError(403,'Solicitud de transporte no disponible para este usuario');
      const existing = await db.query(
        `SELECT * FROM transport_negotiations WHERE request_id = $1 AND truck_id = $2
          AND transporter_id = $3 AND status IN (${PROPOSAL_SQL}) LIMIT 1`,
        [request_id,truck.id,transporterId]);
      if(existing.rows.length) {
        const n=existing.rows[0];
        if(delegated && (n.fleet_membership_id!==truck.fleet_membership_id || n.fleet_admin_user_id!==actorId))
          throw httpError(409,'El camión ya tiene una propuesta independiente o de otra flota');
        return {negotiation:n,request,created:false};
      }
      if(await busyTrip(db,truck.id))throw httpError(409,'Este camión ya tiene un viaje activo');
      const inserted = delegated
        ? await db.query(`INSERT INTO transport_negotiations
            (request_id,truck_id,requester_id,transporter_id,fleet_membership_id,fleet_admin_user_id)
            VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
            [request_id,truck.id,request.user_id,transporterId,truck.fleet_membership_id,actorId])
        : await db.query(`INSERT INTO transport_negotiations (request_id,truck_id,requester_id,transporter_id)
            VALUES ($1,$2,$3,$4) RETURNING *`,[request_id,truck.id,request.user_id,transporterId]);
      return {negotiation:inserted.rows[0],request,created:true};
    });
    const {negotiation,request} = outcome;
    if (!outcome.created) return res.json(negotiation);

    // =====================================================
    // 🔔 NOTIFICAR NUEVA PROPUESTA
    //
    // Solicitud corporativa:
    // bandeja web + FCM a operadores autorizados.
    //
    // Solicitud normal:
    // mantiene el comportamiento original.
    // =====================================================

    try {
    if (
      request.requester_company_id
    ) {

      await sendSlaughterhouseOperatorNotification({

        companyId:
          request.requester_company_id,

        permissionCode:
          'transport.negotiate',

        eventCode:
          'transport_proposal',

        title:
          '🚛 Nueva propuesta de transporte',

        body:
          'Un camionero quiere negociar el transporte de un lote.',

        data: {

          type:
            'transport_negotiation',

          negotiation_id:
            negotiation.id,

          request_id:
            request.id,

          purchase_lot_id:
            request.purchase_lot_id ||
            null,

          source:
            'transport_proposal',
        },

        eventKey:
          `slaughterhouse_transport_proposal:${negotiation.id}`,
      });

    } else {

      await sendUserNotification({

        userId:
          request.user_id,

        title:
          'Nuevo transportista interesado',

        body:
          'Un camionero quiere negociar tu carga',

        data: {

          type:
            'transport_negotiation',

          negotiation_id:
            negotiation.id,

          request_id:
            request.id,
        },
      });

    }

    } catch (notificationError) {
      console.error("TRANSPORT PROPOSAL NOTIFICATION ERROR:", notificationError);
    }
    if(delegated && Number(negotiation.transporter_id)!==actorId) {
      try {
        await sendUserNotification({userId:negotiation.transporter_id,title:'Propuesta de tu flota',
          body:'Tu administrador inició una negociación para tu camión.',
          data:{type:'transport_negotiation',negotiation_id:negotiation.id,request_id:request.id}});
      } catch(notificationError) { console.error('FLEET OWNER NOTIFICATION ERROR',notificationError); }
    }
    return res.json(negotiation);

  } catch (error) {
    return delegationError(res, error, 'Error creando negociación');
  }
};

const sendTransportMessage = async (req, res) => {
  try {
    const senderId = req.user.user_id;

const {
  negotiation_id,
  message,
  photo_url,
  attachment_url,
  attachment_name,
  attachment_mime_type,
  attachment_size,
} = req.body;


const cleanMessage =
  typeof message === 'string'
    ? message.trim()
    : '';


const hasAttachment =
  attachment_url &&
  attachment_name;


if (
  !cleanMessage &&
  !photo_url &&
  !hasAttachment
) {

  return res.status(400).json({
    error:
      'Debes enviar un mensaje o adjuntar un archivo',
  });

}


const finalMessage =
  cleanMessage ||
  (
    hasAttachment
      ? `Documento adjunto: ${attachment_name}`
      : 'Imagen adjunta'
  );


    // =====================================================
    // 🔐 VALIDAR ACCESO AL CHAT
    // =====================================================

    const authCompanyId =
      req.user.company_id || null;


    const access =
      await getTransportNegotiationAccess(
        negotiation_id,
        senderId,
        authCompanyId, true
      );


    if (
      !access.exists
    ) {

      return res.status(404).json({

        error:
          'Negociación no encontrada',
      });
    }


    if (
      !access.allowed
    ) {

      return res.status(403).json({

        error:
          'No autorizado',
      });
    }


    const forbiddenPatterns = [
      /(?:\d[\s\-\.]?){7,}/,   // números con espacios, guiones o puntos
      /\+?\d{7,}/,            // números directos con o sin +
      /\+591/,                // Bolivia
      /whatsapp/i,
      /wsp/i,
      /wsap/i,
      /llámame/i,
      /llamame/i,
      /escribime/i,
      /escríbeme/i,
      /telegram/i,
      /facebook/i,
      /instagram/i,
      /messenger/i,
      /contactame/i,
      /contáctame/i,
      /mi numero/i,
      /mi número/i,
      /mi celular/i,
      /mi teléfono/i,
      /mi telefono/i,
      /wa\.me/i,
      /t\.me/i,
      /https?:\/\//i,
      /www\./i,
      /@/,
    ];

  const blocked =
    cleanMessage.length > 0 &&
    forbiddenPatterns.some(
      (pattern) =>
        pattern.test(cleanMessage)
    );

    if (blocked) {
      return res.status(400).json({
        error:
          'Mensaje bloqueado por compartir contacto externo',
      });
    }

    /// 🔒 VALIDAR SI EL CHAT SIGUE DISPONIBLE
    const chatRes =
      await pool.query(
        `
        SELECT
          status,
          chat_available_until
        FROM transport_negotiations
        WHERE id = $1
        LIMIT 1
        `,
        [negotiation_id]
      );

    if (chatRes.rows.length === 0) {
      return res.status(404).json({
        error: 'Negociación no encontrada',
      });
    }

    const chatNegotiation =
      chatRes.rows[0];

    if (
      chatNegotiation.status === 'delivered' &&
      chatNegotiation.chat_available_until &&
      new Date() >
        new Date(
          chatNegotiation.chat_available_until
        )
    ) {
      return res.status(400).json({
        error:
          'Este chat se cerró automáticamente 48 horas después de finalizar el viaje.',
      });
    }

    /// 1. GUARDAR SQL (auditoría)
    const isDelegatedSender = access.isFleetAdmin && !access.isTransporter;
    const messageParameters = [negotiation_id,senderId,finalMessage,photo_url || null,
      attachment_url || null,attachment_name || null,attachment_mime_type || null,
      attachment_size ? Number(attachment_size) : null];
    if(isDelegatedSender) messageParameters.push('fleet_admin');
    const result =
      await pool.query(
        `
        INSERT INTO transport_negotiation_messages (
          negotiation_id,
          sender_id,
          message,
          photo_url,
          attachment_url,
          attachment_name,
          attachment_mime_type,
          attachment_size ${isDelegatedSender ? ", sender_role" : ""}
        )

        VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8${isDelegatedSender ? ",$9" : ""}
        )

        RETURNING *
        `,
        messageParameters
      );

    /// 2. GUARDAR FIRESTORE (realtime)
    console.log(
    '🔥 Writing transport message to Firestore'
    );

    await admin
    .firestore()
    .collection('transport_negotiations')
    .doc(
        negotiation_id.toString()
    )
    .collection('messages')
    .add({
      sender_id: senderId,
      ...(isDelegatedSender ? {sender_role:"fleet_admin"} : {}),
      message: finalMessage,
      photo_url:
        photo_url || null,

      attachment_url:
        attachment_url || null,

      attachment_name:
        attachment_name || null,

      attachment_mime_type:
        attachment_mime_type || null,

      attachment_size:
        attachment_size
          ? Number(attachment_size)
          : null,

      created_at:
        admin.firestore.FieldValue.serverTimestamp(),
    });

    console.log(
    '✅ Firestore transport message saved'
    );

    // =====================================================
    // 🔔 NOTIFICAR AL LADO CONTRARIO
    // =====================================================

    const negotiation =
      access.negotiation;


    // -----------------------------------------------------
    // MENSAJE ENVIADO DESDE EL LADO SOLICITANTE
    // -----------------------------------------------------

    if (
      access.isRequesterSide
    ) {

      await sendUserNotification({

        userId:
          negotiation.transporter_id,

        title:
          'Nuevo mensaje de transporte',

        body:
          message,

        data: {

          type:
            'transport_negotiation',

          negotiation_id,

          request_id:
            negotiation.request_id,
        },
      });

    }


    if(access.isRequesterSide && negotiation.fleet_admin_user_id &&
      Number(negotiation.fleet_admin_user_id)!==Number(negotiation.transporter_id)) {
      try {
        if(await activeDelegate(pool,negotiation,negotiation.fleet_admin_user_id))
          await sendUserNotification({userId:negotiation.fleet_admin_user_id,title:'Nuevo mensaje de transporte',
            body:'Tienes un mensaje en una negociación de tu flota.',
            data:{type:'transport_negotiation',negotiation_id,request_id:negotiation.request_id}});
      } catch(notificationError) { console.error('FLEET CHAT NOTIFICATION ERROR',notificationError); }
    }

    // -----------------------------------------------------
    // MENSAJE ENVIADO POR EL CAMIONERO
    // -----------------------------------------------------

    else if (
      !access.isRequesterSide && (access.isTransporter || access.isFleetAdmin)
    ) {

      // ===================================================
      // 🏭 SOLICITUD DE FRIGORÍFICO
      // Notificar a todos sus usuarios autorizados
      // ===================================================

      if (
        negotiation.requester_company_id
      ) {

        await sendSlaughterhouseOperatorNotification({

          companyId:
            negotiation.requester_company_id,

          permissionCode:
            'transport.negotiate',

          title:
            '💬 Nuevo mensaje de transporte',

          body:
            finalMessage,

          data: {

            type:
              'transport_negotiation',

            negotiation_id,

            request_id:
              negotiation.request_id,

            source:
              'transport_chat',
          },

          eventKey:
            `slaughterhouse_transport_message:${negotiation_id}:${result.rows[0].id}`,
        });

      } else {

        // =================================================
        // 👤 SOLICITUD PERSONAL NORMAL
        // =================================================

        await sendUserNotification({

          userId:
            negotiation.requester_id,

          title:
            'Nuevo mensaje de transporte',

          body:
            message,

          data: {

            type:
              'transport_negotiation',

            negotiation_id,

            request_id:
              negotiation.request_id,
          },
        });
      }
    }

    res.json(
      result.rows[0]
    );

  } catch (error) {
    console.error(error);

    return delegationError(res,error,'Error enviando mensaje');
  }
};

const getTransportMessages = async (req, res) => {

  try {

    const {
      negotiation_id,
    } = req.params;


    const userId =
      req.user.user_id;


    const authCompanyId =
      req.user.company_id || null;


    // =================================================
    // 🔐 VALIDAR ACCESO
    // =================================================

    const access =
      await getTransportNegotiationAccess(
        negotiation_id,
        userId,
        authCompanyId, true
      );


    if (
      !access.exists
    ) {

      return res.status(404).json({

        error:
          'Negociación no encontrada',
      });
    }


    if (
      !access.allowed
    ) {

      return res.status(403).json({

        error:
          'No autorizado',
      });
    }


    const result =
      await pool.query(
        `
        SELECT *
        FROM transport_negotiation_messages
        WHERE negotiation_id = $1
        ORDER BY id ASC
        `,
        [
          negotiation_id,
        ]
      );


    res.json(
      result.rows
    );


  } catch (error) {

    console.error(
      'GET TRANSPORT MESSAGES ERROR:',
      error
    );


    res.status(500).json({

      error:
        'Error obteniendo mensajes',
    });
  }
};

const getTransportNegotiationDetails =
  async (req, res) => {

    try {

      const {
        negotiation_id,
      } = req.params;


      const userId =
        req.user.user_id;


      const authCompanyId =
        req.user.company_id || null;


      const access =
        await getTransportNegotiationAccess(
          negotiation_id,
          userId,
          authCompanyId, true
        );


      if (
        !access.exists
      ) {

        return res.status(404).json({

          error:
            'Negociación no encontrada',
        });
      }


      if (
        !access.allowed
      ) {

        return res.status(403).json({

          error:
            'No autorizado',
        });
      }


      res.json(
        (await withFleetNames(pool,[access.negotiation]))[0]
      );


    } catch (error) {

      console.error(
        'GET TRANSPORT NEGOTIATION DETAILS ERROR:',
        error
      );


      res.status(500).json({

        error:
          'Error obteniendo negociación',
      });
    }
  };

const getTransportRoutePoints =
  async (req, res) => {

    try {

      const {
        request_id,
      } = req.params;


      const userId =
        req.user.user_id;


      const authCompanyId =
        req.user.company_id || null;


      const access =
        await getTransportRequestAccess(
          request_id,
          userId,
          authCompanyId
        );


      if (
        !access.exists
      ) {

        return res.status(404).json({

          error:
            'Solicitud no encontrada',
        });
      }


      if (
        !access.allowed
      ) {

        return res.status(403).json({

          error:
            'No autorizado',
        });
      }


      const result =
        await pool.query(
          `
          SELECT *
          FROM transport_route_points
          WHERE request_id = $1
          ORDER BY
            route_phase ASC,
            point_order ASC
          `,
          [
            request_id,
          ]
        );


      res.json(
        result.rows
      );


    } catch (error) {

      console.error(
        'GET TRANSPORT ROUTE POINTS ERROR:',
        error
      );


      res.status(500).json({

        error:
          'Error obteniendo rutas del viaje',
      });
    }
  };

// =====================================================
// 🏭 OBTENER FRIGORÍFICO AUTENTICADO
// =====================================================

const getAuthenticatedSlaughterhouseCompanyId =
  async (userId, authCompanyId) => {

    if (!authCompanyId) {
      return null;
    }

    const result =
      await pool.query(
        `
        SELECT c.id
        FROM user_companies uc
        JOIN companies c
          ON c.id = uc.company_id
        WHERE
          uc.user_id = $1
          AND uc.company_id = $2
          AND uc.company_status = 'approved'
          AND c.company_type = 'slaughterhouse'
          AND c.is_active = true
        LIMIT 1
        `,
        [
          userId,
          authCompanyId,
        ]
      );

    if (
      result.rows.length === 0
    ) {
      return null;
    }

    return result.rows[0].id;
  };

// =====================================================
// 🔐 VALIDAR ACCESO A UNA NEGOCIACIÓN DE TRANSPORTE
// =====================================================

const getTransportNegotiationAccess =
  async (
    negotiationId,
    userId,
    authCompanyId,
    allowFleetAdmin = false
  ) => {

    const result =
      await pool.query(
        `
        SELECT
          tn.*,
          tr.user_id AS request_user_id,
          tr.requester_company_id
        FROM transport_negotiations tn
        JOIN transport_requests tr
          ON tr.id = tn.request_id
        WHERE tn.id = $1
        LIMIT 1
        `,
        [
          negotiationId,
        ]
      );


    if (
      result.rows.length === 0
    ) {

      return {
        exists: false,
        allowed: false,
        negotiation: null,
        isRequesterSide: false,
      };
    }


    const negotiation =
      result.rows[0];


    const slaughterhouseCompanyId =
      await getAuthenticatedSlaughterhouseCompanyId(
        userId,
        authCompanyId
      );


    const isTransporter =
      Number(
        negotiation.transporter_id
      ) ===
      Number(
        userId
      );


    const isFleetAdmin = allowFleetAdmin && await activeDelegate(pool,negotiation,userId);
    const isOriginalRequester =
      Number(
        negotiation.requester_id
      ) ===
      Number(
        userId
      );


    const isSlaughterhouseRequester =
      slaughterhouseCompanyId !== null &&
      negotiation.requester_company_id !== null &&
      Number(
        negotiation.requester_company_id
      ) ===
      Number(
        slaughterhouseCompanyId
      );


    return {

      exists: true,

      allowed:
        isTransporter ||
        isFleetAdmin ||
        isOriginalRequester ||
        isSlaughterhouseRequester,

      negotiation,

      isTransporter,
      isFleetAdmin,

      isRequesterSide:
        isOriginalRequester ||
        isSlaughterhouseRequester,

      slaughterhouseCompanyId,
    };
  };

// =====================================================
// 🔐 VALIDAR ACCESO A UNA SOLICITUD DE TRANSPORTE
// =====================================================

const getTransportRequestAccess =
  async (
    requestId,
    userId,
    authCompanyId
  ) => {

    const requestRes =
      await pool.query(
        `
        SELECT *
        FROM transport_requests
        WHERE id = $1
        LIMIT 1
        `,
        [
          requestId,
        ]
      );


    if (
      requestRes.rows.length === 0
    ) {

      return {
        exists: false,
        allowed: false,
        request: null,
      };
    }


    const request =
      requestRes.rows[0];


    const slaughterhouseCompanyId =
      await getAuthenticatedSlaughterhouseCompanyId(
        userId,
        authCompanyId
      );


    const isOwner =
      Number(
        request.user_id
      ) ===
      Number(
        userId
      );


    const isSlaughterhouseRequester =
      slaughterhouseCompanyId !== null &&
      request.requester_company_id !== null &&
      Number(
        request.requester_company_id
      ) ===
      Number(
        slaughterhouseCompanyId
      );


    // =================================================
    // 🚛 VER SI ES TRANSPORTISTA DE ESTA SOLICITUD
    // =================================================

    const transporterRes =
      await pool.query(
        `
        SELECT id
        FROM transport_negotiations
        WHERE
          request_id = $1
          AND transporter_id = $2
        LIMIT 1
        `,
        [
          requestId,
          userId,
        ]
      );


    const isTransporter =
      transporterRes.rows.length > 0;


    return {

      exists: true,

      allowed:
        isOwner ||
        isSlaughterhouseRequester ||
        isTransporter,

      request,

      isOwner,

      isSlaughterhouseRequester,

      isTransporter,
    };
  };

const getMyTransportRequests = async (req, res) => {

  try {

    const userId =
      req.user.user_id;

    const authCompanyId =
      req.user.company_id || null;


    const slaughterhouseCompanyId =
      await getAuthenticatedSlaughterhouseCompanyId(
        userId,
        authCompanyId
      );


    let result;


    // =================================================
    // 🏭 USUARIO OPERANDO POR FRIGORÍFICO
    //
    // VE TODAS LAS SOLICITUDES DE ESA EMPRESA
    // =================================================

    if (
      slaughterhouseCompanyId
    ) {

      result =
        await pool.query(
          `
          SELECT

            tr.*,

            (
              SELECT COUNT(*)
              FROM transport_negotiations tn
              WHERE
                tn.request_id = tr.id
                AND tn.status = 'open'
            ) AS pending_negotiations

          FROM transport_requests tr

          WHERE
            tr.requester_company_id = $1

            AND tr.status IN (
              'open',
              'payment_pending'
            )

          ORDER BY tr.id DESC
          `,
          [
            slaughterhouseCompanyId,
          ]
        );

    } else {

      // ===============================================
      // 👤 USUARIO NORMAL
      //
      // COMPORTAMIENTO EXISTENTE
      // ===============================================

      result =
        await pool.query(
          `
          SELECT

            tr.*,

            (
              SELECT COUNT(*)
              FROM transport_negotiations tn
              WHERE
                tn.request_id = tr.id
                AND tn.status = 'open'
            ) AS pending_negotiations

          FROM transport_requests tr

          WHERE
            tr.user_id = $1

            AND tr.status IN (
              'open',
              'payment_pending'
            )

          ORDER BY tr.id DESC
          `,
          [
            userId,
          ]
        );
    }


    res.json(
      result.rows
    );

  } catch (error) {

    console.error(
      'GET MY TRANSPORT REQUESTS ERROR:',
      error
    );

    res.status(500).json({

      error:
        'Error obteniendo solicitudes',
    });
  }
};

const getRequestNegotiations = async (req, res) => {
  try {
    const { request_id } =
      req.params;

    const userId =
      req.user.user_id;

    const requestRes =
      await pool.query(
        `
        SELECT *
        FROM transport_requests
        WHERE id = $1
        LIMIT 1
        `,
        [request_id]
      );

    if (
      requestRes.rows.length === 0
    ) {
      return res.status(404).json({
        error:
          'Solicitud no encontrada',
      });
    }

    const authCompanyId =
      req.user.company_id || null;


    const slaughterhouseCompanyId =
      await getAuthenticatedSlaughterhouseCompanyId(
        userId,
        authCompanyId
      );


    const request =
      requestRes.rows[0];


    const isOwner =
      request.user_id === userId;


    const belongsToSlaughterhouse =
      slaughterhouseCompanyId &&
      Number(
        request.requester_company_id
      ) ===
      Number(
        slaughterhouseCompanyId
      );


    if (
      !isOwner &&
      !belongsToSlaughterhouse
    ) {

      return res.status(403).json({

        error:
          'No autorizado',

      });
    }

    const result =
      await pool.query(
        `
        SELECT
          tn.*,

          u.full_name,

          tt.plate,
          tt.brand,
          tt.model,
          tt.year,

          tt.capacity_large,
          tt.capacity_small,

          tt.has_trailer,
          tt.trailer_capacity,

          tt.front_photo,

          COALESCE((
          SELECT ROUND(AVG(rating), 1)
          FROM transport_reviews
          WHERE transporter_id = tn.transporter_id
        ), 0) AS avg_rating,

        (
          SELECT COUNT(*)
          FROM transport_reviews
          WHERE transporter_id = tn.transporter_id
        ) AS total_reviews
        FROM transport_negotiations tn

        JOIN transporter_trucks tt
          ON tn.truck_id = tt.id

        JOIN users u
          ON u.id = tn.transporter_id
        WHERE tn.request_id = $1
        AND tn.status IN (
          'open',
          'payment_pending',
          'paid',
          'loading_completed',
          'trip_active',
          'in_trip',
          'delivery_pending',
          'delivered'
        )
        ORDER BY tn.id DESC
        `,
        [request_id]
      );

    res.json(
      await withFleetNames(pool,result.rows)
    );

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error:
        'Error obteniendo negociaciones',
    });
  }
};

const getFleetNegotiations = async (req,res) => {
  try {
    const rows=await fleetNegotiations(pool,positiveId(req.user.user_id,'usuario'),req.params.fleet_id);
    return res.json(rows);
  } catch(error) {
    return delegationError(res,error,'Error obteniendo negociaciones de flota');
  }
};

async function notifyFleetAcceptance(negotiation,requestId,status) {
  const actor=negotiation.fleet_admin_user_id;
  if(!actor || Number(actor)===Number(negotiation.transporter_id))return;
  try {
    if(await activeDelegate(pool,negotiation,actor))
      await sendUserNotification({userId:actor,title:'Viaje de flota aceptado',
        body:status==='paid'?'Viaje confirmado.':'La propuesta fue aceptada; pago pendiente.',
        data:{type:status==='paid'?'transport_paid':'transport_negotiation',negotiation_id:negotiation.id,request_id:requestId}});
  } catch(error) { console.error('FLEET ACCEPT NOTIFICATION ERROR',error); }
}

const acceptTransportNegotiation = async (req, res) => {

  const client =
    await pool.connect();

  try {

    const userId =
      req.user.user_id;

    const {
      negotiation_id,
      trip_price,
    } = req.body;


    if (
      !negotiation_id
    ) {

      return res.status(400).json({
        error:
          'negotiation_id requerido',
      });

    }


    await client.query(
      'BEGIN'
    );


    // =====================================================
    // 🔒 OBTENER Y BLOQUEAR NEGOCIACIÓN
    // =====================================================

    const negotiationRes =
      await client.query(
        `
        SELECT *
        FROM transport_negotiations
        WHERE
          id = $1
          AND status = 'open'
        FOR UPDATE
        `,
        [
          negotiation_id,
        ],
      );


    if (
      negotiationRes.rows.length === 0
    ) {

      await client.query(
        'ROLLBACK'
      );

      return res.status(404).json({
        error:
          'Negociación no encontrada o ya fue cerrada',
      });

    }


    const negotiation =
      negotiationRes.rows[0];


    // =====================================================
    // 🔒 OBTENER SOLICITUD
    // =====================================================

    const requestRes =
      await client.query(
        `
        SELECT
          id,
          user_id,
          requester_company_id,
          status
        FROM transport_requests
        WHERE id = $1
        FOR UPDATE
        `,
        [
          negotiation.request_id,
        ],
      );


    if (
      requestRes.rows.length === 0
    ) {

      await client.query(
        'ROLLBACK'
      );

      return res.status(404).json({
        error:
          'Solicitud no encontrada',
      });

    }


    const request =
      requestRes.rows[0];


    const authCompanyId =
      req.user.company_id || null;


    const slaughterhouseCompanyId =
      await getAuthenticatedSlaughterhouseCompanyId(
        userId,
        authCompanyId
      );


    // =====================================================
    // 👤 DUEÑO PERSONAL
    // =====================================================

    const isOwner =
      Number(
        request.user_id
      ) ===
      Number(
        userId
      );


    // =====================================================
    // 🏭 USUARIO DEL FRIGORÍFICO
    // =====================================================

    const belongsToSlaughterhouse =
      slaughterhouseCompanyId !== null &&
      request.requester_company_id !== null &&
      Number(
        request.requester_company_id
      ) ===
      Number(
        slaughterhouseCompanyId
      );


    // =====================================================
    // 🚫 SIN ACCESO
    // =====================================================

    if (
      !isOwner &&
      !belongsToSlaughterhouse
    ) {

      await client.query(
        'ROLLBACK'
      );

      return res.status(403).json({
        error:
          'No autorizado',
      });

    }


    if (request.status !== 'open') throw httpError(409, 'Solicitud ya asignada o cerrada');
    await ownedTruck(client, negotiation.transporter_id, negotiation.truck_id, {lock:true});
    if (negotiation.fleet_membership_id && !(await activeDelegate(client,negotiation,negotiation.fleet_admin_user_id,{available:true,lock:true}))) {
      throw httpError(409,'El camión o la autorización de flota ya no está disponible');
    }
    if (await busyTrip(client, negotiation.truck_id, negotiation.id)) {
      throw httpError(409, 'Este camión ya está comprometido en otro viaje');
    }

    // =====================================================
    // 🏭 FLUJO CORPORATIVO FRIGORÍFICO
    // =====================================================

    if (
      belongsToSlaughterhouse
    ) {

      // ===================================================
      // 💰 PRECIO FINAL ACORDADO DEL VIAJE
      //
      // Este es el precio:
      // FRIGORÍFICO → TRANSPORTISTA
      //
      // NO es la tarifa que Plaza Ganadera cobra
      // al frigorífico.
      // ===================================================

      const finalTripPrice =
        Number(
          trip_price
        );


      if (
        !Number.isFinite(
          finalTripPrice
        ) ||
        finalTripPrice <= 0
      ) {

        await client.query(
          'ROLLBACK'
        );

        return res.status(400).json({
          error:
            'Debe indicar un precio final válido para el viaje',
        });

      }      

      // ===================================================
      // OBTENER TROPA DE ESTA SOLICITUD
      // ===================================================

      const troopResult =
        await client.query(
          `
          SELECT *
          FROM slaughterhouse_troops
          WHERE
            company_id = $1
            AND transport_request_id = $2
          LIMIT 1
          FOR UPDATE
          `,
          [
            slaughterhouseCompanyId,
            request.id,
          ],
        );


      if (
        troopResult.rows.length === 0
      ) {

        await client.query(
          'ROLLBACK'
        );

        return res.status(409).json({
          error:
            'La solicitud corporativa no tiene una tropa vinculada',
        });

      }


      const previousTroop =
        troopResult.rows[0];


      if (
        previousTroop.status !==
          'transport_requested' ||
        previousTroop
            .transport_negotiation_id !==
          null
      ) {

        await client.query(
          'ROLLBACK'
        );

        return res.status(409).json({
          error:
            'La tropa ya fue asignada o no está disponible para seleccionar transporte',
        });

      }


      // ===================================================
      // CUENTA CORPORATIVA
      // ===================================================

      const corporateAccountResult =
        await client.query(
          `
          SELECT
            id,
            company_id,
            billing_mode,
            monthly_fee,
            per_operation_fee,
            billing_day,
            status
          FROM transport_corporate_accounts
          WHERE
            company_id = $1
            AND status = 'active'
          LIMIT 1
          FOR UPDATE
          `,
          [
            slaughterhouseCompanyId,
          ],
        );


      if (
        corporateAccountResult
          .rows.length === 0
      ) {

        await client.query(
          'ROLLBACK'
        );

        return res.status(409).json({
          error:
            'El frigorífico no tiene una cuenta corporativa de transporte activa',
        });

      }


      const corporateAccount =
        corporateAccountResult.rows[0];


      // monthly_flat:
      // registramos uso, pero no cargo individual.
      //
      // monthly_usage / hybrid:
      // usamos tarifa por operación.

      const usageAmount =
        corporateAccount.billing_mode ===
          'monthly_flat'
          ? 0
          : Number(
              corporateAccount
                .per_operation_fee || 0
            );


      // ===================================================
      // GANADORA → PAID OPERATIVO
      //
      // NO usamos unlock_fee.
      // NO esperamos comprobante.
      // ===================================================

      await client.query(
        `
        UPDATE transport_negotiations
        SET
          status = 'paid',
          trip_price = $2,
          unlock_fee = NULL
        WHERE id = $1
        `,
        [
          negotiation.id,
          finalTripPrice,
        ],
      );


      // ===================================================
      // SOLICITUD → PAID
      // ===================================================

      await client.query(
        `
        UPDATE transport_requests
        SET status = 'paid'
        WHERE id = $1
        `,
        [
          request.id,
        ],
      );


      // ===================================================
      // CANCELAR AUTOMÁTICAMENTE LAS DEMÁS
      // ===================================================

      await client.query(
        `
        UPDATE transport_negotiations
        SET
          status = 'cancelled',
          cancelled = true,
          cancelled_by = $3
        WHERE
          request_id = $1
          AND id != $2
          AND status = 'open'
        `,
        [
          request.id,
          negotiation.id,
          userId,
        ],
      );


      // ===================================================
      // VINCULAR GANADOR A LA TROPA
      // ===================================================

      const troopUpdateResult =
        await client.query(
          `
          UPDATE slaughterhouse_troops
          SET
            transport_negotiation_id = $1,
            truck_id = $2,
            transporter_user_id = $3,
            status = 'transport_assigned',
            updated_at = NOW()
          WHERE
            id = $4
            AND company_id = $5
          RETURNING *
          `,
          [
            negotiation.id,
            negotiation.truck_id,
            negotiation.transporter_id,
            previousTroop.id,
            slaughterhouseCompanyId,
          ],
        );


      const troop =
        troopUpdateResult.rows[0];


      // ===================================================
      // REGISTRAR USO CORPORATIVO
      //
      // Plaza Ganadera → frigorífico
      //
      // Queda pendiente para facturación mensual.
      // ===================================================

      const usageResult =
        await client.query(
          `
          INSERT INTO transport_corporate_usage (
            corporate_account_id,
            request_id,
            negotiation_id,
            troop_id,
            service_date,
            charge_type,
            amount,
            description,
            status
          )
          VALUES (
            $1,
            $2,
            $3,
            $4,
            CURRENT_DATE,
            'transport_operation',
            $5,
            $6,
            'unbilled'
          )
          RETURNING *
          `,
          [
            corporateAccount.id,
            request.id,
            negotiation.id,
            troop.id,
            usageAmount,
            `Uso Plaza Transporte - solicitud #${request.id} - negociación #${negotiation.id}`,
          ],
        );


      const corporateUsage =
        usageResult.rows[0];


      // ===================================================
      // AUDITORÍA FRIGORÍFICO
      // ===================================================

      await client.query(
        `
        INSERT INTO slaughterhouse_audit_log (
          company_id,
          user_id,
          entity_type,
          entity_id,
          action,
          old_data,
          new_data
        )
        VALUES (
          $1,
          $2,
          'troop',
          $3,
          'accept_transport_negotiation',
          $4::jsonb,
          $5::jsonb
        )
        `,
        [
          slaughterhouseCompanyId,
          userId,
          String(
            troop.id
          ),
          JSON.stringify(
            previousTroop
          ),
          JSON.stringify({
            ...troop,
            selected_negotiation: {
              id:
                negotiation.id,
              transporter_id:
                negotiation
                  .transporter_id,
              truck_id:
                negotiation.truck_id,
              trip_price:
                finalTripPrice,
            },
            corporate_usage_id:
              corporateUsage.id,
            corporate_usage_amount:
              usageAmount,
          }),
        ],
      );


      await client.query(
        'COMMIT'
      );

      // ===================================================
      // MENSAJE DE CONFIRMACIÓN EN CHAT
      //
      // Se guarda en SQL para la web del frigorífico
      // y en Firestore para el chat móvil en tiempo real.
      // ===================================================

      const corporateConfirmationMessage =
        `✅ Transporte confirmado

El frigorífico aceptó tu propuesta de transporte.

Ya puedes continuar en:
Mis viajes → Preparar viaje.`;

      try {

        // SQL: historial/auditoría del chat web
        await pool.query(
          `
            INSERT INTO transport_negotiation_messages (
              negotiation_id,
              sender_id,
              message,
              photo_url
            )
            VALUES ($1,$2,$3,NULL)
          `,
          [
            negotiation.id,
            userId,
            corporateConfirmationMessage,
          ],
        );

        // Firestore: chat móvil en tiempo real
        await admin
          .firestore()
          .collection('transport_negotiations')
          .doc(
            negotiation.id.toString()
          )
          .collection('messages')
          .add({
            sender_id: userId,
            system: true,
            message:
              corporateConfirmationMessage,
            photo_url: null,
            created_at:
              admin.firestore.FieldValue
                .serverTimestamp(),
          });

      } catch (chatConfirmationError) {

        console.error(
          'CORPORATE TRANSPORT CONFIRMATION CHAT ERROR:',
          chatConfirmationError
        );
      }

      // ===================================================
      // NOTIFICACIÓN
      //
      // Fuera de la transacción.
      // Si falla push, no deshacemos el cierre.
      // ===================================================

      try {

        await sendUserNotification({
          userId:
            negotiation.transporter_id,
          title:
            'Transporte confirmado',
          body:
            'El frigorífico confirmó tu propuesta. Ya puedes continuar con el viaje.',
          data: {
            type:
              'transport_paid',
            negotiation_id:
              negotiation.id,
            request_id:
              request.id,
          },
        });

      } catch (notificationError) {

        console.error(
          'CORPORATE TRANSPORT NOTIFICATION ERROR:',
          notificationError
        );

      }


      await notifyFleetAcceptance(negotiation,request.id,'paid');

      return res.json({

        success: true,

        corporate: true,

        status:
          'paid',

        message:
          'Negociación corporativa aceptada correctamente',

        troop,

        corporate_usage: {
          id:
            corporateUsage.id,
          amount:
            corporateUsage.amount,
          status:
            corporateUsage.status,
        },

      });

    }


    // =====================================================
    // 👤 FLUJO NORMAL PLAZA TRANSPORTE
    // =====================================================

    const configRes =
      await client.query(
        `
        SELECT amount
        FROM system_payment_configs
        WHERE
          code = 'transport_unlock'
          AND is_active = true
        LIMIT 1
        `,
      );


    if (
      configRes.rows.length === 0
    ) {

      await client.query(
        'ROLLBACK'
      );

      return res.status(400).json({
        error:
          'Configuración de pago no encontrada',
      });

    }


    const unlockFee =
      Number(
        configRes.rows[0].amount
      );


    // =====================================================
    // NEGOCIACIÓN → PAYMENT_PENDING
    // =====================================================

    await client.query(
      `
      UPDATE transport_negotiations
      SET
        status = 'payment_pending',
        unlock_fee = $2
      WHERE id = $1
      `,
      [
        negotiation.id,
        unlockFee,
      ],
    );


    // =====================================================
    // REQUEST → PAYMENT_PENDING
    // =====================================================

    await client.query(
      `
      UPDATE transport_requests
      SET status = 'payment_pending'
      WHERE id = $1
      `,
      [
        request.id,
      ],
    );


    // =====================================================
    // CANCELAR LAS DEMÁS
    // =====================================================

    await client.query(
      `
      UPDATE transport_negotiations
      SET
        status = 'cancelled',
        cancelled = true,
        cancelled_by = $3
      WHERE
        request_id = $1
        AND id != $2
        AND status = 'open'
      `,
      [
        request.id,
        negotiation.id,
        userId,
      ],
    );


    await client.query(
      'COMMIT'
    );


    // =====================================================
    // PUSH AL CAMIONERO
    // =====================================================

    try {

      await sendUserNotification({
        userId:
          negotiation.transporter_id,
        title:
          'Trato aceptado',
        body:
          'Tu propuesta fue aceptada',
        data: {
          type:
            'transport_negotiation',
          negotiation_id:
            negotiation.id,
          request_id:
            request.id,
        },
      });

    } catch (notificationError) {

      console.error(
        'TRANSPORT ACCEPT NOTIFICATION ERROR:',
        notificationError
      );

    }


    await notifyFleetAcceptance(negotiation,request.id,'payment_pending');

    return res.json({

      success: true,

      corporate: false,

      status:
        'payment_pending',

    });


  } catch (error) {

    try {

      await client.query(
        'ROLLBACK'
      );

    } catch (_) {}


    console.error(
      'ACCEPT TRANSPORT NEGOTIATION ERROR:',
      error
    );


    return delegationError(res, error, 'Error aceptando negociación');


  } finally {

    client.release();

  }

};


const createTransportPayment =
  async (req, res) => {
    try {
      const userId =
        req.user.user_id;

      const {
        negotiation_id,
        proof_image_url,
      } = req.body;

      const negotiationRes =
        await pool.query(
          `
          SELECT *
          FROM transport_negotiations
          WHERE id = $1
          LIMIT 1
          `,
          [negotiation_id]
        );

      if (
        negotiationRes.rows.length === 0
      ) {
        return res.status(404).json({
          error:
            'Negociación no encontrada',
        });
      }

      const negotiation =
        negotiationRes.rows[0];


      // =====================================================
      // 🔐 VALIDAR QUIÉN PUEDE PAGAR
      // =====================================================

      const requestRes =
        await pool.query(
          `
          SELECT
            id,
            user_id,
            requester_company_id
          FROM transport_requests
          WHERE id = $1
          LIMIT 1
          `,
          [
            negotiation.request_id,
          ]
        );


      if (
        requestRes.rows.length === 0
      ) {

        return res.status(404).json({

          error:
            'Solicitud no encontrada',

        });
      }


      const request =
        requestRes.rows[0];


      const authCompanyId =
        req.user.company_id || null;


      const slaughterhouseCompanyId =
        await getAuthenticatedSlaughterhouseCompanyId(
          userId,
          authCompanyId
        );


      // =====================================================
      // 👤 DUEÑO PERSONAL DE LA SOLICITUD
      // =====================================================

      const isOwner =
        Number(request.user_id) ===
        Number(userId);


      // =====================================================
      // 🏭 USUARIO DEL MISMO FRIGORÍFICO
      // =====================================================

      const belongsToSlaughterhouse =
        slaughterhouseCompanyId !== null &&
        request.requester_company_id !== null &&
        Number(
          request.requester_company_id
        ) ===
        Number(
          slaughterhouseCompanyId
        );


      // =====================================================
      // 🚫 SIN PERMISO
      // =====================================================

      if (
        !isOwner &&
        !belongsToSlaughterhouse
      ) {

        return res.status(403).json({

          error:
            'No autorizado',

        });
      }


      // =====================================================
      // 💰 MONTO ESPERADO
      // =====================================================

      const expectedAmount =
        Number(
          negotiation.unlock_fee
        );


      const aiResult =
        await analyzePaymentProof({
          proofImageUrl:
            proof_image_url,
          expectedAmount,
        });

      console.log(
        '🤖 AI RESULT:',
        aiResult
      );

      const audit =
        buildPaymentAudit({
          aiResult,
          proofImageUrl:
            proof_image_url,
        });

      /// VALIDAR REFERENCIA DUPLICADA
      if (aiResult.referencia) {
        const duplicate =
          await pool.query(
            `
            SELECT id
            FROM payment_validations
            WHERE detected_reference = $1
            LIMIT 1
            `,
            [aiResult.referencia]
          );

        if (duplicate.rows.length > 0) {
          return res.status(400).json({
            error:
              'Este comprobante ya fue usado anteriormente',
          });
        }
      }

      let validationStatus;

      if (
        audit.payment_valid &&
        audit.account_match &&
        audit.holder_match &&
        audit.proof_complete &&
        !audit.possible_manipulation &&
        audit.ai_confidence >= 90
      ) {
        validationStatus = 'approved';
      }

      else if (
        !audit.payment_valid ||
        !audit.account_match ||
        !audit.holder_match ||
        audit.possible_manipulation ||
        audit.ai_confidence < 60
      ) {
        validationStatus = 'rejected';
      }

      else {
        validationStatus = 'pending';
      }

    const result =
        await pool.query(
          `
          INSERT INTO payment_validations (

            module,
            reference_id,
            payer_user_id,
            expected_amount,
            proof_image_url,

            detected_amount,
            detected_bank,
            detected_reference,
            detected_sender,
            detected_date,
            detected_time,

            destination_account,
            destination_holder,

            account_match,
            holder_match,

            proof_complete,
            possible_manipulation,

            payment_valid,

            ai_verified,
            ai_confidence,
            ai_notes,

            ai_model,
            ai_json,
            proof_hash,

            status

          )
          VALUES (

            $1,$2,$3,$4,$5,

            $6,$7,$8,$9,$10,$11,

            $12,$13,

            $14,$15,

            $16,$17,

            $18,

            $19,$20,$21,

            $22,$23,$24,

            $25

          )
          RETURNING *
          `,
          [
            'transport',
            negotiation_id,
            userId,
            expectedAmount,
            proof_image_url,

            audit.detected_amount,
            audit.detected_bank,
            audit.detected_reference,
            audit.detected_sender,
            audit.detected_date,
            audit.detected_time,

            audit.destination_account,
            audit.destination_holder,

            audit.account_match,
            audit.holder_match,

            audit.proof_complete,
            audit.possible_manipulation,

            audit.payment_valid,

            audit.ai_verified,
            audit.ai_confidence,
            audit.ai_notes,

            audit.ai_model,
            audit.ai_json,
            audit.proof_hash,

            validationStatus,
          ]
        );

        if (validationStatus === 'approved') {

        await pool.query(
          `
          INSERT INTO transport_payments (

            negotiation_id,
            payer_user_id,
            amount,
            proof_image_url,

            bank_detected,
            reference_detected,
            sender_name,

            payment_date,
            payment_time,

            destination_account,
            destination_holder,

            account_match,
            holder_match,

            proof_complete,
            possible_manipulation,

            payment_valid,

            ai_verified,
            ai_confidence,
            ai_notes,

            ai_model,
            ai_json,
            proof_hash,

            status

          )
          VALUES (

            $1,$2,$3,$4,

            $5,$6,$7,

            $8,$9,

            $10,$11,

            $12,$13,

            $14,$15,

            $16,

            $17,$18,$19,

            $20,$21,$22,

            $23

          )
          `,
          [

            negotiation_id,
            userId,
            expectedAmount,
            proof_image_url,

            audit.detected_bank,
            audit.detected_reference,
            audit.detected_sender,

            audit.detected_date,
            audit.detected_time,

            audit.destination_account,
            audit.destination_holder,

            audit.account_match,
            audit.holder_match,

            audit.proof_complete,
            audit.possible_manipulation,

            audit.payment_valid,

            audit.ai_verified,
            audit.ai_confidence,
            audit.ai_notes,

            audit.ai_model,
            audit.ai_json,
            audit.proof_hash,

            'approved'

          ]
        );

          /// NEGOCIACIÓN PAGADA
          await pool.query(
            `
            UPDATE transport_negotiations
            SET status = 'paid'
            WHERE id = $1
            `,
            [negotiation_id]
          );

          const usersRes = await pool.query(
          `
          SELECT
            r.name AS requester_name,
            r.phone AS requester_phone,
            t.name AS transporter_name,
            t.phone AS transporter_phone
          FROM transport_negotiations tn
          JOIN users r
            ON tn.requester_id = r.id
          JOIN users t
            ON tn.transporter_id = t.id
          WHERE tn.id = $1
          LIMIT 1
          `,
          [negotiation_id]
          );

          const users = usersRes.rows[0];

          await admin
          .firestore()
          .collection('transport_negotiations')
          .doc(negotiation_id.toString())
          .collection('messages')
          .add({
            sender_id: 0,
            system: true,
            message:
            `✅ Pago aprobado.

            Pago aprobado correctamente.

            Contactos liberados:

            👨‍🌾 Ganadero:
            ${users.requester_name}
            ${users.requester_phone}

            🚛 Transportista:
            ${users.transporter_name}
            ${users.transporter_phone}

            📦 Ahora ve a 👉 MIS VIAJES 👈 para continuar:

            • Crear despacho
            • Confirmar carga
            • Iniciar viaje
            • Reportar avance
            • Marcar entrega final

            💬 Este chat seguirá disponible para coordinar toda la operación hasta la entrega.`,
            created_at:
              admin.firestore.FieldValue.serverTimestamp(),
          });

          /// REQUEST PAGADO
          await pool.query(
            `
            UPDATE transport_requests
            SET status = 'paid'
            WHERE id = $1
            `,
            [negotiation.request_id]
          );

          /// INGRESO A CAJA
          await pool.query(
          `INSERT INTO cash_movements (
            type,
            category,
            amount,
            description,
            reference_type,
            reference_id,
            proof_url,
            created_by,
            company_id
          )
          VALUES (
            'income',
            'Transporte',
            $1,
            $2,
            $3,
            $4,
            $5,
            $6,
            $7
          )`,
          [
          expectedAmount,
          `Pago transporte negociación #${negotiation_id}`,
          'transport_payment',
          negotiation_id,
          proof_image_url,
          userId,
          1
          ]
          );


          /// PUSH AL CAMIONERO
          await sendUserNotification({
            userId: negotiation.transporter_id,
            title: 'Pago aprobado',
            body:
              'El pago fue validado correctamente. Contactos desbloqueados.',
            data: {
              type: 'transport_paid',
              negotiation_id,
            },
          });

          /// 🔔 AVISAR A SUPER ADMIN

          await sendAdminNotification({

            title: '💰 Nuevo pago Plaza Transporte',

            body:
                `Pago #${negotiation_id} aprobado automáticamente por IA.`,

            data: {

              type: 'transport_payment',

              validation_id:
                  result.rows[0].id,

              negotiation_id,

              status: 'approved',

            },

          });

        }

    if (validationStatus === 'pending') {
      /// AVISAR AL USUARIO
      await sendUserNotification({
        userId,
        title: 'Pago en revisión',
        body:
          'El comprobante necesita revisión manual.',
        data: {
          type: 'payment_review',
        },
      });

      /// AVISAR A SUPER ADMIN
      const superAdmins =
        await pool.query(
          `
          SELECT id
          FROM users
          WHERE role = 'super_admin'
          `
        );

      for (const adminUser of superAdmins.rows) {
        await sendUserNotification({
          userId: adminUser.id,
          title:
            'Nuevo pago para revisión',
          body:
            `Pago transporte #${negotiation_id} requiere revisión manual.`,
          data: {
            type:
              'payment_validation_review',
            validation_id:
              result.rows[0].id,
          },
        });
      }

      return res.json({
        success: true,
        status: 'pending',
        message:
          'Pago enviado a revisión manual',
      });
    }

    if (validationStatus === 'rejected') {
      await sendUserNotification({
        userId,
        title: 'Pago rechazado',
        body:
          aiResult.notas ||
          'No se pudo validar el comprobante.',
        data: {
          type: 'payment_rejected',
        },
      });

      return res.status(400).json({
        success: false,
        status: 'rejected',
        message:
          aiResult.notas ||
          'Pago rechazado',
      });
    }

    return res.json({
        success: true,
        status: validationStatus,
        validation: result.rows[0],
        ai_notes: audit.ai_notes,
    });

    } catch (error) {
      console.error(error);

      res.status(500).json({
        error:
          'Error creando pago',
      });
    }
  };

const createDispatch = async (req, res) => {

  const client =
    await pool.connect();

  let committed = false;

  try {

    const userId =
      req.user.user_id;

    const {
      negotiation_id,
      photo_url,
      signature_url,
      pickup_lat,
      pickup_lng,
      notes,
      signed_by,
      event_local_time,
    } = req.body;

    const localTimeFormatted =
      new Date(
        event_local_time ||
          new Date()
      ).toLocaleString(
        'es-BO',
        {
          timeZone:
            'America/La_Paz',
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        }
      );

    await client.query(
      'BEGIN'
    );

    // =====================================================
    // NEGOCIACIÓN
    // =====================================================

    const negotiationRes =
      await client.query(
        `
          SELECT *
          FROM transport_negotiations
          WHERE id = $1
          LIMIT 1
          FOR UPDATE
        `,
        [negotiation_id]
      );

    if (
      negotiationRes.rows.length === 0
    ) {

      await client.query(
        'ROLLBACK'
      );

      return res.status(404).json({
        error:
          'Negociación no encontrada',
      });
    }

    const negotiation =
      negotiationRes.rows[0];

    if (
      negotiation.transporter_id !==
      userId
    ) {

      await client.query(
        'ROLLBACK'
      );

      return res.status(403).json({
        error:
          'Solo el camionero puede despachar',
      });
    }

    // =====================================================
    // VER SI ESTE TRANSPORTE PERTENECE A UNA TROPA
    // DE FRIGORÍFICO
    //
    // Para transporte normal Plaza Ganadera:
    // puede no existir ninguna tropa.
    // =====================================================

    const troopRes =
      await client.query(
        `
          SELECT
            id,
            company_id,
            purchase_lot_id,
            status,
            expected_quantity,
            field_capture_status,
            field_captured_quantity,
            dispatched_quantity,
            field_authorization_id,
            field_document_hash,
            field_certified_at,
            transport_negotiation_id
          FROM slaughterhouse_troops
          WHERE transport_negotiation_id = $1
          LIMIT 1
          FOR UPDATE
        `,
        [negotiation_id]
      );

    const slaughterhouseTroop =
      troopRes.rows.length > 0
        ? troopRes.rows[0]
        : null;

    let certifiedDispatchQuantity =
      null;

    // =====================================================
    // SI ES FRIGORÍFICO:
    //
    // La certificación del vendedor es RECOMENDADA,
    // pero NO debe detener la operación.
    //
    // Si existe certificación completa:
    // - usamos la cantidad certificada.
    //
    // Si no existe:
    // - permitimos el despacho;
    // - usamos provisionalmente la cantidad esperada
    //   de la tropa.
    //
    // Recepción registrará posteriormente la cantidad
    // realmente recibida.
    // =====================================================

    if (slaughterhouseTroop) {
      if (
        ![
          'transport_assigned',
          'dispatched',
        ].includes(
          slaughterhouseTroop.status
        )
      ) {
        await client.query(
          'ROLLBACK'
        );

        return res.status(409).json({
          error:
            `La tropa está en estado ${slaughterhouseTroop.status} y no puede despacharse`,
        });
      }

      const hasCertifiedFieldLoad =
        slaughterhouseTroop
          .field_capture_status ===
          'certified' &&
        slaughterhouseTroop
          .field_authorization_id !==
          null &&
        Boolean(
          slaughterhouseTroop
            .field_document_hash
        ) &&
        slaughterhouseTroop
          .field_certified_at !==
          null;

      if (hasCertifiedFieldLoad) {
        certifiedDispatchQuantity =
          Number(
            slaughterhouseTroop
              .field_captured_quantity
          );

        if (
          !Number.isInteger(
            certifiedDispatchQuantity
          ) ||
          certifiedDispatchQuantity <= 0
        ) {
          await client.query(
            'ROLLBACK'
          );

          return res.status(409).json({
            error:
              'La cantidad certificada de la carga es inválida',
          });
        }
      } else {
        certifiedDispatchQuantity =
          Number(
            slaughterhouseTroop
              .expected_quantity
          );

        if (
          !Number.isInteger(
            certifiedDispatchQuantity
          ) ||
          certifiedDispatchQuantity <= 0
        ) {
          await client.query(
            'ROLLBACK'
          );

          return res.status(409).json({
            error:
              'La tropa no tiene una cantidad válida para registrar el despacho',
          });
        }
      }

      if (
        slaughterhouseTroop.status ===
          'dispatched' &&
        slaughterhouseTroop
          .dispatched_quantity !==
          null &&
        Number(
          slaughterhouseTroop
            .dispatched_quantity
        ) !==
          certifiedDispatchQuantity
      ) {
        await client.query(
          'ROLLBACK'
        );

        return res.status(409).json({
          error:
            'La cantidad despachada no coincide con la cantidad registrada para la tropa',
        });
      }
    }

    // =====================================================
    // IDEMPOTENCIA
    //
    // Si el teléfono reenvía el despacho después de
    // recuperar Internet, no creamos otro evento.
    // =====================================================

    const existingDispatchRes =
      await client.query(
        `
          SELECT *
          FROM transport_trip_events
          WHERE
            negotiation_id = $1
            AND event_type = 'dispatch'
          ORDER BY id DESC
          LIMIT 1
        `,
        [negotiation_id]
      );

    let dispatchEvent = null;

    let createdNewDispatch = false;

    if (
      existingDispatchRes.rows.length >
      0
    ) {

      dispatchEvent =
        existingDispatchRes.rows[0];

    } else {

      const eventRes =
        await client.query(
          `
            INSERT INTO transport_trip_events (
              negotiation_id,
              event_type,
              photo_url,
              signature_url,
              event_lat,
              event_lng,
              notes,
              created_by,
              event_local_time,
              signed_by
            )
            VALUES (
              $1,$2,$3,$4,$5,
              $6,$7,$8,$9,$10
            )
            RETURNING *
          `,
          [
            negotiation_id,
            'dispatch',
            photo_url,
            signature_url,
            pickup_lat,
            pickup_lng,
            notes,
            userId,
            event_local_time,
            signed_by,
          ]
        );

      dispatchEvent =
        eventRes.rows[0];

      createdNewDispatch = true;

      // ===================================================
      // MENSAJE SQL
      // ===================================================

      await client.query(
        `
          INSERT INTO transport_negotiation_messages (
            negotiation_id,
            sender_id,
            message,
            photo_url,
            signature_url
          )
          VALUES ($1,$2,$3,$4,$5)
        `,
        [
          negotiation_id,
          userId,
          `🚛 Carga despachada correctamente.

📍 Punto de carga registrado.
✍️ Firma registrada por: ${signed_by}
🕒 Hora: ${localTimeFormatted}

📦 Datos registrados para continuar con la generación de la guía SENASAG.`,
          photo_url || null,
          signature_url || null,
        ]
      );
    }

    // =====================================================
    // FRIGORÍFICO:
    // LA ACCIÓN DEL CAMIONERO DESPACHA LA TROPA
    //
    // IMPORTANTE:
    // NO usa transport_requests.quantity.
    // Usa la cantidad real certificada en campo.
    // =====================================================

    if (slaughterhouseTroop) {

      await client.query(
        `
          UPDATE slaughterhouse_troops
          SET
            status = 'dispatched',
            dispatched_quantity = $2
          WHERE
            id = $1
            AND transport_negotiation_id = $3
        `,
        [
          slaughterhouseTroop.id,
          certifiedDispatchQuantity,
          negotiation_id,
        ]
      );
    }

    // =====================================================
    // PLAZA TRANSPORTE
    // =====================================================

    await client.query(
      `
        UPDATE transport_negotiations
        SET status = 'delivery_pending'
        WHERE id = $1
      `,
      [negotiation_id]
    );

    await client.query(
      'COMMIT'
    );

    committed = true;

    // =====================================================
    // FIRESTORE
    //
    // Solo cuando fue un despacho nuevo.
    // Si fue un retry offline no duplicamos el mensaje.
    // =====================================================

    if (createdNewDispatch) {

      try {

        await admin
          .firestore()
          .collection(
            'transport_negotiations'
          )
          .doc(
            negotiation_id.toString()
          )
          .collection('messages')
          .add({
            sender_id: 0,
            system: true,
            message:
              `🚛 Carga despachada correctamente.

📍 Punto de carga registrado.
✍️ Firma registrada por: ${signed_by}
🕒 Hora: ${localTimeFormatted}

📦 Datos registrados para continuar con la generación de la guía SENASAG.`,
            photo_url:
              photo_url || null,
            signature_url:
              signature_url || null,
            lat:
              pickup_lat || null,
            lng:
              pickup_lng || null,
            created_at:
              admin.firestore
                .FieldValue
                .serverTimestamp(),
          });

      } catch (
        firestoreError
      ) {

        console.error(
          'TRANSPORT DISPATCH FIRESTORE ERROR:',
          firestoreError
        );
      }

      // ===================================================
      // PUSH
      // ===================================================

      try {

        await sendUserNotification({
          userId:
            negotiation.requester_id,
          title:
            'Carga despachada',
          body:
            'El camionero registró la carga. Revisa el informe y continúa con la guía SENASAG.',
          data: {
            type:
              'transport_dispatch',
            negotiation_id,
          },
        });

      } catch (
        notificationError
      ) {

        console.error(
          'TRANSPORT DISPATCH NOTIFICATION ERROR:',
          notificationError
        );
      }
    }

    return res.json({
      ...dispatchEvent,

      slaughterhouse:
        slaughterhouseTroop
          ? {
              troop_id:
                slaughterhouseTroop.id,
              status:
                'dispatched',
              dispatched_quantity:
                certifiedDispatchQuantity,
            }
          : null,

      already_registered:
        !createdNewDispatch,
    });

  } catch (error) {

    if (!committed) {

      try {

        await client.query(
          'ROLLBACK'
        );

      } catch (
        rollbackError
      ) {

        console.error(
          'CREATE DISPATCH ROLLBACK ERROR:',
          rollbackError
        );
      }
    }

    console.error(
      'CREATE DISPATCH ERROR:',
      error
    );

    return res.status(500).json({
      error:
        'Error creando despacho',
    });

  } finally {

    client.release();
  }
};

const prepareTrip = async (req, res) => {
  try {
    const userId =
      req.user.user_id;

    const {
      negotiation_id,
    } = req.body;

    const negotiationRes =
      await pool.query(
        `
        SELECT *
        FROM transport_negotiations
        WHERE id = $1
        AND transporter_id = $2
        AND status = 'paid'
        LIMIT 1
        `,
        [
          negotiation_id,
          userId,
        ]
      );

    if (
      negotiationRes.rows.length === 0
    ) {
      return res.status(404).json({
        error:
          'Negociación no válida',
      });
    }

    await pool.query(
      `
      UPDATE transport_negotiations
      SET status = 'trip_active'
      WHERE id = $1
      `,
      [negotiation_id]
    );

    res.json({
      success: true,
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error:
        'Error preparando viaje',
    });
  }
};

const saveTracking = async (req, res) => {
  try {
    const userId = req.user.user_id;

    const {
      negotiation_id,
      latitude,
      longitude,
      speed,
      tracked_at,
    } = req.body;

    const negotiationRes =
      await pool.query(
        `
        SELECT *
        FROM transport_negotiations
        WHERE id = $1
        LIMIT 1
        `,
        [negotiation_id]
      );

    if (
      negotiationRes.rows.length === 0
    ) {
      return res.status(404).json({
        error: 'Negociación no encontrada',
      });
    }

    const negotiation =
      negotiationRes.rows[0];

    /// PRIMERO VALIDAR QUE SEA EL CAMIONERO
    if (
      negotiation.transporter_id !== userId
    ) {
      return res.status(403).json({
        error:
          'Solo el camionero puede enviar ubicación',
      });
    }

    /// SI ES EL PRIMER TRACKING → ARRANCA EL VIAJE
    if (!negotiation.trip_started_at) {
      await pool.query(
        `
        UPDATE transport_negotiations
        SET
          status = 'trip_active',
          trip_started_at = NOW(),
          real_origin_lat = $1,
          real_origin_lng = $2
        WHERE id = $3
        `,
        [
          latitude,
          longitude,
          negotiation_id,
        ]
      );
    }

    /// GUARDAR TRACKING
    const result =
      await pool.query(
        `
        INSERT INTO transport_trip_tracking (
          negotiation_id,
          latitude,
          longitude,
          speed,
          tracked_at
        )
        VALUES ($1,$2,$3,$4,$5)
        RETURNING *
        `,
        [
          negotiation_id,
          latitude,
          longitude,
          speed || 0,
          tracked_at,
        ]
      );

    res.json(
      result.rows[0]
    );

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: 'Error guardando tracking',
    });
  }
};

const startTrip = async (req, res) => {
  try {
    const userId = req.user.user_id;

    const { negotiation_id } = req.body;

    const negotiationRes = await pool.query(
      `
      SELECT *
      FROM transport_negotiations
      WHERE id = $1
      LIMIT 1
      `,
      [negotiation_id]
    );

    if (negotiationRes.rows.length === 0) {
      return res.status(404).json({
        error: 'Negociación no encontrada',
      });
    }

    const negotiation = negotiationRes.rows[0];

    if (negotiation.transporter_id !== userId) {
      return res.status(403).json({
        error:
          'Solo el camionero puede iniciar viaje',
      });
    }

    await pool.query(
      `
      UPDATE transport_negotiations
      SET
        status = 'trip_active',
        trip_started_at = NOW()
      WHERE id = $1
      `,
      [negotiation_id]
    );

    res.json({
      success: true,
      message: 'Viaje iniciado correctamente',
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: 'Error iniciando viaje',
    });
  }
};

const finishTrip = async (req, res) => {
  try {
    const userId = req.user.user_id;

    const {
      negotiation_id,
      latitude,
      longitude,
    } = req.body;

    const negotiationRes =
      await pool.query(
        `
        SELECT *
        FROM transport_negotiations
        WHERE id = $1
        LIMIT 1
        `,
        [negotiation_id]
      );

    if (
      negotiationRes.rows.length === 0
    ) {
      return res.status(404).json({
        error: 'Negociación no encontrada',
      });
    }

    const negotiation =
      negotiationRes.rows[0];

    if (
      negotiation.transporter_id !== userId
    ) {
      return res.status(403).json({
        error:
          'Solo el camionero puede finalizar el viaje',
      });
    }

    await pool.query(
      `
      UPDATE transport_negotiations
      SET
        status = 'delivery_pending',
        delivered_at = NOW(),
        real_destination_lat = $1,
        real_destination_lng = $2
      WHERE id = $3
      `,
      [
        latitude,
        longitude,
        negotiation_id,
      ]
    );

    res.json({
      success: true,
      message:
        'Viaje finalizado correctamente',
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error:
        'Error finalizando viaje',
    });
  }
};

const createDeliveryReport =
  async (req, res) => {
    try {
      const userId =
        req.user.user_id;

      const {
        negotiation_id,

        male_0_12,
        female_0_12,

        male_13_24,
        female_13_24,

        male_25_36,
        female_25_36,

        male_36_plus,
        female_36_plus,

        receiver_name,
        receiver_ci,
        delivery_photo_url,
        receiver_signature_url,
        delivery_lat,
        delivery_lng,
        notes,
        event_local_time,
      } = req.body;

      const negotiationRes =
        await pool.query(
          `
          SELECT *
          FROM transport_negotiations
          WHERE id = $1
          LIMIT 1
          `,
          [negotiation_id]
        );

      if (
        negotiationRes.rows.length === 0
      ) {
        return res.status(404).json({
          error:
            'Negociación no encontrada',
        });
      }

      const negotiation =
        negotiationRes.rows[0];

      if (negotiation.status === 'delivered') {
        return res.status(400).json({
          error: 'Este viaje ya fue entregado',
        });
      }

      if (
        negotiation.transporter_id !== userId
      ) {
        return res.status(403).json({
          error:
            'Solo el camionero puede cerrar la entrega',
        });
      }

      const result =
        await pool.query(
          `
          INSERT INTO transport_delivery_reports (
            negotiation_id,

            male_0_12,
            female_0_12,

            male_13_24,
            female_13_24,

            male_25_36,
            female_25_36,

            male_36_plus,
            female_36_plus,

            receiver_name,
            receiver_ci,
            delivery_photo_url,
            receiver_signature_url,
            delivery_lat,
            delivery_lng,
            event_local_time,
            notes
          )
          VALUES (
            $1,$2,$3,$4,$5,$6,$7,$8,$9,
            $10,$11,$12,$13,$14,$15,$16,$17
          )
          RETURNING *
          `,
            [
              negotiation_id,

              male_0_12,
              female_0_12,

              male_13_24,
              female_13_24,

              male_25_36,
              female_25_36,

              male_36_plus,
              female_36_plus,

              receiver_name,
              receiver_ci,
              delivery_photo_url,
              receiver_signature_url,
              delivery_lat,
              delivery_lng,
              event_local_time || new Date(),
              notes,
            ]
        );

      await pool.query(
        `
        UPDATE transport_negotiations
        SET
          status = 'delivered',
          delivered_at = NOW(),
          real_destination_lat = $2,
          real_destination_lng = $3,
          chat_available_until = NOW() + INTERVAL '48 hours'
        WHERE id = $1
        `,
        [
          negotiation_id,
          delivery_lat,
          delivery_lng,
        ]
      );

      // =====================================================
      // ✅ CERRAR TAMBIÉN LA SOLICITUD DE TRANSPORTE
      // =====================================================

      await pool.query(
        `
        UPDATE transport_requests
        SET status = 'delivered'
        WHERE id = $1
          AND status = 'paid'
        `,
        [
          negotiation.request_id,
        ]
      );

      await pool.query(
        `
        INSERT INTO transport_trip_events (
          negotiation_id,
          event_type,
          photo_url,
          signature_url,
          notes,
          created_by,
          event_local_time,
          event_lat,
          event_lng,
          signed_by
        )
        VALUES (
          $1,
          'delivery',
          $2,
          $3,
          $4,
          $5,
          $6,
          $7,
          $8,
          $9
        )
        `,
        [
          negotiation_id,
          delivery_photo_url,
          receiver_signature_url,
          notes,
          userId,
          event_local_time || new Date(),
          delivery_lat,
          delivery_lng,
          receiver_name,
        ]
      );

      await pool.query(
        `
        UPDATE transport_public_tracking
        SET active = false
        WHERE negotiation_id = $1
        `,
        [negotiation_id]
      );

      // =====================================================
      // 💬 MENSAJE 1: ENTREGA COMPLETADA
      // SQL + FIRESTORE
      // =====================================================

      const deliveryMessage =
`✅ Entrega completada.

👤 Recibido por: ${receiver_name}

🪪 CI: ${receiver_ci}

📍 Punto final registrado.

📝 Observaciones:

${notes && notes.trim().length > 0 ? notes : 'Sin observaciones'}`;

      // =====================================================
      // SQL CHAT
      // =====================================================

      await pool.query(
        `
        INSERT INTO transport_negotiation_messages (
          negotiation_id,
          sender_id,
          message,
          photo_url,
          signature_url
        )
        VALUES (
          $1,
          $2,
          $3,
          $4,
          $5
        )
        `,
        [
          negotiation_id,
          userId,
          deliveryMessage,
          delivery_photo_url,
          receiver_signature_url,
        ]
      );

      // =====================================================
      // FIRESTORE CHAT
      // =====================================================

      await admin
        .firestore()
        .collection('transport_negotiations')
        .doc(negotiation_id.toString())
        .collection('messages')
        .add({
          sender_id: userId,
          system: true,
          message: deliveryMessage,
          photo_url: delivery_photo_url,
          signature_url: receiver_signature_url,
          lat: delivery_lat,
          lng: delivery_lng,
          created_at:
            admin.firestore.FieldValue.serverTimestamp(),
        });

      // =====================================================
      // 💬 MENSAJE 2: CIERRE DEL VIAJE
      // SQL + FIRESTORE
      // =====================================================

      const closingMessage =
`━━━━━━━━━━━━━━━━━━

✅ El viaje ha finalizado correctamente.

Este chat permanecerá disponible durante las próximas 48 horas para consultas relacionadas con este transporte.

Transcurrido ese tiempo el chat se cerrará automáticamente y permanecerá disponible únicamente para consulta.

Gracias por utilizar Plaza Ganadera Transporte.

━━━━━━━━━━━━━━━━━━`;

      // =====================================================
      // SQL CHAT
      // =====================================================

      await pool.query(
        `
        INSERT INTO transport_negotiation_messages (
          negotiation_id,
          sender_id,
          message
        )
        VALUES (
          $1,
          $2,
          $3
        )
        `,
        [
          negotiation_id,
          userId,
          closingMessage,
        ]
      );

      // =====================================================
      // FIRESTORE CHAT
      // =====================================================

      await admin
        .firestore()
        .collection('transport_negotiations')
        .doc(negotiation_id.toString())
        .collection('messages')
        .add({
          sender_id: userId,
          system: true,
          message: closingMessage,
          created_at:
            admin.firestore.FieldValue.serverTimestamp(),
        });

      // =====================================================
      // 🔔 ALERTA: ENTREGA FINALIZADA
      // =====================================================

      const slaughterhouseDeliveryResult =
        await pool.query(
          `
          SELECT
            tr.requester_company_id,
            tt.plate
          FROM transport_requests tr
          LEFT JOIN transporter_trucks tt
            ON tt.id = $2
          WHERE tr.id = $1
          LIMIT 1
          `,
          [
            negotiation.request_id,
            negotiation.truck_id,
          ],
        );

      if (
        slaughterhouseDeliveryResult.rows.length > 0
      ) {
        const deliveryData =
          slaughterhouseDeliveryResult.rows[0];

        await sendSlaughterhouseOperatorNotification({
          companyId:
            Number(
              deliveryData.requester_company_id,
            ),

          permissionCode:
            'notifications.delivery_completed',

          eventCode:
            'delivery_completed',

          title:
            '✅ Entrega del transporte finalizada',

          body:
            `${deliveryData.plate || 'Camión sin placa'} · recibido por ${receiver_name || 'receptor'}`,

          data: {
            type:
              'slaughterhouse_delivery_completed',

            negotiation_id:
              negotiation_id,

            request_id:
              negotiation.request_id,

            truck_id:
              negotiation.truck_id,
          },

          eventKey:
            `slaughterhouse_delivery_completed:${negotiation_id}`,
        });
      }

      await sendUserNotification({
        userId: negotiation.requester_id,
        title: 'Entrega completada',
        body: 'El camionero registró la entrega del ganado. Revisa la planilla de entrega.',
        data: {
          type: 'transport_delivery',
          negotiation_id,
        },
      });

      res.json(
        result.rows[0]
      );

    } catch (error) {
      console.error(error);

      res.status(500).json({
        error:
          'Error creando planilla de entrega',
      });
    }
  };


const getTripTracking = async (req, res) => {

  try {

    const {
      negotiation_id,
    } = req.params;


    const userId =
      req.user.user_id;


    const authCompanyId =
      req.user.company_id || null;


    const access =
      await getTransportNegotiationAccess(
        negotiation_id,
        userId,
        authCompanyId, true
      );


    if (
      !access.exists
    ) {

      return res.status(404).json({

        error:
          'Negociación no encontrada',
      });
    }


    if (
      !access.allowed
    ) {

      return res.status(403).json({

        error:
          'No autorizado',
      });
    }


    if(access.isFleetAdmin && !access.isTransporter && !access.isRequesterSide &&
      !['paid','loading_completed','trip_active','in_trip','delivery_pending','delivered'].includes(access.negotiation.status))
      return res.status(403).json({error:'El seguimiento está disponible después de formalizar el viaje'});

    const result =
      await pool.query(
        `
        SELECT *
        FROM transport_trip_tracking
        WHERE negotiation_id = $1
        ORDER BY created_at ASC
        `,
        [
          negotiation_id,
        ]
      );


    res.json(
      result.rows
    );


  } catch (error) {

    console.error(
      'GET TRIP TRACKING ERROR:',
      error
    );


    res.status(500).json({

      error:
        'Error obteniendo tracking',
    });
  }
};

const getMyTrips = async (req, res) => {

  try {

    const userId =
      req.user.user_id;

    const authCompanyId =
      req.user.company_id || null;


    // =====================================================
    // 🏭 VER SI OPERA POR UN FRIGORÍFICO
    // =====================================================

    const slaughterhouseCompanyId =
      await getAuthenticatedSlaughterhouseCompanyId(
        userId,
        authCompanyId
      );


    let result;


    // =====================================================
    // 🏭 CONTEXTO FRIGORÍFICO
    //
    // - Conserva viajes propios como transportista
    // - Como solicitante ve TODOS los viajes
    //   contratados por su frigorífico
    // =====================================================

    if (
      slaughterhouseCompanyId
    ) {

      result =
        await pool.query(
          `
          SELECT DISTINCT ON (tn.id)

            tn.id,
            tn.status,
            tn.unlock_fee,
            tn.created_at,

            tr.origin,
            tr.destination,
            tr.quantity,
            tr.animal_type,
            tr.travel_date,
            tr.notes,

            tr.requester_company_id,

            tt.plate,
            tt.brand,
            tt.model,

            tg.id AS guide_id,

            (
              SELECT tracked_at
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS last_tracking,

            (
              SELECT latitude
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS current_lat,

            (
              SELECT longitude
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS current_lng

          FROM transport_negotiations tn

          JOIN transport_requests tr
            ON tn.request_id = tr.id

          JOIN transporter_trucks tt
            ON tn.truck_id = tt.id

          LEFT JOIN transport_guides tg
            ON tg.negotiation_id = tn.id

          WHERE
          (
            (
              tn.transporter_id = $1
              AND tn.hidden_by_transporter = false
            )

            OR

            (
              tr.requester_company_id = $2
              AND tn.hidden_by_requester = false
            )
          )

          AND tn.status IN (
            'paid',
            'trip_active',
            'loading_completed',
            'delivery_pending'
          )

          ORDER BY
            tn.id,
            tg.created_at DESC
          `,
          [
            userId,
            slaughterhouseCompanyId,
          ]
        );

    } else {

      // =================================================
      // 👤 USUARIO NORMAL
      // COMPORTAMIENTO EXISTENTE SIN CAMBIOS
      // =================================================

      result =
        await pool.query(
          `
          SELECT DISTINCT ON (tn.id)

            tn.id,
            tn.status,
            tn.unlock_fee,
            tn.created_at,

            tr.origin,
            tr.destination,
            tr.quantity,
            tr.animal_type,
            tr.travel_date,
            tr.notes,

            tr.requester_company_id,

            tt.plate,
            tt.brand,
            tt.model,

            tg.id AS guide_id,

            (
              SELECT tracked_at
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS last_tracking,

            (
              SELECT latitude
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS current_lat,

            (
              SELECT longitude
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS current_lng

          FROM transport_negotiations tn

          JOIN transport_requests tr
            ON tn.request_id = tr.id

          JOIN transporter_trucks tt
            ON tn.truck_id = tt.id

          LEFT JOIN transport_guides tg
            ON tg.negotiation_id = tn.id

          WHERE
          (
            (
              tn.transporter_id = $1
              AND tn.hidden_by_transporter = false
            )

            OR

            (
              tn.requester_id = $1
              AND tn.hidden_by_requester = false
            )
          )

          AND tn.status IN (
            'paid',
            'trip_active',
            'loading_completed',
            'delivery_pending'
          )

          ORDER BY
            tn.id,
            tg.created_at DESC
          `,
          [
            userId,
          ]
        );
    }


    res.json(
      result.rows
    );


  } catch (error) {

    console.error(
      'GET MY TRIPS ERROR:',
      error
    );


    res.status(500).json({

      error:
        'Error obteniendo viajes',

    });
  }
};

const getMyIncomingTrips = async (req, res) => {

  try {

    const userId =
      req.user.user_id;


    const authCompanyId =
      req.user.company_id || null;


    // =====================================================
    // 🏭 VERIFICAR SI OPERA POR FRIGORÍFICO
    // =====================================================

    const slaughterhouseCompanyId =
      await getAuthenticatedSlaughterhouseCompanyId(
        userId,
        authCompanyId
      );


    let result;


    // =====================================================
    // 🏭 CAMIONES ENTRANTES DEL FRIGORÍFICO
    // =====================================================

    if (
      slaughterhouseCompanyId
    ) {

      result =
        await pool.query(
          `
          SELECT

            tn.id,
            tn.status,
            tn.price,
            tn.created_at,

            tn.request_id,

            tr.origin,
            tr.destination,
            tr.quantity,
            tr.animal_type,
            tr.requester_company_id,

            tt.id AS truck_id,
            tt.plate,
            tt.brand,
            tt.model,
            tt.capacity_large,
            tt.capacity_small,
            tt.has_trailer,
            tt.trailer_capacity,

            (
              SELECT latitude
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS current_lat,

            (
              SELECT longitude
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS current_lng,

            (
              SELECT speed
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS current_speed,

            (
              SELECT tracked_at
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS last_tracking

          FROM transport_negotiations tn

          INNER JOIN transport_requests tr
            ON tr.id = tn.request_id

          INNER JOIN transporter_trucks tt
            ON tt.id = tn.truck_id

          WHERE
            tr.requester_company_id = $1

            AND tn.status IN (
              'paid',
              'loading_completed',
              'trip_active',
              'in_trip',
              'delivery_pending'
            )

          ORDER BY tn.id DESC
          `,
          [
            slaughterhouseCompanyId,
          ]
        );


    } else {

      // =================================================
      // 👤 USUARIO NORMAL
      // COMPORTAMIENTO PERSONAL
      // =================================================

      result =
        await pool.query(
          `
          SELECT

            tn.id,
            tn.status,
            tn.price,
            tn.created_at,

            tn.request_id,

            tr.origin,
            tr.destination,
            tr.quantity,
            tr.animal_type,
            tr.requester_company_id,

            tt.id AS truck_id,
            tt.plate,
            tt.brand,
            tt.model,
            tt.capacity_large,
            tt.capacity_small,
            tt.has_trailer,
            tt.trailer_capacity,

            (
              SELECT latitude
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS current_lat,

            (
              SELECT longitude
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS current_lng,

            (
              SELECT speed
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS current_speed,

            (
              SELECT tracked_at
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS last_tracking

          FROM transport_negotiations tn

          INNER JOIN transport_requests tr
            ON tr.id = tn.request_id

          INNER JOIN transporter_trucks tt
            ON tt.id = tn.truck_id

          WHERE
            tr.user_id = $1

            AND tn.status IN (
              'paid',
              'loading_completed',
              'trip_active',
              'in_trip',
              'delivery_pending'
            )

          ORDER BY tn.id DESC
          `,
          [
            userId,
          ]
        );
    }


    res.json(
      result.rows
    );


  } catch (error) {

    console.error(
      'GET MY INCOMING TRIPS ERROR:',
      error
    );


    res.status(500).json({

      error:
        'Error obteniendo viajes entrantes',
    });
  }
};

const getMyOpenNegotiations = async (req, res) => {
  try {
    const userId = req.user.user_id;

    const result = await pool.query(
      `
      SELECT DISTINCT ON (tn.id)
        tn.id,
        tn.status,
        tn.created_at,

        tr.origin,
        tr.destination,
        tr.quantity,
        tr.animal_type,
        tr.travel_date,
        tr.notes,

        tt.plate,
        tt.brand,
        tt.model

      FROM transport_negotiations tn

      JOIN transport_requests tr
        ON tn.request_id = tr.id

      JOIN transporter_trucks tt
        ON tn.truck_id = tt.id

      WHERE
        tn.transporter_id = $1
        AND tn.hidden_by_transporter = false
      AND tn.status IN (
        'open',
        'payment_pending',
        'paid'
      )

      ORDER BY tn.id DESC
      `,
      [userId]
    );

    res.json(result.rows);

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: 'Error obteniendo negociaciones abiertas',
    });
  }
};

const getTripMapData = async (
  req,
  res
) => {
  try {
    const { negotiationId } =
      req.params;

    const userId =
      req.user.user_id;


    const authCompanyId =
      req.user.company_id || null;


    const access =
      await getTransportNegotiationAccess(
        negotiationId,
        userId,
        authCompanyId, true
      );


    if (
      !access.exists
    ) {

      return res
        .status(404)
        .json({

          error:
            'Negociación no encontrada',
        });
    }


    if (
      !access.allowed
    ) {

      return res
        .status(403)
        .json({

          error:
            'No autorizado',
        });
    }


    const negotiation =
      access.negotiation;

    if(access.isFleetAdmin && !access.isTransporter && !access.isRequesterSide &&
      !['paid','loading_completed','trip_active','in_trip','delivery_pending','delivered'].includes(negotiation.status))
      return res.status(403).json({error:'El seguimiento está disponible después de formalizar el viaje'});

    /// DESPACHO
    const dispatchResult =
        await pool.query(
            `
            SELECT id
            FROM transport_trip_events
            WHERE negotiation_id = $1
            AND event_type = 'dispatch'
            LIMIT 1
            `,
            [negotiationId]
        );

    negotiation.dispatch_exists =
        dispatchResult.rows.length > 0;

    /// MANIFIESTO
    const guideResult =
        await pool.query(
            `
            SELECT id
            FROM transport_guides
            WHERE negotiation_id = $1
            LIMIT 1
            `,
            [negotiationId]
        );

    negotiation.guide_exists =
        guideResult.rows.length > 0;

    /// ENTREGA
    const deliveryResult =
        await pool.query(
            `
            SELECT id
            FROM transport_delivery_reports
            WHERE negotiation_id = $1
            LIMIT 1
            `,
            [negotiationId]
        );

    negotiation.delivery_exists =
        deliveryResult.rows.length > 0;

    negotiation.is_requester =
      access.isRequesterSide === true;

        let route = null;
        let request = null;

        const requestResult =
          await pool.query(
            `
            SELECT *
            FROM transport_requests
            WHERE id = $1
            LIMIT 1
            `,
            [negotiation.request_id]
          );

        if (
          requestResult.rows.length > 0
        ) {

            request = requestResult.rows[0];
            if(!access.isRequesterSide && !['paid','loading_completed','trip_active','in_trip','delivery_pending','delivered'].includes(negotiation.status))
              request.contact_phone=null;

          if (
            request.approx_dropoff_saved_location_id
          ) {
            const routeResult =
              await pool.query(
                `
                SELECT *
                FROM transport_location_routes
                WHERE saved_location_id = $1
                ORDER BY id ASC
                LIMIT 1
                `,
                [
                  request.approx_dropoff_saved_location_id
                ]
              );

            if (
              routeResult.rows.length > 0
            ) {
              route = routeResult.rows[0];
            }
          }
        }

    console.log('');
    console.log('========================');
    console.log('TRIP MAP REQUEST');
    console.log('negotiationId:', negotiationId);
    console.log('========================');

    const trackingResult =
      await pool.query(
        `
        SELECT *
        FROM transport_trip_tracking
        WHERE negotiation_id = $1
        ORDER BY tracked_at ASC
        `,
        [negotiationId]
      );

    console.log('');
    console.log('========================');
    console.log('TRACKING ENCONTRADO');
    console.log(trackingResult.rows.length);

    console.log('========================');

      console.log('====================');

      console.log('====================');

      res.json({
        negotiation,
        request,
        route,
        tracking: trackingResult.rows,
      });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error:
          'Error obteniendo mapa del viaje',
    });
  }
};

const getGuideByNegotiation =
  async (req, res) => {

    try {

      const {
        negotiationId,
      } = req.params;


      const userId =
        req.user.user_id;


      const authCompanyId =
        req.user.company_id || null;


      const access =
        await getTransportNegotiationAccess(
          negotiationId,
          userId,
          authCompanyId
        );


      if (
        !access.exists
      ) {

        return res.status(404).json({

          error:
            'Negociación no encontrada',
        });
      }


      if (
        !access.allowed
      ) {

        return res.status(403).json({

          error:
            'No autorizado',
        });
      }


      const result =
        await pool.query(
          `
          SELECT *
          FROM transport_guides
          WHERE negotiation_id = $1
          LIMIT 1
          `,
          [
            negotiationId,
          ]
        );


      if (
        result.rows.length === 0
      ) {

        return res.status(404).json({

          error:
            'Guía no encontrada',
        });
      }


      res.json(
        result.rows[0]
      );


    } catch (error) {

      console.error(
        'GET GUIDE BY NEGOTIATION ERROR:',
        error
      );


      res.status(500).json({

        error:
          'Error obteniendo guía',
      });
    }
  };

const archiveTransportNegotiation =
  async (req, res) => {

    try {

      const userId =
        req.user.user_id;


      const {
        negotiation_id,
      } = req.body;


      const authCompanyId =
        req.user.company_id || null;


      // =====================================================
      // 🔐 VALIDAR ACCESO
      // =====================================================

      const access =
        await getTransportNegotiationAccess(
          negotiation_id,
          userId,
          authCompanyId
        );


      if (
        !access.exists
      ) {

        return res.status(404).json({

          error:
            'Negociación no encontrada',
        });
      }


      if (
        !access.allowed
      ) {

        return res.status(403).json({

          error:
            'No autorizado',
        });
      }


      const negotiation =
        access.negotiation;


      // =====================================================
      // 🚛 LADO CAMIONERO
      // =====================================================

      if (
        access.isTransporter
      ) {

        await pool.query(
          `
          UPDATE transport_negotiations

          SET hidden_by_transporter = true

          WHERE id = $1
          `,
          [
            negotiation_id,
          ]
        );
      }


      // =====================================================
      // 👤 / 🏭 LADO SOLICITANTE
      //
      // Para frigorífico este archivado es empresarial:
      // queda archivado para todos sus usuarios autorizados.
      // =====================================================

      if (
        access.isRequesterSide
      ) {

        await pool.query(
          `
          UPDATE transport_negotiations

          SET hidden_by_requester = true

          WHERE id = $1
          `,
          [
            negotiation_id,
          ]
        );
      }


      res.json({

        success: true,

        archived_as:
          access.isTransporter
            ? 'transporter'
            : 'requester',
      });


    } catch (error) {

      console.error(
        'ARCHIVE TRANSPORT NEGOTIATION ERROR:',
        error
      );


      res.status(500).json({

        error:
          'Error archivando negociación',
      });
    }
  };

const getMyTripsHistory =
  async (req, res) => {

    try {

      const userId =
        req.user.user_id;


      const authCompanyId =
        req.user.company_id || null;


      const slaughterhouseCompanyId =
        await getAuthenticatedSlaughterhouseCompanyId(
          userId,
          authCompanyId
        );


      let result;


      // =====================================================
      // 🏭 USUARIO OPERANDO POR FRIGORÍFICO
      // =====================================================

      if (
        slaughterhouseCompanyId
      ) {

        result =
          await pool.query(
            `
            SELECT DISTINCT ON (tn.id)

              tn.id,
              tn.status,
              tn.unlock_fee,
              tn.created_at,

              tr.origin,
              tr.destination,
              tr.quantity,
              tr.animal_type,
              tr.travel_date,
              tr.notes,

              tr.requester_company_id,

              tt.plate,
              tt.brand,
              tt.model,

              tg.id AS guide_id,

              dispatch_event.event_local_time
                AS dispatch_time,

              dispatch_event.signed_by
                AS sender_name,

              tdr.delivered_at,

              tdr.receiver_name,

              tg.driver_name,

              tvr.id AS review_id,

              tvr.rating

            FROM transport_negotiations tn

            JOIN transport_requests tr
              ON tn.request_id = tr.id

            JOIN transporter_trucks tt
              ON tn.truck_id = tt.id

            LEFT JOIN transport_guides tg
              ON tg.negotiation_id = tn.id

            LEFT JOIN transport_delivery_reports tdr
              ON tdr.negotiation_id = tn.id

            LEFT JOIN transport_trip_events dispatch_event
              ON dispatch_event.negotiation_id = tn.id
              AND dispatch_event.event_type = 'dispatch'

            LEFT JOIN transport_reviews tvr
              ON tvr.negotiation_id = tn.id

            WHERE
            (
              tn.transporter_id = $1

              OR

              tr.requester_company_id = $2
            )

            AND tn.status IN (
              'delivered',
              'cancelled'
            )

            ORDER BY
              tn.id,
              dispatch_event.event_local_time DESC NULLS LAST
            `,
            [
              userId,
              slaughterhouseCompanyId,
            ]
          );

      } else {

        // =================================================
        // 👤 USUARIO NORMAL
        // COMPORTAMIENTO EXISTENTE
        // =================================================

        result =
          await pool.query(
            `
            SELECT DISTINCT ON (tn.id)

              tn.id,
              tn.status,
              tn.unlock_fee,
              tn.created_at,

              tr.origin,
              tr.destination,
              tr.quantity,
              tr.animal_type,
              tr.travel_date,
              tr.notes,

              tr.requester_company_id,

              tt.plate,
              tt.brand,
              tt.model,

              tg.id AS guide_id,

              dispatch_event.event_local_time
                AS dispatch_time,

              dispatch_event.signed_by
                AS sender_name,

              tdr.delivered_at,

              tdr.receiver_name,

              tg.driver_name,

              tvr.id AS review_id,

              tvr.rating

            FROM transport_negotiations tn

            JOIN transport_requests tr
              ON tn.request_id = tr.id

            JOIN transporter_trucks tt
              ON tn.truck_id = tt.id

            LEFT JOIN transport_guides tg
              ON tg.negotiation_id = tn.id

            LEFT JOIN transport_delivery_reports tdr
              ON tdr.negotiation_id = tn.id

            LEFT JOIN transport_trip_events dispatch_event
              ON dispatch_event.negotiation_id = tn.id
              AND dispatch_event.event_type = 'dispatch'

            LEFT JOIN transport_reviews tvr
              ON tvr.negotiation_id = tn.id

            WHERE
            (
              tn.transporter_id = $1

              OR

              tn.requester_id = $1
            )

            AND tn.status IN (
              'delivered',
              'cancelled'
            )

            ORDER BY
              tn.id,
              dispatch_event.event_local_time DESC NULLS LAST
            `,
            [
              userId,
            ]
          );
      }


      res.json(
        result.rows
      );


    } catch (error) {

      console.error(
        'GET MY TRIPS HISTORY ERROR:',
        error
      );


      res.status(500).json({

        error:
          'Error obteniendo historial',
      });
    }
  };

const getRequesterTripsHistory =
  async (req, res) => {

    try {

      const userId =
        req.user.user_id;


      const authCompanyId =
        req.user.company_id || null;


      const slaughterhouseCompanyId =
        await getAuthenticatedSlaughterhouseCompanyId(
          userId,
          authCompanyId
        );


      let result;


      // =====================================================
      // 🏭 HISTORIAL DEL FRIGORÍFICO
      // =====================================================

      if (
        slaughterhouseCompanyId
      ) {

        result =
          await pool.query(
            `
            SELECT

              tn.id,
              tn.status,
              tn.created_at,

              tr.origin,
              tr.destination,
              tr.quantity,
              tr.animal_type,

              tr.requester_company_id,

              tt.plate,
              tt.brand,
              tt.model,

              tg.id AS guide_id,

              dispatch_event.event_local_time
                AS dispatch_time,

              dispatch_event.signed_by
                AS sender_name,

              tdr.delivered_at,

              tdr.receiver_name,

              tg.driver_name,

              tvr.id AS review_id,

              tvr.rating

            FROM transport_negotiations tn

            JOIN transport_requests tr
              ON tn.request_id = tr.id

            JOIN transporter_trucks tt
              ON tn.truck_id = tt.id

            LEFT JOIN transport_guides tg
              ON tg.negotiation_id = tn.id

            LEFT JOIN transport_delivery_reports tdr
              ON tdr.negotiation_id = tn.id

            LEFT JOIN transport_trip_events dispatch_event
              ON dispatch_event.negotiation_id = tn.id
              AND dispatch_event.event_type = 'dispatch'

            LEFT JOIN transport_reviews tvr
              ON tvr.negotiation_id = tn.id

            WHERE
              tr.requester_company_id = $1

              AND tn.status = 'delivered'

            ORDER BY tn.id DESC
            `,
            [
              slaughterhouseCompanyId,
            ]
          );

      } else {

        // =================================================
        // 👤 HISTORIAL PERSONAL NORMAL
        // =================================================

        result =
          await pool.query(
            `
            SELECT

              tn.id,
              tn.status,
              tn.created_at,

              tr.origin,
              tr.destination,
              tr.quantity,
              tr.animal_type,

              tr.requester_company_id,

              tt.plate,
              tt.brand,
              tt.model,

              tg.id AS guide_id,

              dispatch_event.event_local_time
                AS dispatch_time,

              dispatch_event.signed_by
                AS sender_name,

              tdr.delivered_at,

              tdr.receiver_name,

              tg.driver_name,

              tvr.id AS review_id,

              tvr.rating

            FROM transport_negotiations tn

            JOIN transport_requests tr
              ON tn.request_id = tr.id

            JOIN transporter_trucks tt
              ON tn.truck_id = tt.id

            LEFT JOIN transport_guides tg
              ON tg.negotiation_id = tn.id

            LEFT JOIN transport_delivery_reports tdr
              ON tdr.negotiation_id = tn.id

            LEFT JOIN transport_trip_events dispatch_event
              ON dispatch_event.negotiation_id = tn.id
              AND dispatch_event.event_type = 'dispatch'

            LEFT JOIN transport_reviews tvr
              ON tvr.negotiation_id = tn.id

            WHERE
              tn.requester_id = $1

              AND tn.status = 'delivered'

            ORDER BY tn.id DESC
            `,
            [
              userId,
            ]
          );
      }


      res.json(
        result.rows
      );


    } catch (error) {

      console.error(
        'GET REQUESTER TRIPS HISTORY ERROR:',
        error
      );


      res.status(500).json({

        error:
          'Error obteniendo historial del ganadero',
      });
    }
  };


const createTransportReview = async (
  req,
  res
) => {

  try {

    const userId =
      req.user.user_id;


    const {
      negotiation_id,
      rating,
      comment,
    } = req.body;


    const authCompanyId =
      req.user.company_id || null;


    // =====================================================
    // 🔐 VALIDAR ACCESO A LA NEGOCIACIÓN
    // =====================================================

    const access =
      await getTransportNegotiationAccess(
        negotiation_id,
        userId,
        authCompanyId
      );


    if (
      !access.exists
    ) {

      return res.status(404).json({

        error:
          'Viaje no válido',
      });
    }


    const negotiation =
      access.negotiation;


    // =====================================================
    // ✅ SOLO VIAJES ENTREGADOS
    // =====================================================

    if (
      negotiation.status !== 'delivered'
    ) {

      return res.status(400).json({

        error:
          'El viaje todavía no ha sido entregado',
      });
    }


    // =====================================================
    // 👤 / 🏭 SOLO LADO CONTRATANTE
    // =====================================================

    if (
      !access.isRequesterSide
    ) {

      return res.status(403).json({

        error:
          'Solo el contratante puede calificar',
      });
    }


    // =====================================================
    // ⭐ UNA SOLA CALIFICACIÓN POR VIAJE
    // =====================================================

    const existing =
      await pool.query(
        `
        SELECT id
        FROM transport_reviews
        WHERE negotiation_id = $1
        LIMIT 1
        `,
        [
          negotiation_id,
        ]
      );


    if (
      existing.rows.length > 0
    ) {

      return res.status(400).json({

        error:
          'Este viaje ya fue calificado',
      });
    }


    // =====================================================
    // ⭐ GUARDAR CALIFICACIÓN
    //
    // requester_id = usuario que realmente calificó
    // =====================================================

    const result =
      await pool.query(
        `
        INSERT INTO transport_reviews (
          negotiation_id,
          requester_id,
          transporter_id,
          rating,
          comment
        )
        VALUES ($1,$2,$3,$4,$5)
        RETURNING *
        `,
        [
          negotiation_id,
          userId,
          negotiation.transporter_id,
          rating,
          comment || null,
        ]
      );


    res.json(
      result.rows[0]
    );


  } catch (error) {

    console.error(
      'CREATE TRANSPORT REVIEW ERROR:',
      error
    );


    res.status(500).json({

      error:
        'Error creando calificación',
    });
  }
};

const getMyRatings = async (
  req,
  res
) => {
  try {

    const userId =
      req.user.user_id;

    const result =
      await pool.query(
        `
        SELECT
          tr.id,
          tr.rating,
          tr.comment,
          tr.created_at,

          tn.id AS negotiation_id,

          req.origin,
          req.destination,
          req.quantity,
          req.animal_type,

          truck.plate

        FROM transport_reviews tr

        JOIN transport_negotiations tn
          ON tn.id = tr.negotiation_id

        JOIN transport_requests req
          ON req.id = tn.request_id

        LEFT JOIN transporter_trucks truck
          ON truck.id = tn.truck_id

        WHERE tr.transporter_id = $1

        ORDER BY tr.created_at DESC
        `,
        [userId]
      );

    res.json(
      result.rows,
    );

  } catch (error) {

    console.error(error);

    res.status(500).json({
      error:
        'Error obteniendo calificaciones',
    });

  }
};

const getTransportDashboard =
  async (req, res) => {

    try {

      const userId =
        req.user.user_id;

      const authCompanyId =
        req.user.company_id || null;


      // =====================================================
      // 🏭 VERIFICAR CONTEXTO FRIGORÍFICO
      // =====================================================

      const slaughterhouseCompanyId =
        await getAuthenticatedSlaughterhouseCompanyId(
          userId,
          authCompanyId
        );


      // =====================================================
      // 🚛 CAMIONES PROPIOS DEL USUARIO
      // =====================================================

      const truckRes =
        await pool.query(
          `
          SELECT COUNT(*)::int AS total
          FROM transporter_trucks
          WHERE user_id = $1
            AND is_active = true
          `,
          [
            userId,
          ]
        );


      // =====================================================
      // 🚛 VIAJES QUE EL USUARIO CONDUCE
      // SIEMPRE PERSONALES
      // =====================================================

      const drivingTripsRes =
        await pool.query(
          `
          SELECT COUNT(*)::int AS total
          FROM transport_negotiations
          WHERE transporter_id = $1
            AND status IN (
              'trip_active',
              'in_trip',
              'delivery_pending'
            )
          `,
          [
            userId,
          ]
        );


      let activeTripsRes;
      let historyRes;


      // =====================================================
      // 🏭 DASHBOARD DEL FRIGORÍFICO
      // =====================================================

      if (
        slaughterhouseCompanyId
      ) {

        activeTripsRes =
          await pool.query(
            `
            SELECT
              COUNT(DISTINCT tn.id)::int AS total

            FROM transport_negotiations tn

            JOIN transport_requests tr
              ON tr.id = tn.request_id

            WHERE
            (
              tn.transporter_id = $1

              OR

              tr.requester_company_id = $2
            )

            AND tn.status IN (
              'trip_active',
              'in_trip',
              'delivery_pending'
            )
            `,
            [
              userId,
              slaughterhouseCompanyId,
            ]
          );


        historyRes =
          await pool.query(
            `
            SELECT
              COUNT(DISTINCT tn.id)::int AS total

            FROM transport_negotiations tn

            JOIN transport_requests tr
              ON tr.id = tn.request_id

            WHERE
            (
              tn.transporter_id = $1

              OR

              tr.requester_company_id = $2
            )

            AND tn.status IN (
              'delivered',
              'cancelled'
            )
            `,
            [
              userId,
              slaughterhouseCompanyId,
            ]
          );

      } else {

        // =================================================
        // 👤 DASHBOARD NORMAL
        // =================================================

        activeTripsRes =
          await pool.query(
            `
            SELECT COUNT(*)::int AS total

            FROM transport_negotiations

            WHERE
            (
              transporter_id = $1
              OR requester_id = $1
            )

            AND status IN (
              'trip_active',
              'in_trip',
              'delivery_pending'
            )
            `,
            [
              userId,
            ]
          );


        historyRes =
          await pool.query(
            `
            SELECT COUNT(*)::int AS total

            FROM transport_negotiations

            WHERE
            (
              transporter_id = $1
              OR requester_id = $1
            )

            AND status IN (
              'delivered',
              'cancelled'
            )
            `,
            [
              userId,
            ]
          );
      }


      res.json({

        trucks:
          truckRes.rows[0].total,

        active_trips:
          activeTripsRes.rows[0].total,

        driving_trips:
          drivingTripsRes.rows[0].total,

        history:
          historyRes.rows[0].total,
      });


    } catch (error) {

      console.error(
        'GET TRANSPORT DASHBOARD ERROR:',
        error
      );


      res.status(500).json({

        error:
          'Error obteniendo dashboard',
      });
    }
  };

const rejectTransportRequest =
  async (req, res) => {
    try {
      const transporterId =
        req.user.user_id;

      const { request_id } =
        req.body;

      const requestRes =
        await pool.query(
          `
          SELECT id
          FROM transport_requests
          WHERE id = $1
          AND status = 'open'
          LIMIT 1
          `,
          [request_id]
        );

      if (
        requestRes.rows.length === 0
      ) {
        return res.status(404).json({
          error:
            'Solicitud no disponible',
        });
      }

      await pool.query(
        `
        INSERT INTO transport_request_rejections (
          request_id,
          transporter_id
        )
        VALUES ($1,$2)
        ON CONFLICT (
          request_id,
          transporter_id
        )
        DO NOTHING
        `,
        [
          request_id,
          transporterId,
        ]
      );

      res.json({
        success: true,
      });

    } catch (error) {
      console.error(error);

      res.status(500).json({
        error:
          'Error rechazando solicitud',
      });
    }
  };

const cancelTransportRequest =
  async (req, res) => {

    try {

      const userId =
        req.user.user_id;


      const {
        request_id,
      } = req.body;


      const authCompanyId =
        req.user.company_id || null;


      // =====================================================
      // 🔐 VALIDAR ACCESO A LA SOLICITUD
      // =====================================================

      const access =
        await getTransportRequestAccess(
          request_id,
          userId,
          authCompanyId
        );


      if (
        !access.exists
      ) {

        return res.status(404).json({

          error:
            'Solicitud no encontrada',
        });
      }


      const request =
        access.request;


      // =====================================================
      // 👤 / 🏭 SOLO EL LADO SOLICITANTE
      //
      // El camionero puede tener acceso a la solicitud
      // para verla, pero NO puede cancelarla.
      // =====================================================

      const isRequesterSide =
        access.isOwner ||
        access.isSlaughterhouseRequester;


      if (
        !isRequesterSide
      ) {

        return res.status(403).json({

          error:
            'No autorizado',
        });
      }


      // =====================================================
      // 🚫 SOLO SE CANCELA ANTES DE ACEPTAR UNA PROPUESTA
      // =====================================================

      if (
        request.status !== 'open'
      ) {

        return res.status(400).json({

          error:
            'Esta solicitud ya no puede ser cancelada',
        });
      }


      // =====================================================
      // 🔄 TRANSACCIÓN
      // =====================================================

      const client =
        await pool.connect();


      try {

        await client.query(
          'BEGIN'
        );


        // =================================================
        // ❌ CANCELAR SOLICITUD
        // =================================================

        await client.query(
          `
          UPDATE transport_requests

          SET status = 'cancelled'

          WHERE id = $1
            AND status = 'open'
          `,
          [
            request_id,
          ]
        );


        // =================================================
        // ❌ CANCELAR PROPUESTAS ABIERTAS
        // =================================================

        await client.query(
          `
          UPDATE transport_negotiations

          SET status = 'cancelled'

          WHERE request_id = $1
            AND status = 'open'
          `,
          [
            request_id,
          ]
        );


        await client.query(
          'COMMIT'
        );


      } catch (transactionError) {

        await client.query(
          'ROLLBACK'
        );

        throw transactionError;


      } finally {

        client.release();
      }


      res.json({

        success: true,
      });


    } catch (error) {

      console.error(
        'CANCEL TRANSPORT REQUEST ERROR:',
        error
      );


      res.status(500).json({

        error:
          'Error cancelando solicitud',
      });
    }
  };

const createSavedLocation = async (req, res) => {
  try {
    const userId = Number(req.user.user_id);
    const authCompanyId =
      req.user.company_id
        ? Number(req.user.company_id)
        : null;

    const {
      name,
      type,
      latitude,
      longitude,
      notes,
      slaughterhouse_estate_id,
      is_primary,
      corporate,
    } = req.body;

    const cleanName =
      name?.toString().trim() || '';

    const lat =
      latitude === null ||
      latitude === undefined ||
      latitude === ''
        ? null
        : Number(latitude);

    const lng =
      longitude === null ||
      longitude === undefined ||
      longitude === ''
        ? null
        : Number(longitude);

    if (!cleanName) {
      return res.status(400).json({
        error: 'El nombre de la ubicación es obligatorio',
      });
    }

    if (
      lat === null ||
      lng === null ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      return res.status(400).json({
        error: 'Coordenadas inválidas',
      });
    }

    const wantsCorporate =
      corporate === true ||
      corporate === 'true' ||
      slaughterhouse_estate_id !== null &&
        slaughterhouse_estate_id !== undefined;

    let companyId = null;
    let estateId = null;

    // =====================================================
    // UBICACIÓN CORPORATIVA FRIGORÍFICO
    // =====================================================

    if (wantsCorporate) {
      if (!authCompanyId) {
        return res.status(403).json({
          error:
            'No existe una empresa autenticada para crear una ubicación corporativa',
        });
      }

      const companyResult =
        await pool.query(
          `
          SELECT c.id
          FROM user_companies uc
          JOIN companies c
            ON c.id = uc.company_id
          WHERE
            uc.user_id = $1
            AND uc.company_id = $2
            AND uc.company_status = 'approved'
            AND c.company_type = 'slaughterhouse'
            AND c.is_active = true
          LIMIT 1
          `,
          [
            userId,
            authCompanyId,
          ]
        );

      if (
        companyResult.rows.length === 0
      ) {
        return res.status(403).json({
          error:
            'El usuario no pertenece a un frigorífico autorizado',
        });
      }

      companyId =
        companyResult.rows[0].id;

      if (
        slaughterhouse_estate_id !== null &&
        slaughterhouse_estate_id !== undefined &&
        slaughterhouse_estate_id !== ''
      ) {
        estateId =
          Number(
            slaughterhouse_estate_id
          );

        if (
          !Number.isInteger(estateId) ||
          estateId <= 0
        ) {
          return res.status(400).json({
            error:
              'ID de hacienda inválido',
          });
        }

        const estateResult =
          await pool.query(
            `
            SELECT id
            FROM slaughterhouse_estates
            WHERE
              id = $1
              AND company_id = $2
              AND is_active = true
            LIMIT 1
            `,
            [
              estateId,
              companyId,
            ]
          );

        if (
          estateResult.rows.length === 0
        ) {
          return res.status(404).json({
            error:
              'La hacienda no pertenece al frigorífico',
          });
        }
      }
    }

    const primary =
      is_primary === true ||
      is_primary === 'true';

    // =====================================================
    // SI SERÁ PRINCIPAL, QUITAR PRINCIPAL ANTERIOR
    // =====================================================

    if (
      primary &&
      companyId &&
      estateId
    ) {
      await pool.query(
        `
        UPDATE transport_saved_locations
        SET is_primary = false
        WHERE
          company_id = $1
          AND slaughterhouse_estate_id = $2
          AND is_primary = true
        `,
        [
          companyId,
          estateId,
        ]
      );
    }

    const result =
      await pool.query(
        `
        INSERT INTO transport_saved_locations (
          user_id,
          company_id,
          slaughterhouse_estate_id,
          name,
          type,
          latitude,
          longitude,
          notes,
          is_primary
        )
        VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9
        )
        RETURNING *
        `,
        [
          userId,
          companyId,
          estateId,
          cleanName,
          type || 'custom',
          lat,
          lng,
          notes?.toString().trim() || null,
          primary,
        ]
      );

    return res.status(201).json(
      result.rows[0]
    );
  } catch (error) {
    console.error(
      'CREATE SAVED LOCATION ERROR:',
      error
    );

    return res.status(500).json({
      error:
        'Error guardando ubicación',
    });
  }
};

const getMySavedLocations = async (
  req,
  res
) => {
  try {
    const userId =
      Number(req.user.user_id);

    const authCompanyId =
      req.user.company_id
        ? Number(req.user.company_id)
        : null;

    let corporateCompanyId = null;

    if (authCompanyId) {
      const companyResult =
        await pool.query(
          `
          SELECT c.id
          FROM user_companies uc
          JOIN companies c
            ON c.id = uc.company_id
          WHERE
            uc.user_id = $1
            AND uc.company_id = $2
            AND uc.company_status = 'approved'
            AND c.company_type = 'slaughterhouse'
            AND c.is_active = true
          LIMIT 1
          `,
          [
            userId,
            authCompanyId,
          ]
        );

      if (
        companyResult.rows.length > 0
      ) {
        corporateCompanyId =
          companyResult.rows[0].id;
      }
    }

    const result =
      await pool.query(
        `
        SELECT
          tsl.*,

          CASE
            WHEN tsl.company_id IS NOT NULL
              THEN true
            ELSE false
          END AS is_corporate,

          se.name
            AS estate_name,

          (
            SELECT COUNT(*)::integer
            FROM transport_location_routes tlr
            WHERE
              tlr.saved_location_id =
                tsl.id
          )
            AS routes_count

        FROM transport_saved_locations tsl

        LEFT JOIN slaughterhouse_estates se
          ON se.id =
            tsl.slaughterhouse_estate_id

        WHERE
          tsl.user_id = $1
          OR (
            $2::integer IS NOT NULL
            AND tsl.company_id = $2
          )

        ORDER BY
          CASE
            WHEN tsl.company_id IS NOT NULL
              THEN 0
            ELSE 1
          END,
          tsl.name ASC
        `,
        [
          userId,
          corporateCompanyId,
        ]
      );

    return res.json(
      result.rows
    );
  } catch (error) {
    console.error(
      'GET SAVED LOCATIONS ERROR:',
      error
    );

    return res.status(500).json({
      error:
        'Error cargando ubicaciones',
    });
  }
};

const deleteSavedLocation = async (
  req,
  res
) => {
  try {
    const userId = req.user.user_id;
    const { id } = req.params;

    await pool.query(
      `
      DELETE FROM transport_saved_locations
      WHERE id = $1
      AND user_id = $2
      `,
      [id, userId]
    );

    res.json({
      success: true,
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error:
          'Error eliminando ubicación',
    });
  }
};

function generateShareToken() {

  const chars =
      'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  let token = 'PG';

  for (let i = 0; i < 6; i++) {

    token += chars[
      Math.floor(
        Math.random() * chars.length
      )
    ];

  }

  return token;

}

const shareLocation = async (
  req,
  res
) => {
  try {
    const userId =
      Number(req.user.user_id);

    const authCompanyId =
      req.user.company_id
        ? Number(req.user.company_id)
        : null;

    const {
      saved_location_id,
      share_message,
    } = req.body;

    const savedLocationId =
      Number(saved_location_id);

    if (
      !Number.isInteger(savedLocationId) ||
      savedLocationId <= 0
    ) {
      return res.status(400).json({
        error:
          'ID de ubicación inválido',
      });
    }

    // =====================================================
    // UBICACIÓN ACCESIBLE
    //
    // 1. Personal del propio usuario
    // 2. Corporativa de la empresa activa del frigorífico
    // =====================================================

    const location =
      await pool.query(
        `
        SELECT
          tsl.*
        FROM transport_saved_locations tsl
        WHERE
          tsl.id = $1
          AND (
            (
              tsl.user_id = $2
              AND tsl.company_id IS NULL
            )
            OR
            (
              $3::integer IS NOT NULL
              AND tsl.company_id = $3
              AND EXISTS (
                SELECT 1
                FROM user_companies uc
                JOIN companies c
                  ON c.id = uc.company_id
                WHERE
                  uc.user_id = $2
                  AND uc.company_id = tsl.company_id
                  AND uc.company_status = 'approved'
                  AND c.company_type = 'slaughterhouse'
                  AND c.is_active = true
              )
            )
          )
        LIMIT 1
        `,
        [
          savedLocationId,
          userId,
          authCompanyId,
        ]
      );

    if (
      location.rows.length === 0
    ) {
      return res.status(404).json({
        error:
          'Ubicación no encontrada o sin acceso',
      });
    }

    // =====================================================
    // INVALIDAR CÓDIGOS ANTERIORES ACTIVOS
    // =====================================================

    await pool.query(
      `
      UPDATE transport_location_share_tokens
      SET expires_at = NOW()
      WHERE saved_location_id = $1
        AND expires_at > NOW()
      `,
      [
        savedLocationId,
      ]
    );

    let token;
    let exists = true;

    while (exists) {
      token =
        generateShareToken();

      const verify =
        await pool.query(
          `
          SELECT id
          FROM transport_location_share_tokens
          WHERE share_token = $1
          `,
          [token]
        );

      exists =
        verify.rows.length > 0;
    }

    const expires =
      new Date(
        Date.now() +
          48 * 60 * 60 * 1000
      );

    await pool.query(
      `
      INSERT INTO transport_location_share_tokens (
        saved_location_id,
        created_by,
        share_token,
        expires_at,
        share_message
      )
      VALUES (
        $1,
        $2,
        $3,
        $4,
        $5
      )
      `,
      [
        savedLocationId,
        userId,
        token,
        expires,
        share_message
          ?.toString()
          .trim() || null,
      ]
    );

    const routesResult =
      await pool.query(
        `
        SELECT COUNT(*)::integer
          AS routes_count
        FROM transport_location_routes
        WHERE saved_location_id = $1
        `,
        [
          savedLocationId,
        ]
      );

    return res.json({
      success: true,

      token,

      expires_at:
        expires,

      location_name:
        location.rows[0].name,

      message:
        share_message
          ?.toString()
          .trim() || '',

      routes_count:
        routesResult.rows[0]
          ?.routes_count ?? 0,

      is_corporate:
        location.rows[0]
          .company_id !== null,
    });
  } catch (error) {
    console.error(
      'SHARE LOCATION ERROR:',
      error
    );

    return res.status(500).json({
      error:
        'Error compartiendo ubicación',
    });
  }
};

const importLocation = async (
  req,
  res
) => {

  const client =
    await pool.connect();

  try {

    await client.query('BEGIN');

    const userId =
      Number(req.user.user_id);

    const authCompanyId =
      req.user.company_id
        ? Number(req.user.company_id)
        : null;

    const {
      token,
      corporate,
      slaughterhouse_estate_id,
    } = req.body;

    const cleanToken =
      token
        ?.toString()
        .trim()
        .toUpperCase();

    if (!cleanToken) {

      await client.query(
        'ROLLBACK'
      );

      return res.status(400).json({
        error:
          'El código es obligatorio',
      });

    }

    const wantsCorporate =
      corporate === true ||
      corporate === 'true';

    let companyId = null;
    let estateId = null;

    // =====================================================
    // IMPORTACIÓN CORPORATIVA
    //
    // Solamente disponible para un usuario perteneciente
    // a un frigorífico activo.
    // =====================================================

    if (wantsCorporate) {

      if (!authCompanyId) {

        await client.query(
          'ROLLBACK'
        );

        return res.status(403).json({
          error:
            'No existe una empresa autenticada para importar esta ubicación',
        });

      }

      const companyResult =
        await client.query(

          `
          SELECT
            c.id

          FROM user_companies uc

          JOIN companies c
            ON c.id = uc.company_id

          WHERE
            uc.user_id = $1

            AND uc.company_id = $2

            AND uc.company_status =
              'approved'

            AND c.company_type =
              'slaughterhouse'

            AND c.is_active = true

          LIMIT 1
          `,

          [
            userId,
            authCompanyId,
          ]

        );

      if (
        companyResult.rows.length === 0
      ) {

        await client.query(
          'ROLLBACK'
        );

        return res.status(403).json({
          error:
            'El usuario no pertenece a un frigorífico autorizado',
        });

      }

      companyId =
        companyResult.rows[0].id;

      // ===================================================
      // HACIENDA OPCIONAL
      // ===================================================

      if (
        slaughterhouse_estate_id !==
          null &&
        slaughterhouse_estate_id !==
          undefined &&
        slaughterhouse_estate_id !== ''
      ) {

        estateId =
          Number(
            slaughterhouse_estate_id
          );

        if (
          !Number.isInteger(
            estateId
          ) ||
          estateId <= 0
        ) {

          await client.query(
            'ROLLBACK'
          );

          return res.status(400).json({
            error:
              'ID de hacienda inválido',
          });

        }

        const estateResult =
          await client.query(

            `
            SELECT id

            FROM slaughterhouse_estates

            WHERE
              id = $1

              AND company_id = $2

              AND is_active = true

            LIMIT 1
            `,

            [
              estateId,
              companyId,
            ]

          );

        if (
          estateResult.rows.length === 0
        ) {

          await client.query(
            'ROLLBACK'
          );

          return res.status(404).json({
            error:
              'La hacienda no pertenece al frigorífico',
          });

        }

      }

    }

    // =====================================================
    // LEER TOKEN
    // =====================================================

    const tokenRes =
      await client.query(

        `
        SELECT *

        FROM transport_location_share_tokens

        WHERE
          share_token = $1

        LIMIT 1
        `,

        [
          cleanToken,
        ]

      );

    if (
      tokenRes.rows.length === 0
    ) {

      await client.query(
        'ROLLBACK'
      );

      return res.status(404).json({
        error:
          'Token no encontrado',
      });

    }

    const share =
      tokenRes.rows[0];

    if (
      new Date() >
      new Date(
        share.expires_at
      )
    ) {

      await client.query(
        'ROLLBACK'
      );

      return res.status(400).json({
        error:
          'Este token expiró',
      });

    }

    if (
      share.times_used >=
      share.max_uses
    ) {

      await client.query(
        'ROLLBACK'
      );

      return res.status(400).json({
        error:
          'Este token ya fue utilizado',
      });

    }

    // =====================================================
    // UBICACIÓN ORIGINAL
    // =====================================================

    const locationRes =
      await client.query(

        `
        SELECT *

        FROM transport_saved_locations

        WHERE
          id = $1

        LIMIT 1
        `,

        [
          share.saved_location_id,
        ]

      );

    if (
      locationRes.rows.length === 0
    ) {

      await client.query(
        'ROLLBACK'
      );

      return res.status(404).json({
        error:
          'Ubicación no encontrada',
      });

    }

    const location =
      locationRes.rows[0];

    // =====================================================
    // EVITAR DUPLICADO
    //
    // PERSONAL:
    // misma ubicación dentro de la cuenta del usuario.
    //
    // CORPORATIVA:
    // misma ubicación dentro del frigorífico.
    // =====================================================

    let duplicate;

    if (companyId) {

      duplicate =
        await client.query(

          `
          SELECT id

          FROM transport_saved_locations

          WHERE
            company_id = $1

            AND latitude = $2

            AND longitude = $3

          LIMIT 1
          `,

          [
            companyId,
            location.latitude,
            location.longitude,
          ]

        );

    } else {

      duplicate =
        await client.query(

          `
          SELECT id

          FROM transport_saved_locations

          WHERE
            user_id = $1

            AND company_id IS NULL

            AND latitude = $2

            AND longitude = $3

          LIMIT 1
          `,

          [
            userId,
            location.latitude,
            location.longitude,
          ]

        );

    }

    if (
      duplicate.rows.length > 0
    ) {

      await client.query(
        'ROLLBACK'
      );

      return res.status(400).json({
        error:
          companyId
            ? 'El frigorífico ya tiene esta ubicación'
            : 'Ya tienes esta ubicación guardada',
      });

    }

    // =====================================================
    // COPIAR UBICACIÓN
    // =====================================================

    const importedAsPrimary =
      companyId !== null &&
      estateId !== null;

    // =====================================================
    // SI SE IMPORTA PARA UNA HACIENDA DEL FRIGORÍFICO,
    // ESTE SERÁ SU ACCESO PRINCIPAL.
    //
    // Quitar principal anterior de esa misma hacienda.
    // =====================================================

    if (importedAsPrimary) {

      await client.query(

        `
        UPDATE transport_saved_locations

        SET
          is_primary = false

        WHERE
          company_id = $1

          AND slaughterhouse_estate_id = $2

          AND is_primary = true
        `,

        [
          companyId,
          estateId,
        ]

      );

    }

    const newLocation =
      await client.query(

        `
        INSERT INTO transport_saved_locations (

          user_id,
          company_id,
          slaughterhouse_estate_id,
          name,
          type,
          latitude,
          longitude,
          notes,
          is_primary

        )

        VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9
        )

        RETURNING *
        `,

        [
          userId,
          companyId,
          estateId,
          location.name,
          location.type,
          location.latitude,
          location.longitude,
          location.notes,
          importedAsPrimary,
        ]

      );

    // =====================================================
    // ACTUALIZAR UBICACIÓN GENERAL DE LA HACIENDA
    //
    // En frigorifico  manejamos un acceso principal.
    // Las coordenadas importadas pasan también a ser las
    // coordenadas operativas de la Hacienda.
    // =====================================================

    if (importedAsPrimary) {

      await client.query(

        `
        UPDATE slaughterhouse_estates

        SET
          lat = $1,
          lng = $2

        WHERE
          id = $3

          AND company_id = $4
        `,

        [
          location.latitude,
          location.longitude,
          estateId,
          companyId,
        ]

      );

    }

    // =====================================================
    // COPIAR TODAS LAS RUTAS
    // =====================================================

    const routes =
      await client.query(

        `
        SELECT *

        FROM transport_location_routes

        WHERE
          saved_location_id = $1

        ORDER BY
          created_at ASC
        `,

        [
          share.saved_location_id,
        ]

      );

    for (
      const route
      of routes.rows
    ) {

      await client.query(

        `
        INSERT INTO transport_location_routes (

          saved_location_id,
          name,
          route_type,
          route_points,
          distance_km,
          duration_minutes

        )

        VALUES (
          $1,$2,$3,$4,$5,$6
        )
        `,

        [
          newLocation.rows[0].id,
          route.name,
          route.route_type,
          JSON.stringify(
            route.route_points
          ),
          route.distance_km,
          route.duration_minutes,
        ]

      );

    }

    // =====================================================
    // CONSUMIR TOKEN
    // =====================================================

    const updateToken =
      await client.query(

        `
        UPDATE transport_location_share_tokens

        SET
          times_used =
            times_used + 1,

          used_by = $1,

          used_at = NOW()

        WHERE
          id = $2

          AND times_used <
            max_uses

        RETURNING id
        `,

        [
          userId,
          share.id,
        ]

      );

    if (
      updateToken.rows.length === 0
    ) {

      throw new Error(
        'Token ya utilizado'
      );

    }

    await client.query(
      'COMMIT'
    );

    return res.json({

      success: true,

      location:
        newLocation.rows[0],

      imported_routes:
        routes.rows.length,

      is_corporate:
        companyId !== null,

      company_id:
        companyId,

      slaughterhouse_estate_id:
        estateId,

    });

  } catch (error) {

    await client.query(
      'ROLLBACK'
    );

    console.error(
      'IMPORT LOCATION ERROR:',
      error
    );

    return res.status(500).json({
      error:
        error.message ===
        'Token ya utilizado'
          ? 'Este token ya fue utilizado'
          : 'Error importando ubicación',
    });

  } finally {

    client.release();

  }

};

const createLocationRoute = async (req, res) => {

  try {

    const {

      client_route_id,

      existing_route_id,

      saved_location_id,

      name,

      route_type,

      route_points,

      distance_km,

      duration_minutes,

    } = req.body;

    // =====================================================
    // SI ESTAMOS REHACIENDO / EDITANDO UNA RUTA EXISTENTE
    // ACTUALIZAR ESA MISMA FILA.
    // =====================================================

    if (
      existing_route_id !== null &&
      existing_route_id !== undefined &&
      existing_route_id !== ''
    ) {

      const existingRouteId =
        Number(existing_route_id);

      if (
        !Number.isInteger(
          existingRouteId
        ) ||
        existingRouteId <= 0
      ) {

        return res.status(400).json({

          error:
            'ID de ruta existente inválido',

        });

      }

      const updated =
        await pool.query(

          `
          UPDATE transport_location_routes

          SET
            name = $1,
            route_type = $2,
            route_points = $3,
            distance_km = $4,
            duration_minutes = $5

          WHERE
            id = $6

            AND saved_location_id = $7

          RETURNING *
          `,

          [

            name,

            route_type,

            route_points,

            distance_km,

            duration_minutes,

            existingRouteId,

            saved_location_id,

          ]

        );

      if (
        updated.rows.length === 0
      ) {

        return res.status(404).json({

          error:
            'La ruta existente no fue encontrada para esta ubicación',

        });

      }

      return res.json(
        updated.rows[0]
      );

    }

    // =====================================================
    // RUTA NUEVA
    // =====================================================

    const result =
      await pool.query(

        `
        INSERT INTO transport_location_routes (

          client_route_id,

          saved_location_id,

          name,

          route_type,

          route_points,

          distance_km,

          duration_minutes

        )

        VALUES ($1,$2,$3,$4,$5,$6,$7)

        ON CONFLICT (client_route_id)

        DO UPDATE SET

          client_route_id =
            EXCLUDED.client_route_id

        RETURNING *
        `,

        [

          client_route_id ?? null,

          saved_location_id,

          name,

          route_type,

          route_points,

          distance_km,

          duration_minutes,

        ]

      );

    res.json(
      result.rows[0]
    );

  } catch (error) {

    console.error(error);

    res.status(500).json({

      error:
        'Error creando ruta',

    });

  }

};

const getLocationRoutes = async (
  req,
  res
) => {
  try {
    const userId =
      Number(req.user.user_id);

    const authCompanyId =
      req.user.company_id
        ? Number(req.user.company_id)
        : null;

    const savedLocationId =
      Number(
        req.params.saved_location_id
      );

    if (
      !Number.isInteger(
        savedLocationId
      ) ||
      savedLocationId <= 0
    ) {
      return res.status(400).json({
        error:
          'ID de ubicación inválido',
      });
    }

    const accessResult =
      await pool.query(
        `
        SELECT tsl.id
        FROM transport_saved_locations tsl
        WHERE
          tsl.id = $1
          AND (
            (
              tsl.user_id = $2
              AND tsl.company_id IS NULL
            )
            OR
            (
              $3::integer IS NOT NULL
              AND tsl.company_id = $3
              AND EXISTS (
                SELECT 1
                FROM user_companies uc
                JOIN companies c
                  ON c.id = uc.company_id
                WHERE
                  uc.user_id = $2
                  AND uc.company_id =
                    tsl.company_id
                  AND uc.company_status =
                    'approved'
                  AND c.is_active = true
              )
            )
          )
        LIMIT 1
        `,
        [
          savedLocationId,
          userId,
          authCompanyId,
        ]
      );

    if (
      accessResult.rows.length === 0
    ) {
      return res.status(404).json({
        error:
          'Ubicación no encontrada o sin acceso',
      });
    }

    const result =
      await pool.query(
        `
        SELECT *
        FROM transport_location_routes
        WHERE saved_location_id = $1
        ORDER BY created_at DESC
        `,
        [
          savedLocationId,
        ]
      );

    return res.json(
      result.rows
    );
  } catch (error) {
    console.error(
      'GET LOCATION ROUTES ERROR:',
      error
    );

    return res.status(500).json({
      error:
        'Error obteniendo rutas',
    });
  }
};

const getSharedTripMap = async (req, res) => {
  try {
    const { negotiation_id } = req.params;

    const negotiationRes =
      await pool.query(
        `
        SELECT
          real_origin_lat,
          real_origin_lng,
          destination_lat,
          destination_lng,
          status
        FROM transport_negotiations
        WHERE id = $1
        LIMIT 1
        `,
        [negotiation_id]
      );

    if (
      negotiationRes.rows.length === 0
    ) {
      return res.status(404).json({
        error: 'Viaje no encontrado',
      });
    }

    const trackingRes =
      await pool.query(
        `
        SELECT *
        FROM transport_trip_tracking
        WHERE negotiation_id = $1
        ORDER BY created_at ASC
        `,
        [negotiation_id]
      );

    res.json({
      negotiation:
        negotiationRes.rows[0],
      tracking:
        trackingRes.rows,
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error:
        'Error obteniendo mapa compartido',
    });
  }
};

const getRequesterTrips = async (req, res) => {

  try {

    const userId =
      req.user.user_id;


    const authCompanyId =
      req.user.company_id || null;


    // =====================================================
    // 🏭 VERIFICAR CONTEXTO FRIGORÍFICO
    // =====================================================

    const slaughterhouseCompanyId =
      await getAuthenticatedSlaughterhouseCompanyId(
        userId,
        authCompanyId
      );


    let result;


    // =====================================================
    // 🏭 VIAJES CONTRATADOS POR EL FRIGORÍFICO
    // =====================================================

    if (
      slaughterhouseCompanyId
    ) {

      result =
        await pool.query(
          `
          SELECT

            tn.id,
            tn.status,

            tr.id AS request_id,
            tr.origin,
            tr.destination,
            tr.quantity,
            tr.animal_type,
            tr.requester_company_id,

            tn.destination_lat,
            tn.destination_lng,

            tt.id AS truck_id,
            tt.plate,
            tt.brand,
            tt.model,

            (
              SELECT tracked_at
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS last_tracking,

            (
              SELECT latitude
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS current_lat,

            (
              SELECT longitude
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS current_lng

          FROM transport_negotiations tn

          JOIN transport_requests tr
            ON tr.id = tn.request_id

          LEFT JOIN transporter_trucks tt
            ON tt.id = tn.truck_id

          WHERE
            tr.requester_company_id = $1

            AND tn.status IN (
              'paid',
              'loading_completed',
              'trip_active',
              'in_trip',
              'delivery_pending'
            )

          ORDER BY tn.id DESC
          `,
          [
            slaughterhouseCompanyId,
          ]
        );

    } else {

      // =================================================
      // 👤 USUARIO NORMAL
      // =================================================

      result =
        await pool.query(
          `
          SELECT

            tn.id,
            tn.status,

            tr.id AS request_id,
            tr.origin,
            tr.destination,
            tr.quantity,
            tr.animal_type,
            tr.requester_company_id,

            tn.destination_lat,
            tn.destination_lng,

            tt.id AS truck_id,
            tt.plate,
            tt.brand,
            tt.model,

            (
              SELECT tracked_at
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS last_tracking,

            (
              SELECT latitude
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS current_lat,

            (
              SELECT longitude
              FROM transport_trip_tracking
              WHERE negotiation_id = tn.id
              ORDER BY id DESC
              LIMIT 1
            ) AS current_lng

          FROM transport_negotiations tn

          JOIN transport_requests tr
            ON tr.id = tn.request_id

          LEFT JOIN transporter_trucks tt
            ON tt.id = tn.truck_id

          WHERE
            tn.requester_id = $1

            AND tn.status IN (
              'paid',
              'loading_completed',
              'trip_active',
              'in_trip',
              'delivery_pending'
            )

          ORDER BY tn.id DESC
          `,
          [
            userId,
          ]
        );
    }


    res.json(
      result.rows
    );


  } catch (error) {

    console.error(
      'GET REQUESTER TRIPS ERROR:',
      error
    );


    res.status(500).json({

      error:
        'Error obteniendo viajes del contratante',
    });
  }
};

const getTransportConsent = async (
  req,
  res
) => {
  try {

    const userId =
      req.user.user_id;

    const result =
      await pool.query(
        `
        SELECT
          accepted,
          accepted_at
        FROM user_consents
        WHERE user_id = $1
          AND consent_type = 'transport_location'
        LIMIT 1
        `,
        [userId]
      );

    if (
      result.rows.length === 0
    ) {
      return res.json({
        accepted: false,
      });
    }

    res.json(result.rows[0]);

  } catch (error) {

    console.error(error);

    res.status(500).json({
      error:
        'Error obteniendo consentimiento',
    });

  }
};

const acceptTransportConsent = async (
  req,
  res
) => {
  try {

    const userId =
      req.user.user_id;

    await pool.query(
      `
      INSERT INTO user_consents (

        user_id,
        consent_type,
        accepted,
        version,
        accepted_at

      )
      VALUES (

        $1,
        'transport_location',
        true,
        1,
        NOW()

      )

      ON CONFLICT (
        user_id,
        consent_type
      )

      DO UPDATE SET

        accepted = true,
        accepted_at = NOW(),
        version = EXCLUDED.version
      `,
      [
        userId,
      ]
    );

    res.json({
      success: true,
    });

  } catch (error) {

    console.error(error);

    res.status(500).json({
      error:
        'Error guardando consentimiento',
    });

  }
};

// =====================================================
// 📎 SUBIR ADJUNTO CHAT TRANSPORTE
// POST /transport/upload-attachment
//
// multipart/form-data
//
// negotiation_id
// file
//
// Permitidos:
// PDF
// JPG / JPEG
// PNG
// =====================================================

const uploadTransportAttachment =
  async (req, res) => {

    try {

      const userId =
        req.user.user_id;

      const authCompanyId =
        req.user.company_id || null;

      const negotiationId =
        Number(
          req.body.negotiation_id
        );


      if (
        !Number.isInteger(
          negotiationId
        ) ||
        negotiationId <= 0
      ) {

        return res.status(400).json({
          error:
            'negotiation_id inválido',
        });

      }


      // =================================================
      // VALIDAR ACCESO A NEGOCIACIÓN
      // =================================================

      const access =
        await getTransportNegotiationAccess(
          negotiationId,
          userId,
          authCompanyId, true
        );


      if (!access.exists) {

        return res.status(404).json({
          error:
            'Negociación no encontrada',
        });

      }


      if (!access.allowed) {

        return res.status(403).json({
          error:
            'No autorizado',
        });

      }


      // =================================================
      // VALIDAR ARCHIVO
      // =================================================

      if (!req.file) {

        return res.status(400).json({
          error:
            'Debes seleccionar un archivo',
        });

      }


      const allowedMimeTypes =
        [
          'application/pdf',
          'image/jpeg',
          'image/png',
        ];


      if (
        !allowedMimeTypes.includes(
          req.file.mimetype
        )
      ) {

        return res.status(400).json({
          error:
            'Formato no permitido. Usa PDF, JPG, JPEG o PNG.',
        });

      }


      // Máximo 15 MB
      if (
        req.file.size >
        15 * 1024 * 1024
      ) {

        return res.status(400).json({
          error:
            'El archivo supera el máximo permitido de 15 MB.',
        });

      }


      // =================================================
      // SUBIR A CLOUDINARY
      // resource_type auto permite PDF + imágenes
      // =================================================

      const uploadFromBuffer =
        (buffer) => {

          return new Promise(
            (
              resolve,
              reject
            ) => {

              const stream =
                cloudinary.uploader
                    .upload_stream(
                  {
                    folder:
                      `transport_attachments/${negotiationId}`,

                    resource_type:
                      'auto',
                  },
                  (
                    error,
                    result
                  ) => {

                    if (result) {

                      resolve(
                        result
                      );

                    } else {

                      reject(
                        error
                      );

                    }

                  },
                );


              streamifier
                  .createReadStream(
                    buffer
                  )
                  .pipe(
                    stream
                  );

            },
          );

        };


      const uploadResult =
        await uploadFromBuffer(
          req.file.buffer
        );


      return res.json({

        success: true,

        attachment: {

          url:
            uploadResult.secure_url,

          file_name:
            req.file.originalname,

          mime_type:
            req.file.mimetype,

          file_size:
            req.file.size,

          resource_type:
            uploadResult.resource_type,

        },

      });


    } catch (error) {

      console.error(
        'UPLOAD TRANSPORT ATTACHMENT ERROR:',
        error
      );


      return res.status(500).json({
        error:
          'Error subiendo archivo de transporte',
      });

    }

  };


// Acceso de solo lectura a un recorrido compartido por su propietario.
const estanciaPreviewAttempts = new Map();
// El código es un secreto de 48 horas; no se registra, persiste ni se coloca en URL.
const previewLocationForEstancia = async (req, res) => {
  try {
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const now = Date.now();
    const bucket = estanciaPreviewAttempts.get(ip) || { start: now, count: 0 };
    if (now - bucket.start > 60000) { bucket.start = now; bucket.count = 0; }
    bucket.count += 1;
    estanciaPreviewAttempts.set(ip, bucket);
    if (estanciaPreviewAttempts.size > 10000) { estanciaPreviewAttempts.clear(); }
    if (bucket.count > 8) { return res.status(429).json({ error: 'Demasiados intentos. Prueba más tarde.' }); }
    const token = typeof req.body?.token === 'string'
      ? req.body.token.trim().toUpperCase() : '';
    if (!/^[A-Z0-9-]{4,32}$/.test(token)) {
      return res.status(400).json({ error: 'Código inválido' });
    }
    res.set('Cache-Control', 'no-store');
    const result = await pool.query(`
      SELECT l.id, l.name
      FROM transport_location_share_tokens t
      JOIN transport_saved_locations l ON l.id = t.saved_location_id
      WHERE t.share_token = $1 AND t.expires_at > NOW()
      LIMIT 1
    `, [token]);
    if (!result.rows.length) {
      return res.status(404).json({ error: 'Código vencido o inexistente' });
    }
    const location = result.rows[0];
    const routes = await pool.query(`
      SELECT name, route_type, route_points, distance_km, duration_minutes
      FROM transport_location_routes
      WHERE saved_location_id = $1
      ORDER BY created_at DESC
      LIMIT 100
    `, [location.id]);
    return res.json({
      location_name: location.name,
      routes: routes.rows,
    });
  } catch (error) {
    console.error('PREVIEW ESTANCIA LOCATION ERROR:', error);
    return res.status(500).json({ error: 'No se pudo consultar la ruta' });
  }
};

// C03.5G: compartir copias voluntarias de rutas de Plaza Estancia (48 horas).
// Este endpoint no otorga acceso a sesiones ni a ubicaciones de Plaza Transporte.
const estanciaCopyLimits = new Map();
function checkEstanciaCopyLimit(req, res, limit) {
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  const now = Date.now();
  const item = estanciaCopyLimits.get(ip) || {start: now, count: 0};
  if (now - item.start > 3600000) { item.start = now; item.count = 0; }
  item.count++;
  estanciaCopyLimits.set(ip, item);
  if (estanciaCopyLimits.size > 10000) estanciaCopyLimits.clear();
  if (item.count > limit) {
    res.status(429).json({error:'Demasiadas solicitudes. Inténtalo más tarde.'});
    return false;
  }
  return true;
}
const publishEstanciaRouteCopy = async (req, res) => {
  res.set('Cache-Control','no-store');
  if (!checkEstanciaCopyLimit(req,res,6)) return;
  try {
    const raw = req.body;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return res.status(400).json({error:'Datos inválidos'});
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const points = raw.route_points;
    if (!name || name.length > 100 || !Array.isArray(points) || points.length < 2 || points.length > 1500) {
      return res.status(400).json({error:'Nombre o geometría inválidos (máximo 1500 puntos)'});
    }
    // Admite las estructuras que entrega Transporte, pero nunca campos comerciales.
    if (points.some(p => !p || typeof p !== 'object' || Array.isArray(p) ||
      !Number.isFinite(Number(p.lat ?? p.latitude)) || !Number.isFinite(Number(p.lng ?? p.lon ?? p.longitude)) ||
      Math.abs(Number(p.lat ?? p.latitude)) > 90 || Math.abs(Number(p.lng ?? p.lon ?? p.longitude)) > 180)) {
      return res.status(400).json({error:'Coordenadas inválidas'});
    }
    const safePoints = points.map(p => ({lat:Number(p.lat ?? p.latitude),lng:Number(p.lng ?? p.lon ?? p.longitude)}));
    const geometry = JSON.stringify(safePoints);
    if (Buffer.byteLength(geometry,'utf8') > 100000) return res.status(413).json({error:'Ruta demasiado grande'});
    // Retirar físicamente copias caducadas al crear nuevas comparticiones.
    await pool.query('DELETE FROM estancia_route_copy_tokens WHERE expires_at <= NOW()');
        let code = null;
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    for (let attempt = 0; attempt < 6; attempt++) {
      const candidate = Array.from({length: 6}, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
      const inserted = await pool.query(`INSERT INTO estancia_route_copy_tokens (token_hash, name, route_points, expires_at)
        VALUES ($1, $2, $3::jsonb, NOW() + INTERVAL '48 hours')
        ON CONFLICT (token_hash) DO NOTHING RETURNING token_hash`,
        [crypto.createHash('sha256').update(candidate).digest('hex'),name,geometry]);
      if (inserted.rowCount === 1) { code = candidate; break; }
    }
    if (!code) return res.status(503).json({error:'No se pudo asignar un código único'});
    return res.status(201).json({code,expires_in_hours:48});
  } catch (error) {
    console.error('ESTANCIA COPY CREATE ERROR:',error);
    return res.status(500).json({error:'No se pudo crear el código'});
  }
};
const previewEstanciaRouteCopy = async (req, res) => {
  res.set('Cache-Control','no-store');
  if (!checkEstanciaCopyLimit(req,res,30)) return;
  try {
    const code = typeof req.body?.token === 'string' ? req.body.token.trim().toUpperCase() : '';
    if (!(/^[A-HJ-NP-Z2-9]{6}$/.test(code) || /^E[A-F0-9]{30}$/.test(code))) return res.status(400).json({error:'Código inválido'});
    const result = await pool.query(`SELECT name, route_points FROM estancia_route_copy_tokens
      WHERE token_hash=$1 AND expires_at > NOW() LIMIT 1`,
      [crypto.createHash('sha256').update(code).digest('hex')]);
    if (!result.rows.length) return res.status(404).json({error:'Código vencido o inexistente'});
    return res.json({location_name:result.rows[0].name,routes:[{
      name:result.rows[0].name, route_type:'importada_estancia',
      route_points:result.rows[0].route_points,
      distance_km:null,duration_minutes:null
    }]});
  } catch (error) {
    console.error('ESTANCIA COPY PREVIEW ERROR:',error);
    return res.status(500).json({error:'No se pudo consultar el código'});
  }
};

module.exports = {
  getFleetNegotiations,
  registerTruck,
  registerFleetTruck,
  getMyTrucks,
  getMyTruck,
  toggleTruckAvailability,
  updateMyTruck,
  createTripCashbox,
  addTripCashboxItem,
  getTripCashbox,
  getMyTripCashboxes,
  getMyTruckReviews,
  closeTripCashbox,
  createGuide,
  getMyGuides,
  getSharedGuide,
  createPublicTracking,
  getPublicTracking,
  disablePublicTracking,
  createTransportRequest,
  getTransportNegotiationDetails,
  getTransportRoutePoints,
  getOpenTransportRequests,
  createTransportNegotiation,
  sendTransportMessage,
  uploadTransportAttachment,
  getTransportMessages,
  getMyTransportRequests,
  getRequestNegotiations,
  acceptTransportNegotiation,
  createTransportPayment,
  createDispatch,
  saveTracking,
  getTripTracking,
  getMyTrips,
  getMyOpenNegotiations,
  getMyIncomingTrips,
  getTripMapData,
  startTrip,
  finishTrip,
  createDeliveryReport,
  getGuideByNegotiation,
  archiveTransportNegotiation,
  getMyTripsHistory,
  getRequesterTripsHistory,
  getTransportDashboard,
  rejectTransportRequest,
  cancelTransportRequest,
  createSavedLocation,
  getMySavedLocations,
  deleteSavedLocation,
  shareLocation,
  importLocation,
  previewLocationForEstancia,
  publishEstanciaRouteCopy,
  previewEstanciaRouteCopy,
  createLocationRoute,
  getLocationRoutes,
  getSharedTripMap,
  getRequesterTrips,
  prepareTrip,
  createTransportReview,
  getMyRatings,
  getTransportConsent,
  acceptTransportConsent,
};
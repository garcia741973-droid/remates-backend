-- PT01.01: no modifica ni elimina registros. Ejecutar una sola vez.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE UNIQUE INDEX pt01_unique_active_plate ON public.transporter_trucks
  (upper(regexp_replace(btrim(plate), '[^A-Za-z0-9]', '', 'g')))
  WHERE is_active = true;
CREATE UNIQUE INDEX pt01_unique_busy_truck ON public.transport_negotiations (truck_id)
  WHERE status IN ('payment_pending','paid','loading_completed','trip_active','in_trip','delivery_pending');
CREATE UNIQUE INDEX pt01_unique_request_truck ON public.transport_negotiations (request_id,truck_id)
  WHERE status IN ('open','payment_pending','paid','loading_completed','trip_active','in_trip','delivery_pending');
CREATE INDEX pt01_active_truck_owner ON public.transporter_trucks (user_id) WHERE is_active = true;
DROP INDEX public.unique_active_truck_per_user;
COMMIT;

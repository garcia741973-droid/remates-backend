-- Reversión MANUAL, no incluir en migrador automático.
-- Si hay más de un camión activo por propietario, falla atómicamente; no se desactivan camiones ni se pierde información.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE UNIQUE INDEX unique_active_truck_per_user ON public.transporter_trucks (user_id) WHERE is_active = true;
DROP INDEX public.pt01_active_truck_owner;
DROP INDEX public.pt01_unique_request_truck;
DROP INDEX public.pt01_unique_busy_truck;
DROP INDEX public.pt01_unique_active_plate;
COMMIT;

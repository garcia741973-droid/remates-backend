-- MANUAL: prueba posterior a instalación, antes de incorporar flotas reales.
-- No consume secuencias: usa IDs negativos explícitos y termina en ROLLBACK.
-- Cualquier error detiene psql con ON_ERROR_STOP y requiere ROLLBACK si sigue conectado.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$
DECLARE
  tid integer; uid integer; violated text;
  before_trucks bigint; before_negotiations bigint;
BEGIN
  SELECT count(*) INTO before_trucks FROM public.transporter_trucks;
  SELECT count(*) INTO before_negotiations FROM public.transport_negotiations;
  SELECT t.id,t.user_id INTO tid,uid FROM public.transporter_trucks t
    JOIN public.users u ON u.id=t.user_id
    WHERE t.is_active=true AND u.is_active=true
      AND NOT EXISTS(SELECT 1 FROM public.transport_fleet_memberships m WHERE m.truck_id=t.id AND m.ended_at IS NULL)
    ORDER BY t.id LIMIT 1 FOR UPDATE OF t;
  IF tid IS NULL THEN RAISE EXCEPTION 'Sin camión activo sin flota para comprobación'; END IF;
  INSERT INTO public.transport_fleets(id,admin_user_id,name,fleet_type)
    VALUES(-2147483647,uid,'__PT0102_SMOKE_A__','other'),(-2147483646,uid,'__PT0102_SMOKE_B__','other');
  INSERT INTO public.transport_fleet_invitations(id,fleet_id,created_by,token_hash,expires_at)
    VALUES(-2147483647,-2147483647,uid,md5(txid_current()::text||'a')||md5(txid_current()::text||'b'),now()+interval '7 days');
  INSERT INTO public.transport_fleet_memberships(id,fleet_id,truck_id,linked_owner_user_id,joined_by,invitation_id)
    VALUES(-2147483647,-2147483647,tid,uid,uid,-2147483647);
  BEGIN
    INSERT INTO public.transport_fleet_memberships(id,fleet_id,truck_id,linked_owner_user_id,joined_by)
      VALUES(-2147483646,-2147483646,tid,uid,uid);
    RAISE EXCEPTION 'FALLO: se permitió segunda flota activa';
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated=CONSTRAINT_NAME;
    IF violated <> 'pt02_one_active_fleet_per_truck' THEN RAISE; END IF;
  END;
  UPDATE public.transport_fleet_memberships SET ended_at=clock_timestamp(),ended_by=uid WHERE id=-2147483647;
  INSERT INTO public.transport_fleet_memberships(id,fleet_id,truck_id,linked_owner_user_id,joined_by)
    VALUES(-2147483646,-2147483646,tid,uid,uid);
  IF (SELECT count(*) FROM public.transporter_trucks) <> before_trucks
    OR (SELECT count(*) FROM public.transport_negotiations) <> before_negotiations
    THEN RAISE EXCEPTION 'FALLO: conteos originales variaron durante prueba'; END IF;
  RAISE NOTICE 'PT01.02 SQL PASS: enlace, rechazo de doble flota, salida y nueva asociación';
END $$;
ROLLBACK;
SELECT count(*) AS registros_de_prueba_restantes FROM public.transport_fleets
  WHERE id IN (-2147483647,-2147483646);

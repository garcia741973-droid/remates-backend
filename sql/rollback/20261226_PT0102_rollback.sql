-- MANUAL: aborta si existen datos; no elimina la historia de una flota.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.transport_fleets, public.transport_fleet_invitations, public.transport_fleet_memberships IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.transport_fleets)
     OR EXISTS (SELECT 1 FROM public.transport_fleet_invitations)
     OR EXISTS (SELECT 1 FROM public.transport_fleet_memberships)
  THEN RAISE EXCEPTION 'PT01.02 contiene datos; no se permite eliminar tablas'; END IF;
END $$;
DROP TABLE public.transport_fleet_memberships;
DROP TABLE public.transport_fleet_invitations;
DROP TABLE public.transport_fleets;
COMMIT;

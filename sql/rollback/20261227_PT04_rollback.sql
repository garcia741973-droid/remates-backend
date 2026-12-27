-- Solo después de revertir el código y si PT04 nunca se ha utilizado.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE public.transport_negotiations,public.transport_trip_external_tracking,public.transport_negotiation_messages IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM public.transport_negotiations WHERE tracking_mode<>'internal' OR tracking_mode_updated_at IS NOT NULL)
 OR EXISTS(SELECT 1 FROM public.transport_trip_external_tracking)
 OR EXISTS(SELECT 1 FROM public.transport_negotiation_messages WHERE message_kind IS NOT NULL)
 THEN RAISE EXCEPTION 'PT04 utilizado: no se permite rollback destructivo'; END IF;
END $$;
DROP TRIGGER pt04_revoke_tracking ON public.transport_negotiations;
DROP TRIGGER pt04_guard_external_tracking ON public.transport_trip_external_tracking;
DROP TRIGGER pt04_guard_tracking_point ON public.transport_trip_tracking;
DROP FUNCTION public.pt04_revoke_tracking();
DROP FUNCTION public.pt04_guard_external_tracking();
DROP FUNCTION public.pt04_guard_tracking_point();
DROP TABLE public.transport_trip_external_tracking;
ALTER TABLE public.transport_negotiation_messages DROP COLUMN message_kind;
ALTER TABLE public.transport_negotiations DROP COLUMN tracking_mode_updated_by,DROP COLUMN tracking_mode_updated_at,DROP COLUMN tracking_mode;
COMMIT;

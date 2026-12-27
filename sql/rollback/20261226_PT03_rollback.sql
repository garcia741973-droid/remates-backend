-- Manual only: no loss of directed requests; rollback must not erase persistent history.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE public.transport_requests,public.transport_negotiations,public.transporter_trucks,public.transport_truck_online IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM public.transport_requests WHERE target_truck_id IS NOT NULL OR visibility_scope='truck_targeted')
 THEN RAISE EXCEPTION 'PT03 ya tiene solicitudes dirigidas; no elimina su historial'; END IF;
END $$;
DROP TRIGGER pt04_hide_unavailable_truck ON public.transporter_trucks;
DROP TRIGGER pt04_hide_busy_truck ON public.transport_negotiations;
DROP TRIGGER pt04_guard_target_negotiation ON public.transport_negotiations;
DROP FUNCTION public.pt04_hide_unavailable_truck();
DROP FUNCTION public.pt04_hide_busy_truck();
DROP FUNCTION public.pt04_guard_target_negotiation();
DROP INDEX public.pt04_map_request_key;
DROP INDEX public.pt04_target_requests;
ALTER TABLE public.transport_requests DROP CONSTRAINT pt04_target_request_pair,
 DROP CONSTRAINT transport_requests_visibility_scope_check,
 DROP COLUMN target_truck_id,DROP COLUMN target_request_key;
ALTER TABLE public.transport_requests ADD CONSTRAINT transport_requests_visibility_scope_check
 CHECK(visibility_scope IN ('public','company_network','selected'));
DROP TABLE public.transport_truck_online;
COMMIT;

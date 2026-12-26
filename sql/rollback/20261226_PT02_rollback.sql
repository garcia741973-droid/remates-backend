-- Only when no delegated negotiations or attributed messages exist.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE public.transport_fleet_memberships,public.transport_negotiations,public.transport_negotiation_messages IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM public.transport_negotiations WHERE fleet_membership_id IS NOT NULL)
   OR EXISTS(SELECT 1 FROM public.transport_negotiation_messages WHERE sender_role IS NOT NULL)
 THEN RAISE EXCEPTION 'PT02 ya tiene historial; no se elimina atribución'; END IF;
END $$;
DROP TRIGGER pt03_guard_fleet_message ON public.transport_negotiation_messages;
DROP TRIGGER pt03_end_open_proposals ON public.transport_fleet_memberships;
DROP TRIGGER pt03_guard_delegation ON public.transport_negotiations;
DROP FUNCTION public.pt03_guard_fleet_message();
DROP FUNCTION public.pt03_end_open_proposals();
DROP FUNCTION public.pt03_guard_delegation();
DROP INDEX public.pt03_delegate_list;
ALTER TABLE public.transport_negotiation_messages DROP COLUMN sender_role;
ALTER TABLE public.transport_negotiations DROP CONSTRAINT pt03_delegate_pair, DROP CONSTRAINT pt03_delegate_truck, DROP COLUMN fleet_membership_id, DROP COLUMN fleet_admin_user_id;
ALTER TABLE public.transport_fleet_memberships DROP CONSTRAINT pt03_membership_truck;
COMMIT;

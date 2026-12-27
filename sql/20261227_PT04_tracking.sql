-- PT04: GPS opcional, enlace externo con acceso autenticado y revocable.
BEGIN;
SET LOCAL lock_timeout='5s';
ALTER TABLE public.transport_negotiations
 ADD COLUMN tracking_mode varchar(10) NOT NULL DEFAULT 'internal' CHECK (tracking_mode IN ('internal','external','manual')),
 ADD COLUMN tracking_mode_updated_at timestamptz,
 ADD COLUMN tracking_mode_updated_by integer REFERENCES public.users(id);
ALTER TABLE public.transport_negotiation_messages ADD COLUMN message_kind varchar(30)
 CHECK (message_kind IS NULL OR message_kind='tracking_settings');
CREATE TABLE public.transport_trip_external_tracking (
 negotiation_id integer PRIMARY KEY REFERENCES public.transport_negotiations(id) ON DELETE CASCADE,
 external_url text NOT NULL CHECK (length(external_url)<=2048 AND external_url LIKE 'https://%'),
 updated_by integer NOT NULL REFERENCES public.users(id),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION public.pt04_guard_tracking_point() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM 1 FROM public.transport_negotiations WHERE id=NEW.negotiation_id
 AND status IN ('paid','loading_completed','trip_active','in_trip','delivery_pending') AND tracking_mode='internal' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='PT04: GPS no habilitado para este viaje'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pt04_guard_tracking_point BEFORE INSERT ON public.transport_trip_tracking
 FOR EACH ROW EXECUTE FUNCTION public.pt04_guard_tracking_point();
CREATE FUNCTION public.pt04_guard_external_tracking() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM 1 FROM public.transport_negotiations WHERE id=NEW.negotiation_id
 AND status IN ('paid','loading_completed','trip_active','in_trip','delivery_pending') AND tracking_mode='external' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='PT04: seguimiento externo no habilitado'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pt04_guard_external_tracking BEFORE INSERT OR UPDATE ON public.transport_trip_external_tracking
 FOR EACH ROW EXECUTE FUNCTION public.pt04_guard_external_tracking();
CREATE FUNCTION public.pt04_revoke_tracking() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.tracking_mode<>'external' OR NEW.status IS NULL OR NEW.status NOT IN ('paid','loading_completed','trip_active','in_trip','delivery_pending') THEN
  DELETE FROM public.transport_trip_external_tracking WHERE negotiation_id=NEW.id;
 END IF;
 IF NEW.tracking_mode<>'internal' OR NEW.status IS NULL OR NEW.status NOT IN ('paid','loading_completed','trip_active','in_trip','delivery_pending') THEN
  UPDATE public.transport_public_tracking SET active=false WHERE negotiation_id=NEW.id AND active=true;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pt04_revoke_tracking AFTER UPDATE OF status,tracking_mode ON public.transport_negotiations
 FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.tracking_mode IS DISTINCT FROM NEW.tracking_mode)
 EXECUTE FUNCTION public.pt04_revoke_tracking();
COMMIT;

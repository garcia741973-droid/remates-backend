-- PT03: publicación comercial efímera, sin histórico de coordenadas.
BEGIN;
SET LOCAL lock_timeout='5s';
CREATE TABLE public.transport_truck_online (
  truck_id integer PRIMARY KEY REFERENCES public.transporter_trucks(id) ON DELETE CASCADE,
  owner_user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  session_id uuid NOT NULL UNIQUE,
  lat numeric(5,2) NOT NULL CHECK(lat BETWEEN -90 AND 90),
  lng numeric(5,2) NOT NULL CHECK(lng BETWEEN -180 AND 180),
  source varchar(10) NOT NULL CHECK(source IN ('gps','manual')),
  observed_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  CHECK(expires_at > updated_at)
);
CREATE INDEX pt04_online_expiry ON public.transport_truck_online(expires_at);
CREATE INDEX pt04_online_coords ON public.transport_truck_online(lat,lng);
ALTER TABLE public.transport_requests
  ADD COLUMN target_truck_id integer REFERENCES public.transporter_trucks(id),
  ADD COLUMN target_request_key uuid;
ALTER TABLE public.transport_requests DROP CONSTRAINT transport_requests_visibility_scope_check;
ALTER TABLE public.transport_requests ADD CONSTRAINT transport_requests_visibility_scope_check
  CHECK(visibility_scope IN ('public','company_network','selected','truck_targeted'));
ALTER TABLE public.transport_requests ADD CONSTRAINT pt04_target_request_pair CHECK(
  (visibility_scope='truck_targeted' AND target_truck_id IS NOT NULL AND target_request_key IS NOT NULL AND requester_company_id IS NULL)
  OR (visibility_scope<>'truck_targeted' AND target_truck_id IS NULL AND target_request_key IS NULL));
CREATE UNIQUE INDEX pt04_map_request_key ON public.transport_requests(user_id,target_request_key) WHERE target_request_key IS NOT NULL;
CREATE INDEX pt04_target_requests ON public.transport_requests(target_truck_id,id DESC) WHERE visibility_scope='truck_targeted';
-- Never create an offer for a different vehicle through another backend path.
CREATE FUNCTION public.pt04_guard_target_negotiation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target integer;
BEGIN
 SELECT target_truck_id INTO target FROM public.transport_requests WHERE id=NEW.request_id;
 IF target IS NOT NULL AND (target<>NEW.truck_id OR NOT EXISTS(
    SELECT 1 FROM public.transporter_trucks WHERE id=target AND user_id=NEW.transporter_id))
 THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='PT03: negociación dirigida a otro camión'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pt04_guard_target_negotiation BEFORE INSERT OR UPDATE OF request_id,truck_id,transporter_id
 ON public.transport_negotiations FOR EACH ROW EXECUTE FUNCTION public.pt04_guard_target_negotiation();
-- Expire publication rather than reappearing with stale coordinates when a journey finishes.
CREATE FUNCTION public.pt04_hide_busy_truck() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE entering boolean;
BEGIN
 IF TG_OP='INSERT' THEN entering:=true;
 ELSE entering:=OLD.truck_id IS DISTINCT FROM NEW.truck_id OR COALESCE(OLD.status,'') NOT IN
  ('payment_pending','paid','loading_completed','trip_active','in_trip','delivery_pending'); END IF;
 IF entering AND NEW.status IN ('payment_pending','paid','loading_completed','trip_active','in_trip','delivery_pending') THEN
  PERFORM 1 FROM public.transporter_trucks WHERE id=NEW.truck_id FOR UPDATE;
  DELETE FROM public.transport_truck_online WHERE truck_id=NEW.truck_id;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pt04_hide_busy_truck AFTER INSERT OR UPDATE OF status,truck_id ON public.transport_negotiations
 FOR EACH ROW EXECUTE FUNCTION public.pt04_hide_busy_truck();
CREATE FUNCTION public.pt04_hide_unavailable_truck() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.is_active IS DISTINCT FROM true OR NEW.is_available IS DISTINCT FROM true
  OR OLD.user_id IS DISTINCT FROM NEW.user_id THEN
  DELETE FROM public.transport_truck_online WHERE truck_id=NEW.id;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pt04_hide_unavailable_truck AFTER UPDATE OF is_active,is_available,user_id ON public.transporter_trucks
 FOR EACH ROW EXECUTE FUNCTION public.pt04_hide_unavailable_truck();
COMMIT;

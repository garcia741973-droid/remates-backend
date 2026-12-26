-- PT02: añadir atribución de flota; las negociaciones históricas siguen con NULL.
BEGIN;
SET LOCAL lock_timeout='5s';
ALTER TABLE public.transport_fleet_memberships ADD CONSTRAINT pt03_membership_truck UNIQUE(id,truck_id);
ALTER TABLE public.transport_negotiations
  ADD COLUMN fleet_membership_id integer,
  ADD COLUMN fleet_admin_user_id integer REFERENCES public.users(id),
  ADD CONSTRAINT pt03_delegate_pair CHECK ((fleet_membership_id IS NULL)=(fleet_admin_user_id IS NULL)),
  ADD CONSTRAINT pt03_delegate_truck FOREIGN KEY(fleet_membership_id,truck_id) REFERENCES public.transport_fleet_memberships(id,truck_id);
CREATE INDEX pt03_delegate_list ON public.transport_negotiations(fleet_admin_user_id,fleet_membership_id,id DESC) WHERE fleet_membership_id IS NOT NULL;
ALTER TABLE public.transport_negotiation_messages ADD COLUMN sender_role varchar(20)
  CHECK (sender_role IS NULL OR sender_role='fleet_admin');
-- Protect acceptance even when another backend path writes the same table.
CREATE FUNCTION public.pt03_guard_delegation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE check_active boolean;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.fleet_membership_id IS DISTINCT FROM NEW.fleet_membership_id
       OR OLD.fleet_admin_user_id IS DISTINCT FROM NEW.fleet_admin_user_id
       OR (OLD.fleet_membership_id IS NOT NULL AND
         (OLD.truck_id IS DISTINCT FROM NEW.truck_id OR OLD.transporter_id IS DISTINCT FROM NEW.transporter_id))
    THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='PT02: atribución de flota inmutable'; END IF;
  END IF;
  IF NEW.fleet_membership_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' THEN check_active:=true;
  ELSE check_active:=NEW.status IN ('payment_pending','paid','loading_completed','trip_active','in_trip','delivery_pending')
     AND COALESCE(OLD.status,'') NOT IN ('payment_pending','paid','loading_completed','trip_active','in_trip','delivery_pending'); END IF;
  IF check_active THEN
    PERFORM 1 FROM public.transport_fleet_memberships m
      JOIN public.transport_fleets f ON f.id=m.fleet_id
      JOIN public.transporter_trucks t ON t.id=m.truck_id AND t.user_id=m.linked_owner_user_id
      JOIN public.users a ON a.id=f.admin_user_id AND a.is_active=true
      JOIN public.users u ON u.id=t.user_id AND u.is_active=true
      WHERE m.id=NEW.fleet_membership_id AND m.truck_id=NEW.truck_id
      AND t.user_id=NEW.transporter_id AND f.admin_user_id=NEW.fleet_admin_user_id
      AND f.is_active=true AND m.ended_at IS NULL AND t.is_active=true AND t.is_available=true
      FOR UPDATE OF f,m,t;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='PT02: autorización o disponibilidad retirada'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pt03_guard_delegation BEFORE INSERT OR UPDATE OF fleet_membership_id,fleet_admin_user_id,truck_id,transporter_id,status
  ON public.transport_negotiations FOR EACH ROW EXECUTE FUNCTION public.pt03_guard_delegation();
-- A withdrawn association cancels only open proposals made under that specific mandate.
-- Accepted/paid journeys and independent negotiations remain untouched.
CREATE FUNCTION public.pt03_end_open_proposals() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL THEN
    UPDATE public.transport_negotiations SET status='cancelled',cancelled=true,cancelled_by=NEW.ended_by
    WHERE fleet_membership_id=NEW.id AND status='open';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pt03_end_open_proposals AFTER UPDATE OF ended_at ON public.transport_fleet_memberships
  FOR EACH ROW EXECUTE FUNCTION public.pt03_end_open_proposals();
-- Do not allow an administrator to insert a chat message after revocation.
CREATE FUNCTION public.pt03_guard_fleet_message() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.sender_role IS DISTINCT FROM 'fleet_admin' THEN RETURN NEW; END IF;
  PERFORM 1 FROM public.transport_negotiations n
    JOIN public.transport_fleet_memberships m ON m.id=n.fleet_membership_id
    JOIN public.transport_fleets f ON f.id=m.fleet_id
    JOIN public.transporter_trucks t ON t.id=n.truck_id AND t.id=m.truck_id AND t.user_id=n.transporter_id AND t.user_id=m.linked_owner_user_id
    JOIN public.users a ON a.id=f.admin_user_id AND a.is_active=true
    WHERE n.id=NEW.negotiation_id AND n.fleet_admin_user_id=NEW.sender_id
      AND f.admin_user_id=NEW.sender_id AND m.ended_at IS NULL AND f.is_active=true
    FOR SHARE OF m,f;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='PT02: actor de flota no autorizado'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pt03_guard_fleet_message BEFORE INSERT ON public.transport_negotiation_messages
  FOR EACH ROW EXECUTE FUNCTION public.pt03_guard_fleet_message();
COMMIT;

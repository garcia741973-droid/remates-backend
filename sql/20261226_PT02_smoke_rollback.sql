-- Real DB constraint smoke, no persistent data/no sequence consumption/no notifications.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $$
DECLARE
 uids integer[]; owner_id integer; actor_id integer; requester_id integer;
 neg_a integer:=-2147483647; neg_b integer:=-2147483646; truck integer:=-2147483647;
 fleet integer:=-2147483647; member integer:=-2147483647;
 violated text; why text; plate_value text;
BEGIN
 SELECT array_agg(id ORDER BY id) INTO uids FROM (SELECT id FROM public.users WHERE is_active=true ORDER BY id LIMIT 3) u;
 IF coalesce(cardinality(uids),0)<3 THEN RAISE EXCEPTION 'Se requieren tres usuarios activos para smoke'; END IF;
 owner_id:=uids[1];actor_id:=uids[2];requester_id:=uids[3];
 plate_value:='PT02'||left(md5(txid_current()::text),13);
 INSERT INTO public.transporter_trucks(id,user_id,plate,is_active,is_available) VALUES(truck,owner_id,plate_value,true,true);
 INSERT INTO public.transport_fleets(id,admin_user_id,name,fleet_type) VALUES(fleet,actor_id,'__PT02_SMOKE__','other');
 INSERT INTO public.transport_fleet_memberships(id,fleet_id,truck_id,linked_owner_user_id,joined_by) VALUES(member,fleet,truck,owner_id,owner_id);
 INSERT INTO public.transport_requests(id,user_id,origin,destination,quantity,animal_type,status)
 VALUES(neg_a,requester_id,'Origen prueba','Destino prueba',1,'bovino','open'),(neg_b,requester_id,'Origen prueba','Destino prueba',1,'bovino','open');
 INSERT INTO public.transport_negotiations(id,request_id,truck_id,requester_id,transporter_id,fleet_membership_id,fleet_admin_user_id)
 VALUES(neg_a,neg_a,truck,requester_id,owner_id,member,actor_id),(neg_b,neg_b,truck,requester_id,owner_id,member,actor_id);
 UPDATE public.transport_negotiations SET status='payment_pending' WHERE id=neg_a;
 BEGIN
   UPDATE public.transport_negotiations SET status='paid' WHERE id=neg_b;
   RAISE EXCEPTION 'FALLO: doble reserva';
 EXCEPTION WHEN unique_violation THEN
   GET STACKED DIAGNOSTICS violated=CONSTRAINT_NAME;
   IF violated<>'pt01_unique_busy_truck' THEN RAISE; END IF;
 END;
 INSERT INTO public.transport_negotiation_messages(id,negotiation_id,sender_id,message,sender_role)
 VALUES(neg_a,neg_a,actor_id,'Mensaje de prueba','fleet_admin');
 UPDATE public.transport_fleet_memberships SET ended_at=clock_timestamp(),ended_by=owner_id WHERE id=member;
 IF (SELECT status FROM public.transport_negotiations WHERE id=neg_b)<>'cancelled'
   OR (SELECT status FROM public.transport_negotiations WHERE id=neg_a)<>'payment_pending'
 THEN RAISE EXCEPTION 'FALLO: desvinculación'; END IF;
 BEGIN
   INSERT INTO public.transport_negotiation_messages(id,negotiation_id,sender_id,message,sender_role)
   VALUES(neg_b,neg_a,actor_id,'Prueba tras revocación','fleet_admin');
   RAISE EXCEPTION 'FALLO: actor revocado pudo escribir';
 EXCEPTION WHEN check_violation THEN
   GET STACKED DIAGNOSTICS why=MESSAGE_TEXT;
   IF why NOT LIKE 'PT02:%' THEN RAISE; END IF;
 END;
 UPDATE public.transport_negotiations SET status='paid' WHERE id=neg_a;
 RAISE NOTICE 'PT02 SQL PASS: asignación sin confirmación, doble reserva rechazada, revocación, viaje reservado conservado';
END $$;
ROLLBACK;
SELECT count(*) AS registros_de_prueba_restantes FROM public.transport_negotiations WHERE id IN (-2147483647,-2147483646);

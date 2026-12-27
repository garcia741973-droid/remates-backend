-- Isolated synthetic records, no sequence consumption, no push, no actual user location.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $$
DECLARE
 uids integer[]; owner_id integer; requester_id integer;
 t1 integer:=-2147483647; t2 integer:=-2147483646; req integer:=-2147483647;
 neg integer:=-2147483647; plate_prefix text; why text; key uuid:='12345678-1111-4111-8111-123456789abc';
BEGIN
 SELECT array_agg(id ORDER BY id) INTO uids FROM (SELECT id FROM public.users WHERE is_active=true ORDER BY id LIMIT 2) x;
 IF coalesce(cardinality(uids),0)<2 THEN RAISE EXCEPTION 'Se requieren dos usuarios activos'; END IF;
 owner_id:=uids[1];requester_id:=uids[2];
 plate_prefix:='PT03'||left(md5(txid_current()::text),10);
 INSERT INTO public.transporter_trucks(id,user_id,plate,is_active,is_available)
 VALUES(t1,owner_id,plate_prefix||'A',true,true),(t2,owner_id,plate_prefix||'B',true,true);
 INSERT INTO public.transport_truck_online(truck_id,owner_user_id,session_id,lat,lng,source,observed_at,expires_at)
 VALUES(t1,owner_id,'12345678-2222-4222-8222-123456789abc',-17.78,-63.18,'manual',now(),now()+interval '30 minutes');
 INSERT INTO public.transport_requests(id,user_id,origin,destination,quantity,animal_type,visibility_scope,target_truck_id,target_request_key)
 VALUES(req,requester_id,'Origen prueba','Destino prueba',1,'bovino','truck_targeted',t1,key);
 BEGIN
  INSERT INTO public.transport_negotiations(id,request_id,truck_id,requester_id,transporter_id)
   VALUES(neg,req,t2,requester_id,owner_id);
  RAISE EXCEPTION 'FALLO: negociación en camión equivocado';
 EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS why=MESSAGE_TEXT;
  IF why NOT LIKE 'PT03:%' THEN RAISE; END IF;
 END;
 INSERT INTO public.transport_negotiations(id,request_id,truck_id,requester_id,transporter_id)
 VALUES(neg,req,t1,requester_id,owner_id);
 IF NOT EXISTS(SELECT 1 FROM public.transport_truck_online WHERE truck_id=t1)
 THEN RAISE EXCEPTION 'FALLO: una propuesta abierta ocultó antes de reservar'; END IF;
 UPDATE public.transport_negotiations SET status='payment_pending' WHERE id=neg;
 IF EXISTS(SELECT 1 FROM public.transport_truck_online WHERE truck_id=t1)
 THEN RAISE EXCEPTION 'FALLO: camión ocupado todavía publicado'; END IF;
 UPDATE public.transport_negotiations SET status='delivered' WHERE id=neg;
 IF EXISTS(SELECT 1 FROM public.transport_truck_online WHERE truck_id=t1)
 THEN RAISE EXCEPTION 'FALLO: reaparece ubicación antigua'; END IF;
 INSERT INTO public.transport_truck_online(truck_id,owner_user_id,session_id,lat,lng,source,observed_at,expires_at)
 VALUES(t1,owner_id,'12345678-3333-4333-8333-123456789abc',-17.78,-63.18,'manual',now(),now()+interval '30 minutes');
 UPDATE public.transporter_trucks SET is_available=false WHERE id=t1;
 IF EXISTS(SELECT 1 FROM public.transport_truck_online WHERE truck_id=t1)
 THEN RAISE EXCEPTION 'FALLO: sigue publicado tras cambiar disponibilidad'; END IF;
 RAISE NOTICE 'PT03 SQL PASS: solicitud dirigida, camión incorrecto rechazado, ocultamiento automático y no reaparición';
END $$;
ROLLBACK;
SELECT (SELECT count(*) FROM public.transport_requests WHERE id IN (-2147483647,-2147483646))+
 (SELECT count(*) FROM public.transporter_trucks WHERE id IN (-2147483647,-2147483646))+
 (SELECT count(*) FROM public.transport_truck_online WHERE truck_id IN (-2147483647,-2147483646))
 AS registros_de_prueba_restantes;

BEGIN;
SET LOCAL lock_timeout='5s';
DO $$
DECLARE uids integer[]; own integer; customer integer; x integer:=-2147483647; why text;
BEGIN
 SELECT array_agg(id ORDER BY id) INTO uids FROM (SELECT id FROM public.users WHERE is_active=true ORDER BY id LIMIT 2) u;
 IF coalesce(cardinality(uids),0)<2 THEN RAISE EXCEPTION 'Se requieren dos usuarios activos'; END IF;
 own:=uids[1];customer:=uids[2];
 INSERT INTO public.transporter_trucks(id,user_id,plate,is_active,is_available) VALUES(x,own,'PT04'||left(md5(txid_current()::text),10),true,true);
 INSERT INTO public.transport_requests(id,user_id,origin,destination,quantity,animal_type) VALUES(x,customer,'Origen prueba','Destino prueba',1,'bovino');
 INSERT INTO public.transport_negotiations(id,request_id,truck_id,requester_id,transporter_id) VALUES(x,x,x,customer,own);
 BEGIN
  INSERT INTO public.transport_trip_tracking(id,negotiation_id,latitude,longitude,tracked_at) VALUES(x,x,-17,-63,now());
  RAISE EXCEPTION 'FALLO: GPS sin contrato';
 EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS why=MESSAGE_TEXT; IF why NOT LIKE 'PT04:%' THEN RAISE; END IF; END;
 UPDATE public.transport_negotiations SET status='paid' WHERE id=x;
 INSERT INTO public.transport_trip_tracking(id,negotiation_id,latitude,longitude,tracked_at) VALUES(x,x,-17,-63,now());
 INSERT INTO public.transport_public_tracking(id,negotiation_id,token,active,expires_at) VALUES(x,x,md5(txid_current()::text),true,now()+interval '48 hours');
 UPDATE public.transport_negotiations SET tracking_mode='external' WHERE id=x;
 IF EXISTS(SELECT 1 FROM public.transport_public_tracking WHERE negotiation_id=x AND active) THEN RAISE EXCEPTION 'FALLO: token activo'; END IF;
 INSERT INTO public.transport_trip_external_tracking(negotiation_id,external_url,updated_by) VALUES(x,'https://example.com/track/pt04',own);
 BEGIN
  INSERT INTO public.transport_trip_tracking(id,negotiation_id,latitude,longitude,tracked_at) VALUES(x+1,x,-17,-63,now());
  RAISE EXCEPTION 'FALLO: GPS externo';
 EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS why=MESSAGE_TEXT; IF why NOT LIKE 'PT04:%' THEN RAISE; END IF; END;
 UPDATE public.transport_negotiations SET tracking_mode='manual',status='trip_active' WHERE id=x;
 IF EXISTS(SELECT 1 FROM public.transport_trip_external_tracking WHERE negotiation_id=x) THEN RAISE EXCEPTION 'FALLO: enlace no retirado'; END IF;
 UPDATE public.transport_negotiations SET tracking_mode='external',status='delivery_pending' WHERE id=x;
 INSERT INTO public.transport_trip_external_tracking(negotiation_id,external_url,updated_by) VALUES(x,'https://example.com/track/pt04',own);
 UPDATE public.transport_negotiations SET status='delivered' WHERE id=x;
 IF EXISTS(SELECT 1 FROM public.transport_trip_external_tracking WHERE negotiation_id=x) THEN RAISE EXCEPTION 'FALLO: enlace después de entrega'; END IF;
 BEGIN
  INSERT INTO public.transport_trip_external_tracking(negotiation_id,external_url,updated_by) VALUES(x,'https://example.com/track/pt04',own);
  RAISE EXCEPTION 'FALLO: enlace después de entrega';
 EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS why=MESSAGE_TEXT; IF why NOT LIKE 'PT04:%' THEN RAISE; END IF; END;
 RAISE NOTICE 'PT04 SQL PASS: GPS sin contrato rechazado, revocación de token, GPS externo rechazado, enlace retirado al cambiar modo y al entregar';
END $$;
ROLLBACK;
SELECT (SELECT count(*) FROM public.transport_negotiations WHERE id=-2147483647)+
 (SELECT count(*) FROM public.transport_trip_tracking WHERE negotiation_id=-2147483647)+
 (SELECT count(*) FROM public.transport_public_tracking WHERE negotiation_id=-2147483647)+
 (SELECT count(*) FROM public.transport_trip_external_tracking WHERE negotiation_id=-2147483647)+
 (SELECT count(*) FROM public.transport_requests WHERE id=-2147483647)+
 (SELECT count(*) FROM public.transporter_trucks WHERE id=-2147483647) AS registros_de_prueba_restantes;

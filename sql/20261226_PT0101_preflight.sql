-- SOLO LECTURA. Cada contador debe ser 0 para instalar la migración.
SELECT 'placas_activas_duplicadas' AS verificacion, COUNT(*) AS conflictos
FROM (SELECT upper(regexp_replace(btrim(plate),'[^A-Za-z0-9]','','g'))
      FROM public.transporter_trucks WHERE is_active = true
      GROUP BY 1 HAVING COUNT(*) > 1) x
UNION ALL
SELECT 'camiones_con_multiples_viajes_activos', COUNT(*)
FROM (SELECT truck_id FROM public.transport_negotiations
      WHERE status IN ('payment_pending','paid','loading_completed','trip_active','in_trip','delivery_pending')
      AND truck_id IS NOT NULL GROUP BY truck_id HAVING COUNT(*) > 1) x
UNION ALL
SELECT 'propuestas_duplicadas_por_camion', COUNT(*)
FROM (SELECT request_id,truck_id FROM public.transport_negotiations
      WHERE status IN ('open','payment_pending','paid','loading_completed','trip_active','in_trip','delivery_pending')
      AND request_id IS NOT NULL AND truck_id IS NOT NULL
      GROUP BY request_id,truck_id HAVING COUNT(*) > 1) x;
SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='public'
  AND (indexname='unique_active_truck_per_user' OR indexname LIKE 'pt01_%');

-- SOLO LECTURA. Debe ser remates_bd, 0 columnas PT04 y tablas previas presentes.
SELECT current_database(),to_regclass('public.transport_trip_tracking') AS gps,
 to_regclass('public.transport_public_tracking') AS public_tracking,
 to_regclass('public.transport_negotiation_messages') AS chat,
 to_regclass('public.transport_trip_external_tracking') AS pt04_table,
 (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='transport_negotiations' AND column_name LIKE 'tracking_mode%') AS pt04_columns,
 (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='transport_public_tracking' AND column_name IN ('expires_at','created_at','active')) AS public_columns;
SELECT status,count(*) FROM public.transport_negotiations GROUP BY status ORDER BY status;

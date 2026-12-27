SELECT current_database(),to_regclass('public.transport_truck_online') AS online_table,
 (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='transport_requests' AND column_name IN ('target_truck_id','target_request_key')) AS target_columns,
 to_regclass('public.pt01_unique_busy_truck') AS trip_guard,
 to_regclass('public.pt02_one_active_fleet_per_truck') AS fleet_guard,
 (SELECT count(*) FROM pg_trigger WHERE tgname IN ('pt03_guard_delegation','pt03_end_open_proposals','pt03_guard_fleet_message') AND NOT tgisinternal) AS delegation_guards;

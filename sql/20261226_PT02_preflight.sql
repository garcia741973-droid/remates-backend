SELECT current_database(),
 to_regclass('public.transport_fleet_memberships') AS memberships,
 to_regclass('public.pt01_unique_busy_truck') AS busy_guard,
 to_regclass('public.pt02_one_active_fleet_per_truck') AS fleet_guard,
 (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='transport_negotiations' AND column_name IN ('fleet_membership_id','fleet_admin_user_id')) AS delegation_columns;

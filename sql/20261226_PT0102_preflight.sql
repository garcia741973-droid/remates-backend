-- Solo lectura. Los tres nombres PT01.02 deben ser NULL antes de instalar.
SELECT current_database(), to_regclass('public.transport_fleets') AS fleets,
  to_regclass('public.transport_fleet_invitations') AS invitations,
  to_regclass('public.transport_fleet_memberships') AS memberships,
  to_regclass('public.pt01_unique_busy_truck') AS busy_guard,
  to_regclass('public.pt01_unique_active_plate') AS plate_guard,
  to_regclass('public.pt01_unique_request_truck') AS proposal_guard;

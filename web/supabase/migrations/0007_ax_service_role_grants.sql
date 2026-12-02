-- service_role이 ax·vector 확장을 계속 쓸 수 있도록 권한 명시 (재적용해도 안전)

grant usage on schema ax to service_role;
grant usage on schema extensions to service_role;
grant all on all tables in schema ax to service_role;
grant all on all sequences in schema ax to service_role;
grant execute on all functions in schema ax to service_role;

alter default privileges in schema ax grant all on tables to service_role;
alter default privileges in schema ax grant all on sequences to service_role;
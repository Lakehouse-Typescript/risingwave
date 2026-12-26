/**
 * The columns of the system tables, `schema.table: name type, ...`. A star marks those that
 * RisingWave defines as views. The position in the list gives a table its id.
 */
export const SYSTEM_TABLES = `
information_schema.columns*: table_catalog varchar, table_schema varchar, table_name varchar, column_name varchar, column_default varchar, character_maximum_length int4, numeric_precision int4, numeric_precision_radix int4, numeric_scale int4, datetime_precision int4, ordinal_position int4, is_nullable varchar, data_type varchar, udt_catalog varchar, udt_schema varchar, udt_name varchar, character_set_catalog varchar, character_set_schema varchar, character_set_name varchar, collation_catalog varchar, collation_schema varchar, collation_name varchar, domain_catalog varchar, domain_schema varchar, domain_name varchar, scope_catalog varchar, scope_schema varchar, scope_name varchar, is_identity varchar, identity_generation varchar, identity_start varchar, identity_increment varchar, identity_maximum varchar, identity_minimum varchar, identity_cycle varchar, is_generated varchar, generation_expression varchar, interval_type varchar
information_schema.key_column_usage*: constraint_catalog varchar, constraint_schema varchar, constraint_name varchar, table_catalog varchar, table_schema varchar, table_name varchar, column_name varchar, ordinal_position int4, position_in_unique_constraint int4
information_schema.schemata*: catalog_name varchar, schema_name varchar, schema_owner varchar, default_character_set_catalog varchar, default_character_set_schema varchar, default_character_set_name varchar, sql_path varchar
information_schema.table_constraints*: constraint_catalog varchar, constraint_schema varchar, constraint_name varchar, table_catalog varchar, table_schema varchar, table_name varchar, constraint_type varchar, is_deferrable varchar, initially_deferred varchar, enforced varchar
information_schema.tables*: table_catalog varchar, table_schema varchar, table_name varchar, table_type varchar, is_insertable_into varchar
information_schema.views*: table_catalog varchar, table_schema varchar, table_name varchar, view_definition varchar
pg_catalog.pg_am*: oid int4, amname varchar, amhandler int4, amtype varchar
pg_catalog.pg_attrdef*: oid int4, adrelid int4, adnum int2, adbin varchar
pg_catalog.pg_attribute*: attrelid int4, attname varchar, atttypid int4, attndims int2, attlen int2, attnum int2, attnotnull bool, atthasdef bool, attisdropped bool, attidentity varchar, attgenerated varchar, atttypmod int4, attoptions varchar[], attcollation int4
pg_catalog.pg_auth_members*: oid int4, roleid int4, member int4, grantor int4, admin_option bool, inherit_option bool, set_option bool
pg_catalog.pg_cast: oid int4, castsource int4, casttarget int4, castcontext varchar
pg_catalog.pg_class: oid int4, relname varchar, relnamespace int4, relowner int4, relpersistence varchar, relkind varchar, relpages int2, relam int4, reltablespace int4, reloptions varchar[], relispartition bool, relpartbound varchar
pg_catalog.pg_collation*: oid int4, collname varchar, collnamespace int4, collowner int4, collprovider int4, collisdeterministic bool, collencoding int4, collcollate varchar, collctype varchar, colliculocale varchar, collversion varchar
pg_catalog.pg_constraint: oid int4, conname varchar, connamespace int4, contype varchar, condeferrable bool, convalidated bool, conrelid int4, contypid int4, conindid int4, conparentid int4, confrelid int4, confupdtype varchar, confdeltype varchar, confmatchtype varchar, conislocal bool, coninhcount int4, connoinherit bool, conkey int2[], confkey int2[], conpfeqop int4[], conppeqop int4[], conffeqop int4[], confdelsetcols int2[], conexclop int4[], conbin varchar
pg_catalog.pg_conversion*: oid int4, conname varchar, connamespace int4, conowner int4, conforencoding int2, contoencoding int2, conproc int4, condefault bool
pg_catalog.pg_database*: oid int4, datname varchar, datdba int4, encoding int4, datcollate varchar, datctype varchar, datistemplate bool, datallowconn bool, datconnlimit int4, dattablespace int4, datacl varchar[]
pg_catalog.pg_depend*: classid int4, objid int4, objsubid int2, refclassid int4, refobjid int4, refobjsubid int2, deptype varchar
pg_catalog.pg_description*: objoid int4, classoid int4, objsubid int4, description varchar
pg_catalog.pg_enum*: oid int4, enumtypid int4, enumsortorder float4, enumlabel varchar
pg_catalog.pg_extension*: oid int4, extname varchar, extowner int4, extnamespace int4, extrelocatable bool, extversion varchar, extconfig int4[], extcondition varchar[]
pg_catalog.pg_index*: indexrelid int4, indrelid int4, indnatts int2, indnkeyatts int2, indisunique bool, indkey int2[], indoption int2[], indexprs varchar, indpred varchar, indisprimary bool, indclass int4[], indisexclusion bool, indimmediate bool, indisclustered bool, indisvalid bool, indcheckxmin bool, indisready bool, indislive bool, indisreplident bool
pg_catalog.pg_indexes*: schemaname varchar, tablename varchar, indexname varchar, tablespace varchar, indexdef varchar
pg_catalog.pg_inherits*: inhrelid int4, inhparent int4, inhseqno int4, inhdetachpending bool
pg_catalog.pg_language*: oid int4, lanname varchar, lanowner int4, lanispl bool, lanpltrusted bool, lanplcallfoid int4, laninline int4, lanvalidator int4, lanacl varchar[]
pg_catalog.pg_locks*: locktype varchar, database int4, relation int4, page int4, tuple int2, virtualxid varchar, transactionid int4, classid int4, objid int4, objsubid int2, virtualtransaction varchar, pid int4, mode varchar, granted bool, fastpath bool, waitstart varchar
pg_catalog.pg_matviews*: schemaname varchar, matviewname varchar, matviewowner int4, tablespace varchar, hasindexes bool, ispopulated bool, definition varchar
pg_catalog.pg_namespace*: oid int4, nspname varchar, nspowner int4, nspacl varchar[]
pg_catalog.pg_opclass*: oid int4, opcmethod int4, opcname varchar, opcnamespace int4, opcowner int4, opcfamily int4, opcintype int4, opcdefault bool, opckeytype int4
pg_catalog.pg_operator*: oid int4, oprname varchar, oprnamespace int4, oprowner int4, oprkind varchar, oprcanmerge bool, oprcanhash bool, oprleft int4, oprright int4, oprresult int4, oprcom int4, oprnegate int4, oprcode int4, oprrest int4, oprjoin int4
pg_catalog.pg_partitioned_table*: partrelid int4, partstrat varchar, partnatts int2, partdefid int4, partattrs int2[], partclass int4[], partcollation int4[], partexprs varchar
pg_catalog.pg_proc*: oid int4, proname varchar, pronamespace int4, proowner int4, proargdefaults int4, prorettype int4, prokind varchar, proargtypes int4[]
pg_catalog.pg_range*: rngtypid int4, rngsubtype int4, rngmultitypid int4, rngcollation int4, rngsubopc int4, rngcanonical varchar, rngsubdiff varchar
pg_catalog.pg_rewrite*: oid int4, rulename varchar, ev_class int4, ev_type varchar, ev_enabled varchar, is_instead bool, ev_qual varchar, ev_action varchar
pg_catalog.pg_roles*: oid int4, rolname varchar, rolsuper bool, rolinherit bool, rolcreaterole bool, rolcreatedb bool, rolcanlogin bool, rolreplication bool, rolconnlimit int4, rolvaliduntil timestamptz, rolbypassrls bool, rolpassword varchar
pg_catalog.pg_sequence*: seqrelid int4, seqtypid int4, seqstart int8, seqincrement int8, seqmax int8, seqmin int8, seqcache int8, seqcycle bool
pg_catalog.pg_sequences*: schemaname varchar, sequencename varchar, sequenceowner varchar, increment_by int8, last_value int8, cycle bool, start_value int8, max_value int8, min_value int8
pg_catalog.pg_settings: name varchar, setting varchar, short_desc varchar, context varchar
pg_catalog.pg_shadow*: usename varchar, usesysid int4, usecreatedb bool, usesuper bool, userepl bool, usebypassrls bool, passwd varchar, valuntil timestamptz, useconfig varchar[]
pg_catalog.pg_shdescription*: objoid int4, classoid int4, description varchar
pg_catalog.pg_stat_activity*: pid int4, datid int4, datname varchar, leader_pid int4, usesysid int4, usename varchar, application_name varchar, client_addr varchar, client_hostname varchar, client_port int2
pg_catalog.pg_stat_user_tables*: relid int4, schemaname varchar, relname varchar, seq_scan int8, last_seq_scan timestamptz, seq_tup_read int8, idx_scan int8, last_idx_scan timestamptz, idx_tup_fetch int8, n_tup_ins int8, n_tup_del int8, n_tup_hot_upd int8, n_tup_newpage_upd int8, n_live_tup int8, n_dead_tup int8, n_mod_since_analyze int8, n_ins_since_vacuum int8, last_vacuum timestamptz, last_autovacuum timestamptz, last_analyze timestamptz, last_autoanalyze timestamptz, vacuum_count int8, autovacuum_count int8, analyze_count int8, autoanalyze_count int8
pg_catalog.pg_tables*: schemaname varchar, tablename varchar, tableowner varchar, tablespace varchar
pg_catalog.pg_tablespace*: oid int4, spcname varchar, spcowner int4, spcacl varchar[], spcoptions varchar
pg_catalog.pg_trigger*: oid int4, tgrelid int4, tgparentid int4, tgname varchar, tgfoid int4, tgtype int2, tgenabled varchar, tgisinternal bool, tgconstrrelid int4, tgconstrindid int4, tgconstraint int4, tgdeferrable bool, tginitdeferred bool, tgnargs int2, tgattr int2[], tgargs bytea, tgqual varchar, tgoldtable varchar, tgnewtable varchar
pg_catalog.pg_type: oid int4, typname varchar, typelem int4, typarray int4, typinput varchar, typnotnull bool, typbasetype int4, typtypmod int4, typcollation int4, typlen int4, typnamespace int4, typtype varchar, typdelim varchar, typrelid int4, typdefault varchar, typcategory varchar, typreceive int4
pg_catalog.pg_user*: usesysid int4, usename varchar, usecreatedb bool, usesuper bool, passwd varchar
pg_catalog.pg_views*: schemaname varchar, viewname varchar, viewowner varchar, definition varchar
rw_catalog.iceberg_namespace_properties: catalog_name varchar, namespace varchar, property_key varchar, property_value varchar
rw_catalog.iceberg_tables: catalog_name varchar, table_namespace varchar, table_name varchar, metadata_location varchar, previous_metadata_location varchar, iceberg_type varchar
rw_catalog.rw_actor_id_to_ddl*: actor_id int4, fragment_id int4, job_id int4, schema_id int4, ddl_type varchar, name varchar
rw_catalog.rw_actor_infos: actor_id int4, fragment_id int4, node jsonb, dispatcher jsonb
rw_catalog.rw_actor_splits: actor_id int4, split_id varchar, source_id int4, fragment_id int4, fragment_type varchar
rw_catalog.rw_actors: actor_id int4, fragment_id int4, worker_id int4, state varchar
rw_catalog.rw_backfill_info: job_id int4, fragment_id int4, backfill_state_table_id int4, backfill_target_relation_id int4, backfill_type varchar, backfill_epoch int8
rw_catalog.rw_cdc_progress: job_id int4, split_total_count int8, split_backfilled_count int8, split_completed_count int8
rw_catalog.rw_columns: relation_id int4, name varchar, position int4, is_hidden bool, is_primary_key bool, is_distribution_key bool, is_generated bool, is_nullable bool, generation_expression varchar, data_type varchar, type_oid int4, type_len int2, udt_type varchar
rw_catalog.rw_connections: id int4, name varchar, schema_id int4, owner int4, type_ varchar, provider varchar, acl varchar[], connection_params varchar
rw_catalog.rw_databases: id int4, name varchar, owner int4, acl varchar[], resource_group varchar, barrier_interval_ms int4, checkpoint_frequency int8
rw_catalog.rw_ddl_progress: ddl_id int8, ddl_statement varchar, create_type varchar, progress varchar, initialized_at timestamptz, is_serverless_backfill bool, backfill_type varchar
rw_catalog.rw_depend: objid int4, refobjid int4
rw_catalog.rw_description: objoid int4, classoid int4, objsubid int4, description varchar
rw_catalog.rw_event_logs: unique_id varchar, timestamp timestamptz, event_type varchar, info jsonb
rw_catalog.rw_features: name varchar, description varchar, available bool
rw_catalog.rw_fragment_backfill_progress*: job_id int4, fragment_id int4, job_name varchar, upstream_table_name varchar, progress varchar
rw_catalog.rw_fragment_id_to_ddl*: fragment_id int4, job_id int4, schema_id int4, ddl_type varchar, name varchar
rw_catalog.rw_fragment_infos: fragment_id int4, table_id int4, distribution_type varchar, state_table_ids int4[], upstream_fragment_ids int4[], flags varchar[], parallelism int4, max_parallelism int4, parallelism_policy varchar, node jsonb
rw_catalog.rw_fragment_parallelism*: id int4, name varchar, relation_type varchar, fragment_id int4, distribution_type varchar, state_table_ids int4[], upstream_fragment_ids int4[], flags varchar[], parallelism int4, max_parallelism int4, parallelism_policy varchar
rw_catalog.rw_fragments: fragment_id int4, table_id int4, distribution_type varchar, state_table_ids int4[], upstream_fragment_ids int4[], flags varchar[], parallelism int4, max_parallelism int4, parallelism_policy varchar
rw_catalog.rw_functions: id int4, name varchar, schema_id int4, owner int4, type varchar, arg_type_ids int4[], return_type_id int4, language varchar, link varchar, acl varchar[], always_retry_on_network_error bool, created_at timestamptz, created_at_cluster_version varchar
rw_catalog.rw_hummock_branched_objects: object_id int8, compaction_group_id int8, sst_id int8[]
rw_catalog.rw_hummock_checkpoint_version: version_id int8, compaction_group jsonb
rw_catalog.rw_hummock_compact_task_assignment: compaction_group_id int8, task_id int8, select_level int4, target_level int4, task_type int4, task_status int4, base_level int4, gc_delete_keys bool, target_file_size int8, target_sub_level_id int8, compression_algorithm int4, table_ids jsonb, existing_table_ids jsonb
rw_catalog.rw_hummock_compact_task_progress: compaction_group_id int8, task_id int8, num_ssts_sealed int4, num_ssts_uploaded int4, num_progress_key int8, num_pending_read_io int8, num_pending_write_io int8
rw_catalog.rw_hummock_compaction_group_configs: id int8, parent_id int8, member_tables jsonb, compaction_config jsonb, active_write_limit jsonb
rw_catalog.rw_hummock_current_version: version_id int8, compaction_group jsonb
rw_catalog.rw_hummock_meta_configs: config_name varchar, config_value varchar
rw_catalog.rw_hummock_pinned_versions: worker_node_id int4, min_pinned_version_id int8
rw_catalog.rw_hummock_snapshot: table_id int4, committed_epoch int8
rw_catalog.rw_hummock_sstables: sstable_id int8, object_id int8, compaction_group_id int8, level_id int4, sub_level_id int8, level_type int4, key_range_left bytea, key_range_right bytea, right_exclusive bool, file_size int8, meta_offset int8, stale_key_count int8, total_key_count int8, min_epoch int8, max_epoch int8, uncompressed_file_size int8, range_tombstone_count int8, bloom_filter_kind int4, filter_type int4, filter_layout int4, table_ids jsonb, sst_size int8
rw_catalog.rw_hummock_table_change_log: table_id int4, change_log jsonb
rw_catalog.rw_hummock_table_watermark: table_id int4, vnode_id int2, epoch int8, watermark bytea, direction varchar
rw_catalog.rw_hummock_version_deltas: id int8, prev_id int8, trivial_move bool, group_deltas jsonb
rw_catalog.rw_iceberg_all_files: source_id int4, schema_name varchar, source_name varchar, content int4, file_path varchar, file_format varchar, record_count int8, file_size_in_bytes int8, equality_ids int4[], sort_order_id int4
rw_catalog.rw_iceberg_compaction_schedules: sink_id int4, schema_name varchar, sink_name varchar, task_type varchar, trigger_interval_sec int8, trigger_snapshot_count int8, schedule_state varchar, next_compaction_after_sec int8, pending_snapshot_count int8, is_triggerable bool
rw_catalog.rw_iceberg_files: source_id int4, schema_name varchar, source_name varchar, content varchar, file_path varchar, file_format varchar, record_count int8, file_size_in_bytes int8, equality_ids int4[], sort_order_id int4
rw_catalog.rw_iceberg_snapshots: source_id int4, schema_name varchar, source_name varchar, sequence_number int8, snapshot_id int8, timestamp_ms timestamptz, manifest_list varchar, summary jsonb
rw_catalog.rw_indexes: id int4, name varchar, primary_table_id int4, key_columns int2[], include_columns int2[], schema_id int4, owner int4, definition varchar, acl varchar[], initialized_at timestamptz, created_at timestamptz, initialized_at_cluster_version varchar, created_at_cluster_version varchar, background_ddl bool
rw_catalog.rw_internal_table_info*: id int4, name varchar, job_id int4, job_name varchar, job_type varchar, schema_name varchar, owner varchar
rw_catalog.rw_internal_tables: id int4, name varchar, schema_id int4, job_id int4, owner int4, definition varchar, acl varchar[], initialized_at timestamptz, created_at timestamptz, initialized_at_cluster_version varchar, created_at_cluster_version varchar
rw_catalog.rw_kafka_job_lag*: job_id int4, source_id int4, fragment_id int4, partition_id varchar, lag_phase varchar, high_watermark int8, consumer_offset int8, lag int8
rw_catalog.rw_kafka_source_metrics: source_id int4, partition_id varchar, high_watermark int8, latest_offset int8
rw_catalog.rw_materialized_views: id int4, name varchar, schema_id int4, schema_name varchar, owner int4, definition varchar, append_only bool, acl varchar[], initialized_at timestamptz, created_at timestamptz, initialized_at_cluster_version varchar, created_at_cluster_version varchar, background_ddl bool, status varchar
rw_catalog.rw_meta_snapshot: meta_snapshot_id int8, hummock_version_id int8, remarks varchar, state_table_info jsonb, rw_version varchar
rw_catalog.rw_rate_limit: fragment_id int4, fragment_type varchar[], node_name varchar, table_id int4, rate_limit int4
rw_catalog.rw_recovery_info*: database_id int4, database_name varchar, recovery_state varchar, last_database_event varchar, last_global_event varchar, in_global_running bool, in_global_recovering bool
rw_catalog.rw_refresh_table_state: table_id int4, current_status varchar, last_trigger_time varchar, last_success_time varchar, trigger_interval_secs int8
rw_catalog.rw_relation_info: schemaname varchar, relationname varchar, relationowner int4, definition varchar, relationtype varchar, relationid int4, relationtimezone varchar, fragments varchar, initialized_at timestamptz, created_at timestamptz, initialized_at_cluster_version varchar, created_at_cluster_version varchar
rw_catalog.rw_relations*: id int4, name varchar, relation_type varchar, schema_id int4, owner int4, definition varchar, acl varchar[]
rw_catalog.rw_resource_groups*: name varchar, streaming_workers int8, parallelism int8, databases int8, streaming_jobs int8
rw_catalog.rw_schemas: id int4, name varchar, owner int4, acl varchar[]
rw_catalog.rw_secrets: id int4, schema_id int4, name varchar, owner int4, acl varchar[]
rw_catalog.rw_sink_decouple*: sink_id int4, is_decouple bool, watermark_vnode_count int4
rw_catalog.rw_sink_log_store_tables: sink_id int4, internal_table_id int4
rw_catalog.rw_sinks: id int4, name varchar, schema_id int4, owner int4, connector varchar, sink_type varchar, connection_id int4, definition varchar, target_table_name varchar, acl varchar[], initialized_at timestamptz, created_at timestamptz, initialized_at_cluster_version varchar, created_at_cluster_version varchar, background_ddl bool, connector_props jsonb, format_encode_options jsonb
rw_catalog.rw_sources: id int4, name varchar, schema_id int4, owner int4, connector varchar, columns varchar[], format varchar, row_encode varchar, append_only bool, associated_table_id int4, connection_id int4, definition varchar, acl varchar[], initialized_at timestamptz, created_at timestamptz, initialized_at_cluster_version varchar, created_at_cluster_version varchar, is_shared bool, connector_props jsonb, format_encode_options jsonb
rw_catalog.rw_streaming_job_config: id int4, name varchar, database_id int4, key varchar, value varchar
rw_catalog.rw_streaming_job_info*: id int4, name varchar, database_name varchar, status varchar, parallelism varchar, max_parallelism int4, resource_group varchar
rw_catalog.rw_streaming_jobs: id int4, name varchar, database_id int4, status varchar, parallelism varchar, max_parallelism int4, resource_group varchar
rw_catalog.rw_streaming_parallelism*: id int4, name varchar, relation_type varchar, parallelism varchar, max_parallelism int4
rw_catalog.rw_subscriptions: id int4, name varchar, schema_id int4, schema_name varchar, owner int4, definition varchar, retention_seconds int8, acl varchar[], initialized_at timestamptz, created_at timestamptz, initialized_at_cluster_version varchar, created_at_cluster_version varchar
rw_catalog.rw_system_tables: id int4, name varchar, schema_id int4, owner int4, definition varchar, acl varchar[]
rw_catalog.rw_table_fragments: table_id int4, status varchar, parallelism varchar, max_parallelism int4
rw_catalog.rw_table_stats: id int4, total_key_count int8, total_key_size int8, total_value_size int8
rw_catalog.rw_tables: id int4, name varchar, schema_id int4, owner int4, definition varchar, append_only bool, refreshable bool, acl varchar[], initialized_at timestamptz, created_at timestamptz, initialized_at_cluster_version varchar, created_at_cluster_version varchar
rw_catalog.rw_types: id int4, name varchar, input_oid varchar, typelem int4, typarray int4
rw_catalog.rw_unmigrated_tables: id int4, name varchar
rw_catalog.rw_user_secrets: id int4, password varchar
rw_catalog.rw_users: id int4, name varchar, is_super bool, create_db bool, create_user bool, can_login bool, is_admin bool
rw_catalog.rw_views: id int4, name varchar, schema_id int4, owner int4, definition varchar, acl varchar[], created_at timestamptz, created_at_cluster_version varchar
rw_catalog.rw_worker_actor_count*: worker_id int4, parallelism int4, actor_count int8
rw_catalog.rw_worker_nodes: id int4, host varchar, port varchar, type varchar, state varchar, parallelism int4, is_streaming bool, is_serving bool, internal_rpc_host_addr varchar, rw_version varchar, system_total_memory_bytes int8, system_total_cpu_cores int8, started_at timestamptz, resource_group varchar, is_iceberg_compactor bool
rw_catalog.rw_watermark_metrics: job_id int4, schema_name varchar, job_name varchar, operator_id int4, column_index int4, late_rows int8, null_rows int8
`;

/**
 * What PostgreSQL has and RisingWave lacks, for programs such as psql that ask for it by name. No
 * list of tables and no `SELECT *` shows these. The columns are NULL where no rows are given.
 */
export const HIDDEN_TABLES = `
pg_catalog.pg_class: reltoastrelid int4, reltuples float4, relhasindex bool, relisshared bool, relchecks int2, relhasrules bool, relhastriggers bool, relhassubclass bool, relrowsecurity bool, relforcerowsecurity bool, relispopulated bool, relreplident varchar, reloftype int4, relacl varchar[], relfilenode int4
pg_catalog.pg_attribute: attstorage varchar, attstattarget int4, attacl varchar[], attfdwoptions varchar[], attislocal bool, attinhcount int4
pg_catalog.pg_constraint: condeferred bool
pg_catalog.pg_policy: oid int4, polname varchar, polrelid int4, polcmd varchar, polpermissive bool, polroles int4[], polqual varchar, polwithcheck varchar
pg_catalog.pg_statistic_ext: oid int4, stxrelid int4, stxname varchar, stxnamespace int4, stxowner int4, stxkeys int2[], stxkind varchar[], stxstattarget int4
pg_catalog.pg_publication: oid int4, pubname varchar, pubowner int4, puballtables bool, pubinsert bool, pubupdate bool, pubdelete bool, pubtruncate bool, pubviaroot bool
pg_catalog.pg_publication_rel: oid int4, prpubid int4, prrelid int4
pg_catalog.pg_foreign_table: ftrelid int4, ftserver int4, ftoptions varchar[]
pg_catalog.pg_foreign_server: oid int4, srvname varchar, srvowner int4, srvfdw int4, srvoptions varchar[]
pg_catalog.pg_default_acl: oid int4, defaclrole int4, defaclnamespace int4, defaclobjtype varchar, defaclacl varchar[]
pg_catalog.pg_db_role_setting: setdatabase int4, setrole int4, setconfig varchar[]
`;

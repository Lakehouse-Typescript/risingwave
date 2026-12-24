/** Words that RisingWave puts in quotes when they are the name of something. Most of them can be used without quotes too. */
export const KEYWORDS: ReadonlySet<string> = new Set(
	`
		abort abs action adaptive add aggregate all allocate alter analyse analyze and any append are array array_agg array_max_cardinality as asc asensitive
		asof asymmetric at atomic authorization auto avg backfill_parallelism backup base64 begin begin_frame begin_partition between bigint binary bit_length
		blob bool boolean both by bytea cache call called cancel cardinality cascade cascaded case cast ceil ceiling chain char character characteristics
		character_length char_length check clob close cluster coalesce collate collation collect column columns comment commit committed compaction
		concurrently condition config conflict confluent connect connection connections connector constraint contains convert copy corr corresponding count
		covar_pop covar_samp create cross cube cume_dist current current_catalog current_date current_default_transform_group current_path current_role
		current_row current_schema current_time current_timestamp current_transform_group_for_type current_user cursor cursors cycle data database databases
		date day deallocate dec decimal declare default deferrable deferred delete delimited dense_rank deref desc describe deterministic directory discard
		disconnect distinct distributed do dot double drop dynamic each element else emit encode end end-exec end_frame end_partition engine equals error
		escape event every except exclude exec execute exists exp explain external extract false fetch file filter first first_value float floor flush
		following for foreign format fragment fragments frame_row free freeze from full function functions fusion gap get global grant granted group grouping
		groups having header hold hour identity if ignore ilike immediately immutable in include index indexes indicator initially inner inout insensitive
		insert int integer internal intersect intersection interval into is isnull isolation job jobs join json key keys kill language large last lateral
		leading left level like limit link ln local localtime localtimestamp location lower map match materialized max member merge message meta method min
		minute mod modifies module month multiset national native natural nchar nclob new next no none normalize noscan not nothing notnull nth_value ntile
		null nullif nulls numeric object occurrences_regex octet_length of offset old on only open operator option or order ordinality others out outer
		outputformat over overlaps overlay overwrite owner parallelism parameter parquet partition partitioned partitions percent percentile_cont
		percentile_disc percent_rank period placing plan portion position position_regex power precedes preceding precision prepare primary privileges
		procedure processlist purge range rank rcfile read reads real recover recursive ref references referencing refresh registry regr_avgx regr_avgy
		regr_count regr_intercept regr_r2 regr_slope regr_sxx regr_sxy regr_syy release rename repair repeatable replace reset resource_group restrict result
		retention return returning returns revoke right rollback rollup row rowid rows row_number runtime savepoint scalar schema schemas scope scroll search
		second secret secrets select sensitive sequence sequencefile sequences serde serializable session session_user set sets show similar since sink sinks
		smallint snapshot snapshots some sort source sources specific specifictype sql sqlexception sqlstate sqlwarning sqrt stable start static statistics
		stddev_pop stddev_samp stdin stdout stored string struct submultiset subscription subscriptions substring substring_regex succeeds sum swap symmetric
		sync system system_time system_user system_version table tables tablesample tblproperties temp temporary text textfile then ties time timestamp
		timezone_hour timezone_minute tinyint to top trailing transaction translate translate_regex translation treat trigger trim trim_array true truncate
		try_cast ttl type uescape unbounded uncommitted union unique unknown unnest update upper usage use user using uuid vacuum validate value values
		value_of varbinary varchar variadic varying var_pop var_samp verbose version versioning view views virtual volatile wait watermark when whenever where
		width_bucket window with within without work write xml xor yaml year zone
	`
		.trim()
		.split(/\s+/),
);

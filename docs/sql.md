# SQL

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

[Tables](#tables) · [Materialized views](#materialized-views) · [Time windows and watermarks](#time-windows-and-watermarks) · [JSON, arrays, structs and maps](#json-arrays-structs-and-maps) · [Functions](#functions) · [Changing things](#changing-things) · [What is different from RisingWave](#what-is-different-from-risingwave) · [What is different from PostgreSQL](#what-is-different-from-postgresql) · [Nullable values in subqueries](#nullable-values-in-subqueries)

The language is that of RisingWave 3.1, so its
[documentation](https://docs.risingwave.com/sql/overview) applies. This page
shows the main parts and says what is different.

## Tables

```sql
CREATE TABLE orders (
	id int PRIMARY KEY,
	customer varchar NOT NULL,
	amount numeric,
	tags varchar[],
	placed timestamptz DEFAULT now(),
	cents bigint AS (amount * 100)::bigint
);

INSERT INTO orders (id, customer, amount, tags) VALUES
	(1, 'a', 12.50, ARRAY['new']),
	(2, 'b', 3, NULL),
	(3, 'a', 20, ARRAY['gift', 'fast']);

UPDATE orders SET amount = 4 WHERE id = 2 RETURNING id, cents;
```

```text
id  cents
2   400
```

A second row with the same primary key takes the place of the first.
`ON CONFLICT DO NOTHING` keeps the first, `ON CONFLICT DO UPDATE IF NOT NULL`
applies non-NULL column values, and `WITH VERSION COLUMN (…)` keeps the
row with the highest version. When a connector moves a primary key, the
incoming version must match or exceed the versions at both keys. With
`DO NOTHING`, a move requires an available destination. Each Canal update
applies these checks to all its rows together.

`APPEND ONLY` tables accept inserts exclusively. Views on them use less
memory.

## Materialized views

```sql
CREATE MATERIALIZED VIEW customers AS
SELECT customer, count(*) AS orders, sum(amount) AS total, array_agg(id ORDER BY id) AS ids
FROM orders
GROUP BY customer;

SELECT * FROM customers ORDER BY customer;
```

```text
customer  orders  total  ids
a         2       32.50  [1,3]
b         1       4      [2]
```

A view follows its tables, and other views can build on it. These are kept up
to date row by row:

- inner, left, right, full, semi and anti joins with equality or inequality
  conditions, plus cross joins
- `GROUP BY`, `GROUPING SETS`, `CUBE`, `ROLLUP`, `HAVING`, `DISTINCT`,
  `DISTINCT ON`, and all aggregates with `DISTINCT`, `ORDER BY` and `FILTER`
- window functions, and the first rows of each group with `row_number()`,
  `rank()` or `dense_rank()`
- `UNION`, `INTERSECT`, `EXCEPT`, `ORDER BY … LIMIT`
- subqueries, also correlated ones, and `LATERAL`
- `unnest`, `generate_series` and other functions that give rows
- filters with `now()`, which let go of rows as time passes

```sql
CREATE MATERIALIZED VIEW best AS
SELECT customer, id, amount FROM (
	SELECT *, row_number() OVER (PARTITION BY customer ORDER BY amount DESC) AS place FROM orders
) WHERE place = 1;

SELECT * FROM best ORDER BY customer;
```

```text
customer  id  amount
a         3   20
b         2   4
```

`CREATE INDEX name ON relation (columns) INCLUDE (…)` makes lookups by other
columns than the key fast. An index is a view, too: it takes memory and time
with every change.

## Time windows and watermarks

`tumble()` and `hop()` group rows into time windows. A watermark sets the
cutoff for late rows. With `EMIT ON WINDOW CLOSE`, each window emits one
result when the watermark closes it. The engine drops later rows for that window.

A filter compares a whole input chunk with the watermark from before that
chunk. The maximum timestamp in the chunk advances the watermark for the
next one. A timestamp equal to the watermark passes. Once a watermark exists,
earlier timestamps and NULL timestamps are dropped. An INSERT count reports
submitted rows, so it can exceed the number retained. The database reports
late and null drops separately through `db.problems` and `onProblem`.
The diagnostic counter counts each dropped row separately, even within a single chunk.

Query `rw_catalog.rw_watermark_metrics` for `schema_name`, `job_name`, and
the counts of rejected positive changes with old timestamps (`late_rows`)
or missing timestamps (`null_rows`). These counters are local to each running
filter and restart at zero when the job is rebuilt or the database reopens.
The watermark itself survives a restart. Operator and column indexes start at zero.

```sql
SET implicit_flush = true;

CREATE TABLE views (page varchar, at timestamp, WATERMARK FOR at AS at - INTERVAL '10 seconds') APPEND ONLY;

CREATE MATERIALIZED VIEW per_minute AS
SELECT window_start, count(*) AS views
FROM tumble(views, at, INTERVAL '1 minute')
GROUP BY window_start
EMIT ON WINDOW CLOSE;

INSERT INTO views VALUES ('/', '2024-01-01 10:00:05'), ('/a', '2024-01-01 10:00:59'), ('/', '2024-01-01 10:01:20');

SELECT * FROM per_minute;
```

```text
window_start         views
2024-01-01 10:00:00  2
```

## JSON, arrays, structs and maps

```sql
SELECT
	'{"user": {"name": "Ada", "langs": ["en", "fr"]}}'::jsonb #>> '{user,name}' AS name,
	array_transform(ARRAY[1, 2, 3], |x| x * 10) AS tens,
	(ROW(1, 'x')::struct<a int, b varchar>).b AS field,
	MAP {'a': 1, 'b': 2}['b'] AS found;
```

```text
name  tens        field  found
Ada   [10,20,30]  x      2
```

## Functions

```sql
CREATE FUNCTION with_tax(amount numeric) RETURNS numeric LANGUAGE sql AS $$ SELECT round(amount * 1.2, 2) $$;

CREATE FUNCTION initials(name varchar) RETURNS varchar LANGUAGE javascript AS $$
	return name.split(" ").map((part) => part[0]).join("");
$$;

CREATE FUNCTION greet(varchar) RETURNS varchar LANGUAGE typescript AS 'greet';

SELECT with_tax(10), initials('Ada Lovelace'), greet('Ada');
```

```text
with_tax  initials  greet
12.0      AL        Hello Ada
```

`LANGUAGE javascript` has to be allowed with the option `javascript`, and
`LANGUAGE typescript` names a [function of the program](api.md#functions-of-your-own).
Values of `bigint` are a `bigint` in both, and `numeric` is a number.

There are 271 built-in functions. `SHOW FUNCTIONS` lists your own.

## Changing things

`ALTER` renames relations and columns, adds and drops columns of tables, moves
relations between schemas, changes owners, options, rate limits and secrets,
and swaps two relations with `ALTER MATERIALIZED VIEW a SWAP WITH b`.
`DROP … CASCADE` takes along what depends on it.

```sql
ALTER TABLE orders ADD COLUMN note varchar DEFAULT 'none';
SHOW CREATE TABLE views;
DROP TABLE orders CASCADE;
```

## What is different from RisingWave

- Clients of this package see their own writes at once. Clients of the server
  see them with the next epoch, as in RisingWave. `SET implicit_flush` changes
  it for both.
- `EXPLAIN` has a text of its own.
- `FOR SYSTEM_TIME AS OF` reads history starting at the later of two events,
  the last database open and the point when you enabled retention with
  `ALTER SYSTEM SET time_travel_retention_ms`.
- The engine accepts settings such as `streaming_parallelism` for compatibility
  and manages parallelism internally.
- Additional SQL features include cross joins and window functions over all
  rows in materialized views, `PREPARE` and `EXECUTE`, SQL function parameters
  by name or number, and dropping several relations in one statement.
- A regular expression that takes longer than a second, such as `^(a+)+$` on a
  long text, ends with the error `54001`. In a view its value is NULL, as for
  every other error.

[Compatibility](compatibility.md) has the whole list.

## What is different from PostgreSQL

This package follows RisingWave semantics for these PostgreSQL expressions.

- Rows are equal when their parts are, and NULL is then equal to NULL. So
  `ROW(1, NULL) = ROW(1, NULL)` is true, and `(a, b) IN (SELECT …)` finds rows
  with NULLs.
- `sum(x) OVER (ORDER BY g)` counts row by row, as if it said `ROWS`. In
  PostgreSQL rows with the same `g` get the same sum.
- `ROLLUP`, `CUBE` and `GROUPING SETS` return an empty result for an empty
  table, including the grand total grouping set.
- `power` and `exp` of a `numeric` are exact to about 8 digits, though they show
  more. Those of `double precision` are exact to 15.
- `lower` and `upper` change only A to Z: `lower('É')` is `É`.
- `to_jsonb(NULL)` returns JSON `null`, distinct from SQL NULL.
- Primary keys accept NULL. An insert with an existing key replaces that row.
  Enforce uniqueness beyond the primary key, checks and foreign keys in your application.
- Use `varchar` for text and `numeric` for decimals. Declare both types on
  their own and enforce fixed widths and precision in your application.
- Use clock syntax for fractional intervals, such as `INTERVAL '00:00:00.5'`
  for half a second or `INTERVAL '00:00:00.1'` for 100 ms.
- Each statement executes independently.

## Nullable values in subqueries

Scalar `NOT IN` follows [PostgreSQL subquery semantics](https://www.postgresql.org/docs/current/functions-subquery.html#FUNCTIONS-SUBQUERY-NOTIN)
in filters, expressions and materialized views. A value passes the filter
when every comparison is false. An empty subquery accepts every value,
including `NULL`. With a `NULL` among the results, each comparison set
contains either a match or an unknown, so the filter returns zero rows.

```sql
CREATE TABLE seen (id int, note varchar);
INSERT INTO seen VALUES (1, 'a'), (NULL, 'b');

SELECT count(*) AS remaining FROM (VALUES (1), (2)) AS v (x)
WHERE x NOT IN (SELECT id FROM seen);
```

```text
remaining
0
```

To compare only with known IDs, filter the subquery explicitly.

```sql
SELECT x FROM (VALUES (1), (2)) AS v (x)
WHERE x NOT IN (SELECT id FROM seen WHERE id IS NOT NULL);
```

```text
x
2
```

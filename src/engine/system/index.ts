import type { Catalog } from "../../catalog/catalog.ts";
import { hiddenRelations, systemRelations } from "./table.ts";
import "./pg.ts";
import "./information.ts";
import "./rw.ts";

/** Adds the tables of `pg_catalog`, `information_schema` and `rw_catalog`. */
export function addSystemTables(catalog: Catalog): void {
	for (const t of [...systemRelations, ...hiddenRelations]) catalog.system.set(`${t.schema}.${t.name}`, t);
}

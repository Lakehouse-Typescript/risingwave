import { RisingWave } from "risingwave";

const db = await RisingWave.open();

try {
	await db.exec(`
		CREATE TABLE purchases (customer varchar, amount numeric);
		CREATE MATERIALIZED VIEW totals AS
			SELECT customer, count(*) AS orders, sum(amount) AS total
			FROM purchases GROUP BY customer;
	`);
	await db.query("INSERT INTO purchases VALUES ('a', 12), ('b', 20), ('a', 34.50)");

	async function showTotal(id: string) {
		const { rows } = await db.query("SELECT * FROM totals WHERE customer = $1", [id]);
		for (const { customer, orders, total } of rows) console.log(`${customer}: ${orders} orders, ${total}`);
	}
	await showTotal("a");
	await db.query("INSERT INTO purchases VALUES ('a', 1.25)");
	await showTotal("a");
} finally {
	await db.close();
}

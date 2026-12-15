// A D1-shaped wrapper over sql.js (SQLite compiled to wasm), with every migration in
// migrations/ applied in order, so tests run the Worker's real SQL against the real schema.
import initSqlJs from "sql.js";
import { readFileSync, readdirSync } from "node:fs";

const dir = new URL("../migrations/", import.meta.url);
let SQL: Awaited<ReturnType<typeof initSqlJs>> | null = null;

export async function sqlD1(opts: { upTo?: string } = {}) {
  SQL ??= await initSqlJs();
  const db = new SQL.Database();
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    if (opts.upTo && f > opts.upTo) break;
    db.exec(readFileSync(new URL(f, dir), "utf8"));
  }
  const rowsOf = (sql: string, args: any[]) => {
    const st = db.prepare(sql);
    st.bind(args.map((a) => (a === undefined ? null : a)));
    const out: any[] = [];
    while (st.step()) out.push(st.getAsObject());
    st.free();
    return out;
  };
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a),
    async first<T>(): Promise<T | null> {
      return (rowsOf(sql, args)[0] as T) ?? null;
    },
    async all<T>(): Promise<{ results: T[] }> {
      return { results: rowsOf(sql, args) as T[] };
    },
    async run() {
      rowsOf(sql, args);
      return { success: true, meta: { changes: db.getRowsModified() } };
    },
  });
  return {
    db: { prepare: (sql: string) => stmt(sql) } as unknown as D1Database,
    raw: db,
    rows: (sql = "SELECT * FROM verdicts ORDER BY created_at") => rowsOf(sql, []),
  };
}

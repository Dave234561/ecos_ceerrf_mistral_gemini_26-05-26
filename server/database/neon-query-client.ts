/**
 * Server-only compatibility layer for the exact query subset used by ECOS.
 * Never expose this builder or credentials to a browser. All values are bound
 * parameters; only allowlisted table names and checked SQL identifiers.
 * Default provider remains Supabase; see DATABASE_PROVIDER.
 */
import { Pool } from 'pg';

type Result = { data: any; error: { code: string; message: string; details?: string; hint?: string } | null; count: number | null };
type Executor = (sql: string, values: unknown[]) => Promise<{ rows: any[] }>;
type Row = Record<string, unknown>;
type Verb = 'select' | 'insert' | 'upsert' | 'update' | 'delete';
const tables = new Set([
  'evaluations', 'exchanges', 'lti_nonces', 'scenarios', 'session_summaries',
  'sessions', 'student_progress_snapshots', 'training_session_students',
  'training_session_teachers', 'training_sessions', 'user_roles', 'users',
]);
const jsonFields: Record<string, string[]> = {
  evaluations: ['scores', 'heuristic', 'criteria_details'],
  exchanges: ['metadata'],
  scenarios: ['evaluation_criteria'],
  session_summaries: ['summary_data', 'common_strengths', 'common_weaknesses', 'trends'],
  student_progress_snapshots: ['strengths', 'weaknesses', 'progress_indicators'],
};
const relations: Record<string, Record<string, string>> = {
  sessions: { scenarios: 'scenario_id' },
  student_progress_snapshots: { sessions: 'session_id', scenarios: 'scenario_id' },
};
const primaryKeys: Record<string, string> = { lti_nonces: 'nonce' };
const ident = (v: string) => {
  if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(v)) throw new Error('Unsupported database identifier');
  return '"' + v + '"';
};
function splitProjection(input: string): string[] {
  let depth = 0, start = 0;
  const parts: string[] = [];
  for (let i = 0; i < input.length; i++) {
    if (input[i] === '(') depth++;
    if (input[i] === ')') depth--;
    if (depth < 0) throw new Error('Invalid projection');
    if (input[i] === ',' && depth === 0) { parts.push(input.slice(start, i).trim()); start = i + 1; }
  }
  if (depth !== 0) throw new Error('Invalid projection');
  parts.push(input.slice(start).trim());
  return parts;
}
function selection(table: string, fields: string, allowJoins: boolean) {
  const projection: string[] = [], inner: string[] = [];
  const selected = splitProjection(fields || '*');
  for (const piece of selected) {
    if (piece === '*') { projection.push('t.*'); continue; }
    const match = /^([a-z_]+)(!inner)?\s*\(([^()]*)\)$/.exec(piece);
    if (!match) { projection.push('t.' + ident(piece)); continue; }
    if (!allowJoins) throw new Error('Embedded mutation results are unsupported');
    const [, relation, required, childFields] = match;
    const fk = relations[table]?.[relation];
    if (!fk) throw new Error('Unsupported database relation');
    const subColumns = splitProjection(childFields).map(c => 'r.' + ident(c));
    const condition = 'r."id" = t.' + ident(fk);
    const from = ' FROM public.' + ident(relation) + ' AS r WHERE ' + condition;
    projection.push('(SELECT row_to_json(embedded) FROM (SELECT ' + subColumns.join(', ') + from + ') AS embedded) AS ' + ident(relation));
    if (required) inner.push('EXISTS (SELECT 1' + from + ')');
  }
  return { projection: projection.join(', '), inner };
}
function safeError(e: unknown): NonNullable<Result['error']> {
  const error = e as { code?: string };
  const code = error?.code || 'ECOS_DB_QUERY';
  // Do not leak credentials, bound values, or student records in database errors.
  const messages: Record<string, string> = {
    '23505': 'duplicate key violates unique constraint',
    '23503': 'foreign key constraint violation',
    '23502': 'not-null constraint violation',
    '42P01': 'database relation does not exist',
    '42703': 'database column does not exist',
    '42501': 'database permission denied',
  };
  return { code, message: messages[code] || 'Database query failed' };
}

export class NeonQueryClient {
  constructor(private execute: Executor) {}
  from(table: string) { return new QueryBuilder(this.execute, table); }
}
class QueryBuilder implements PromiseLike<Result> {
  private verb: Verb = 'select';
  private returning = false;
  private projection = '*';
  private exactCount = false;
  private head = false;
  private cardinality: 'many' | 'single' | 'maybe' = 'many';
  private filters: string[] = [];
  private values: unknown[] = [];
  private sorting: string[] = [];
  private cap: number | null = null;
  private rows: Row[] = [];
  private conflict: string[] = [];
  private ignore = false;
  private pending?: Promise<Result>;
  constructor(private execute: Executor, private table: string) {}
  private bind(v: unknown) { this.values.push(v); return '$' + this.values.length; }
  private val(column: string, v: unknown) {
    return this.bind(v != null && jsonFields[this.table]?.includes(column) ? JSON.stringify(v) : v);
  }
  private field(column: string) { return 't.' + ident(column); }
  select(fields = '*', options?: { count?: 'exact'; head?: boolean }) {
    this.projection = fields;
    this.returning = true;
    this.exactCount = options?.count === 'exact';
    this.head = options?.head || false;
    return this;
  }
  insert(rows: Row | Row[]) { this.verb = 'insert'; this.rows = Array.isArray(rows) ? rows : [rows]; return this; }
  upsert(rows: Row | Row[], options: { onConflict?: string; ignoreDuplicates?: boolean } = {}) {
    this.verb = 'upsert'; this.rows = Array.isArray(rows) ? rows : [rows];
    this.conflict = (options.onConflict || primaryKeys[this.table] || 'id').split(',').map(s => s.trim());
    this.ignore = options.ignoreDuplicates || false;
    return this;
  }
  update(row: Row) { this.verb = 'update'; this.rows = [row]; return this; }
  delete() { this.verb = 'delete'; return this; }
  eq(c: string, v: unknown) { this.filters.push(this.field(c) + ' = ' + this.bind(v)); return this; }
  neq(c: string, v: unknown) { this.filters.push(this.field(c) + ' <> ' + this.bind(v)); return this; }
  gte(c: string, v: unknown) { this.filters.push(this.field(c) + ' >= ' + this.bind(v)); return this; }
  lte(c: string, v: unknown) { this.filters.push(this.field(c) + ' <= ' + this.bind(v)); return this; }
  is(c: string, v: null | boolean) {
    if (v !== null && typeof v !== 'boolean') throw new Error('Unsupported IS filter');
    this.filters.push(this.field(c) + ' IS ' + (v === null ? 'NULL' : v ? 'TRUE' : 'FALSE')); return this;
  }
  in(c: string, values: unknown[]) {
    this.filters.push(values.length ? this.field(c) + ' IN (' + values.map(v => this.bind(v)).join(',') + ')' : 'FALSE');
    return this;
  }
  contains(c: string, v: unknown) {
    if (!jsonFields[this.table]?.includes(c)) throw new Error('Unsupported containment filter');
    this.filters.push(this.field(c) + ' @> ' + this.bind(JSON.stringify(v)) + '::jsonb'); return this;
  }
  // Structured replacement of the only OR query; no raw PostgREST expressions.
  orCreatedOrAssigned(email: string, ids: number[]) {
    if (this.table !== 'training_sessions' || ids.some(id => !Number.isSafeInteger(id))) throw new Error('Unsupported OR filter');
    const owner = 't."created_by" = ' + this.bind(email);
    const assigned = ids.length ? 't."id" IN (' + ids.map(id => this.bind(id)).join(',') + ')' : 'FALSE';
    this.filters.push('(' + owner + ' OR ' + assigned + ')'); return this;
  }
  order(c: string, options: { ascending?: boolean; nullsFirst?: boolean } = {}) {
    this.sorting.push(this.field(c) + (options.ascending === false ? ' DESC' : ' ASC') + (options.nullsFirst === undefined ? '' : options.nullsFirst ? ' NULLS FIRST' : ' NULLS LAST'));
    return this;
  }
  limit(n: number) {
    if (!Number.isSafeInteger(n) || n < 0 || n > 10000) throw new Error('Invalid database limit');
    this.cap = n; return this;
  }
  single() { this.cardinality = 'single'; return this; }
  maybeSingle() { this.cardinality = 'maybe'; return this; }
  then<TResult1 = Result, TResult2 = never>(onfulfilled?: ((value: Result) => TResult1 | PromiseLike<TResult1>) | null, onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null): PromiseLike<TResult1 | TResult2> {
    this.pending ||= this.run();
    return this.pending.then(onfulfilled, onrejected);
  }
  private async run(): Promise<Result> {
    try {
      if (!tables.has(this.table)) return { data: null, error: { code: '42P01', message: 'database relation does not exist' }, count: null };
      const target = 'public.' + ident(this.table);
      const selectionResult = selection(this.table, this.projection, this.verb === 'select');
      const filters = [...this.filters, ...selectionResult.inner];
      const where = filters.length ? ' WHERE ' + filters.join(' AND ') : '';
      let sql: string;
      if (this.verb === 'select') {
        if (this.head && this.exactCount) {
          const result = await this.execute('SELECT count(*)::int AS n FROM ' + target + ' AS t' + where, this.values);
          return { data: null, error: null, count: result.rows[0].n };
        }
        // Match PostgREST's standard 1,000-row cap unless an explicit smaller limit is requested.
        sql = 'SELECT ' + selectionResult.projection + ' FROM ' + target + ' AS t' + where;
        if (this.sorting.length) sql += ' ORDER BY ' + this.sorting.join(', ');
        sql += ' LIMIT ' + Math.min(this.cap ?? 1000, 1000);
      } else {
        if (this.verb === 'insert' || this.verb === 'upsert') {
          if (!this.rows.length) return { data: this.returning ? [] : null, error: null, count: null };
          const columns = [...new Set(this.rows.flatMap(row => Object.keys(row)))];
          if (!columns.length) throw new Error('Empty row');
          sql = 'INSERT INTO ' + target + ' AS t (' + columns.map(ident).join(', ') + ') VALUES ';
          sql += this.rows.map(row => '(' + columns.map(c => Object.prototype.hasOwnProperty.call(row, c) ? this.val(c, row[c]) : 'DEFAULT').join(', ') + ')').join(', ');
          if (this.verb === 'upsert') {
            sql += ' ON CONFLICT (' + this.conflict.map(ident).join(', ') + ')';
            const updates = columns.filter(c => !this.conflict.includes(c));
            sql += this.ignore || !updates.length ? ' DO NOTHING' : ' DO UPDATE SET ' + updates.map(c => ident(c) + ' = EXCLUDED.' + ident(c)).join(', ');
          }
        } else {
          if (!this.filters.length) throw new Error('Unfiltered mutation denied');
          if (this.verb === 'update') {
            const entries = Object.entries(this.rows[0]);
            if (!entries.length) throw new Error('Empty update');
            sql = 'UPDATE ' + target + ' AS t SET ' + entries.map(([c, v]) => ident(c) + ' = ' + this.val(c, v)).join(', ') + where;
          } else sql = 'DELETE FROM ' + target + ' AS t' + where;
        }
        if (this.returning) sql += ' RETURNING ' + selectionResult.projection;
      }
      const result = await this.execute(sql, this.values);
      if (this.verb !== 'select' && !this.returning) return { data: null, error: null, count: null };
      const data = result.rows;
      if (this.cardinality !== 'many') {
        if (data.length === 0 && this.cardinality === 'maybe') return { data: null, error: null, count: null };
        if (data.length !== 1) return { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' }, count: null };
        return { data: data[0], error: null, count: null };
      }
      return { data, error: null, count: this.exactCount ? data.length : null };
    } catch (error) {
      return { data: null, error: safeError(error), count: null };
    }
  }
}

export function databaseProvider(env = process.env): 'supabase' | 'neon' {
  const provider = env.DATABASE_PROVIDER || 'supabase';
  if (provider !== 'supabase' && provider !== 'neon') throw new Error('Invalid DATABASE_PROVIDER');
  return provider;
}
export function createNeonQueryClient(): NeonQueryClient {
  if (databaseProvider() !== 'neon') throw new Error('Neon provider not selected');
  const connectionString = process.env.NEON_DATABASE_URL;
  if (!connectionString) throw new Error('NEON_DATABASE_URL is required');
  const parsed = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname.endsWith('.neon.tech')) throw new Error('Invalid Neon connection configuration');
  // Explicitly require verified TLS; never disable certificate validation.
  parsed.searchParams.delete('sslmode');
  const pool = new Pool({ connectionString: parsed.toString(), ssl: { rejectUnauthorized: true }, max: 2, connectionTimeoutMillis: 10000, idleTimeoutMillis: 10000, statement_timeout: 15000 });
  pool.on('error', () => console.error('Neon pool error'));
  return new NeonQueryClient((sql, values) => pool.query(sql, values));
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { databaseProvider, NeonQueryClient } from './neon-query-client';

function capture(rows: any[] = []) {
  const calls: { sql: string; args: unknown[] }[] = [];
  return { calls, client: new NeonQueryClient(async (sql,args) => { calls.push({sql,args}); return {rows}; }) };
}

test(' provider flag is opt-in and rejects invalid values', () => {
  assert.equal(databaseProvider({}), 'supabase');
  assert.equal(databaseProvider({ DATABASE_PROVIDER:'neon' }), 'neon');
  assert.throws(() => databaseProvider({ DATABASE_PROVIDER:'wrong' }));
});

test('LTI nonce uses one parameterized atomic insert and preserves replay duplicate SQLSTATE', async () => {
  const {client,calls}=capture();
  const nonce = "synthetic-' OR 1=1 --";
  const result = await client.from('lti_nonces').insert({nonce});
  assert.equal(result.error,null);
  assert.match(calls[0].sql,/INSERT INTO public\."lti_nonces".*"nonce".*VALUES \(\$1\)/);
  assert.deepEqual(calls[0].args,[nonce]);
  assert.ok(!calls[0].sql.includes(nonce));
  const replay = new NeonQueryClient(async()=>{throw {code:'23505',detail:'private'}});
  const duplicate = await replay.from('lti_nonces').insert({nonce});
  assert.equal(duplicate.error?.code,'23505');
  assert.ok(!JSON.stringify(duplicate).includes('private'));
});

test('structured training session OR query binds both teacher and assigned ids', async()=>{
  const {client,calls}=capture([{id:1}]);
  const email="example+' OR true --@example.invalid";
  const result=await client.from('training_sessions').select('*').orCreatedOrAssigned(email,[1,2]).order('created_at',{ascending:false});
  assert.deepEqual(result.data,[{id:1}]);
  assert.match(calls[0].sql,/WHERE \(t\."created_by" = \$1 OR t\."id" IN \(\$2,\$3\)\)/);
  assert.deepEqual(calls[0].args,[email,1,2]);
});

test('student session nested projection joins only its scenario, inner snapshots reject missing relation', async()=>{
  const {client,calls}=capture();
  await client.from('student_progress_snapshots').select('*, sessions!inner(student_email, session_id), scenarios(id,title)').eq('student_email','synthetic@example.invalid').limit(50);
  assert.match(calls[0].sql,/FROM public\."sessions" AS r WHERE r\."id" = t\."session_id"/);
  assert.match(calls[0].sql,/EXISTS \(SELECT 1 FROM public\."sessions"/);
  assert.match(calls[0].sql,/FROM public\."scenarios" AS r WHERE r\."id" = t\."scenario_id"/);
  assert.deepEqual(calls[0].args,['synthetic@example.invalid']);
  assert.match(calls[0].sql,/LIMIT 50$/);
});

test('upsert keeps arrays typed and serializes JSONB; all update filters bound', async()=>{
  const {client,calls}=capture([{id:1}]);
  await client.from('student_progress_snapshots').insert({session_id:1, strengths:['synthetic'],progress_indicators:{n:1}}).select().single();
  assert.deepEqual(calls[0].args,[1,'["synthetic"]','{"n":1}']);
  await client.from('training_sessions').update({scenario_ids:[1,2]}).eq('id',3).select().single();
  assert.match(calls[1].sql,/SET "scenario_ids" = \$2 WHERE t\."id" = \$1 RETURNING t\.\*/);
  assert.deepEqual(calls[1].args,[3,[1,2]]);
  await client.from('users').upsert({email:'fake@example.invalid',role:'student'},{onConflict:'email'}).select().single();
  assert.match(calls[2].sql,/ON CONFLICT \("email"\) DO UPDATE SET "role" = EXCLUDED\."role"/);
});

test('teacher count and optional one-row behavior match expected return shape',async()=>{
  const {client,calls}=capture([{n:3}]);
  assert.equal((await client.from('student_progress_snapshots').select('*',{head:true,count:'exact'}).eq('status','in_progress')).count,3);
  assert.match(calls[0].sql,/SELECT count\(\*\)::int AS n/);
  const empty=capture().client;
  assert.equal((await empty.from('users').select('*').eq('id',1).maybeSingle()).error,null);
  assert.equal((await empty.from('users').select('*').eq('id',1).single()).error?.code,'PGRST116');
});

test('rejects unknown table and unfiltered destructive query without executing',async()=>{
  const {client,calls}=capture();
  assert.equal((await client.from('auth.users').select('*')).error?.code,'42P01');
  assert.ok((await client.from('users').delete()).error);
  assert.equal(calls.length,0);
});
